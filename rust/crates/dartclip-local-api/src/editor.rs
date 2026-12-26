use super::*;
use axum::{
    extract::{rejection::JsonRejection, Path as Param, Query},
    http::HeaderMap,
};
use dartclip_core::models::{
    valid_editor_id, CaptionCueEdit, ClipGoal, ClipResult, EditorCaptionSource, HookDisplayMode,
    HookOverlayDuration, HookOverlayPosition, HookTemplate, JobProgress, MediaCutSegment,
    MicroPromptBadge, MotionSegment, ShareSaveAction, SplitPart, SplitScreenConfig, SplitScreenSegment,
    EDITOR_MIN_SEGMENT_FRAMES,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::time::{Duration, Instant};

const RENDER_STATE_TTL: Duration = Duration::from_secs(60 * 60);
const RENDER_STATE_CAP: usize = 500;
const CANCELLED_FAILURE: &str = "Render cancelled.";
const GENERIC_FAILURE: &str = "Clip render failed. Original clip was kept.";

#[derive(Default)]
pub(crate) struct RenderStore {
    renders: HashMap<String, RenderEntry>,
    active_by_clip: HashMap<String, String>,
}

struct RenderProgress {
    stage: String,
    percent: f64,
    message: String,
}

struct RenderEntry {
    source_clip_id: String,
    job_id: String,
    workspace_id: Option<String>,
    title: String,
    mode: &'static str,
    progress: Option<RenderProgress>,
    pending_settings: Value,
    started_at: Instant,
    cancelled: bool,
    committing: bool,
    cancel: CancellationToken,
    status: &'static str,
    clip_id: Option<String>,
    error: Option<String>,
    updated_at: Instant,
}

impl RenderEntry {
    fn is_recent(&self) -> bool {
        self.status == "rendering" || self.updated_at.elapsed() <= RENDER_STATE_TTL
    }

    fn with_progress(&self, mut out: Value) -> Value {
        if let Some(progress) = self
            .progress
            .as_ref()
            .filter(|_| self.status == "rendering")
        {
            let mut value = json!({
                "stage": progress.stage, "percent": progress.percent,
                "elapsedSec": self.started_at.elapsed().as_secs_f64().round(),
            });
            if !progress.message.is_empty() {
                value["message"] = json!(progress.message);
            }
            out["progress"] = value;
        }
        out
    }

    fn summary(&self, render_id: &str) -> Value {
        self.with_progress(json!({
            "renderId": render_id, "clipId": self.source_clip_id, "jobId": self.job_id,
            "workspaceId": self.workspace_id, "title": self.title, "mode": self.mode, "status": "rendering",
        }))
    }

    fn status(&self) -> Value {
        let mut value = self.with_progress(json!({
            "status": self.status, "mode": self.mode, "pendingSettings": self.pending_settings,
        }));
        if let Some(clip_id) = &self.clip_id {
            value["clipId"] = json!(clip_id);
        }
        if let Some(error) = &self.error {
            value["error"] = json!(error);
        }
        value
    }
}

impl RenderStore {
    fn prune(&mut self) {
        self.renders.retain(|_, entry| entry.is_recent());
        while self.renders.len() >= RENDER_STATE_CAP {
            let Some(oldest) = self
                .renders
                .iter()
                .filter(|(_, entry)| entry.status != "rendering")
                .min_by_key(|(_, entry)| entry.updated_at)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.renders.remove(&oldest);
        }
    }

    fn active_render(&self, clip_id: &str) -> Option<(&str, &RenderEntry)> {
        let render_id = self.active_by_clip.get(clip_id)?;
        let entry = self.renders.get(render_id)?;
        (entry.status == "rendering").then_some((render_id, entry))
    }

    fn try_start(
        &mut self,
        db: &Connection,
        render_id: &str,
        entry: RenderEntry,
    ) -> ApiResult<Option<String>> {
        if let Some(existing) = self.active_by_clip.get(&entry.source_clip_id) {
            return Ok(Some(existing.clone()));
        }
        self.prune();
        db::prune_editor_renders(db)?;
        db.execute(
            "INSERT INTO editor_renders(render_id,source_clip_id,job_id,title,mode,status,pending_settings_json,started_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,'rendering',?6,?7,?7)",
            params![render_id, entry.source_clip_id, entry.job_id, entry.title, entry.mode, entry.pending_settings.to_string(), now()],
        )?;
        self.active_by_clip
            .insert(entry.source_clip_id.clone(), render_id.into());
        self.renders.insert(render_id.into(), entry);
        Ok(None)
    }

    fn finish(
        &mut self,
        clip_id: &str,
        render_id: &str,
        status: &'static str,
        output_clip_id: Option<String>,
        error: Option<String>,
    ) {
        if let Some(entry) = self.renders.get_mut(render_id) {
            if !entry.cancelled {
                entry.status = status;
                entry.clip_id = output_clip_id;
                entry.error = error;
                entry.updated_at = Instant::now();
            }
            entry.committing = false;
        }
        if self
            .active_by_clip
            .get(clip_id)
            .is_some_and(|active| active == render_id)
        {
            self.active_by_clip.remove(clip_id);
        }
    }

    fn status(&self, clip_id: &str, render_id: &str) -> Option<Value> {
        let entry = self.renders.get(render_id)?;
        (entry.source_clip_id == clip_id && entry.is_recent()).then(|| entry.status())
    }

    pub(crate) fn active_pending_has_secondary(&self, clip_id: &str, sec_id: &str) -> bool {
        let Some((_, entry)) = self.active_render(clip_id) else {
            return false;
        };
        secondary_videos(&entry.pending_settings).any(|c| c["id"].as_str() == Some(sec_id))
    }
}

pub(crate) fn attach_active_renders(state: &AppState, clips: &mut [Value]) {
    let store = state
        .0
        .editor_renders
        .read()
        .unwrap_or_else(|e| e.into_inner());
    for clip in clips {
        let summary = clip["id"]
            .as_str()
            .and_then(|id| store.active_render(id))
            .map(|(render_id, entry)| entry.summary(render_id));
        clip["activeRender"] = json!(summary);
    }
}

fn save_terminal(
    db: &Connection,
    render_id: &str,
    status: &str,
    output_clip_id: Option<&str>,
    error: Option<&str>,
) -> rusqlite::Result<usize> {
    db.execute(
        "UPDATE editor_renders SET status=?2, output_clip_id=?3, error=?4, updated_at=?5
         WHERE render_id=?1 AND status='rendering'",
        params![render_id, status, output_clip_id, error, now()],
    )
}

/// Ensures an in-flight render lock is released even if the background task is cancelled or panics.
struct RenderGuard {
    state: AppState,
    clip_id: String,
    render_id: String,
    settled: bool,
}

impl RenderGuard {
    fn fail(&mut self, error: String) {
        let db = self.state.db();
        if let Err(err) = save_terminal(&db, &self.render_id, "failed", None, Some(&error)) {
            eprintln!("Failed to persist editor render {}: {err}", self.render_id);
        }
        let mut store = self
            .state
            .0
            .editor_renders
            .write()
            .unwrap_or_else(|e| e.into_inner());
        store.finish(&self.clip_id, &self.render_id, "failed", None, Some(error));
        self.settled = true;
    }
}

impl Drop for RenderGuard {
    fn drop(&mut self) {
        if !self.settled {
            self.fail(GENERIC_FAILURE.into());
        }
    }
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/clips/editor/renders/active", get(active_renders))
        .route("/api/clips/{id}/editor", get(view).post(save))
        .route(
            "/api/clips/{id}/editor/renders/{render_id}",
            get(render_status),
        )
        .route(
            "/api/clips/{id}/editor/renders/{render_id}/cancel",
            post(cancel_render),
        )
        .route("/api/editor/preview-source", post(workspace_preview))
        .route(
            "/api/editor/preview-source/{fingerprint}",
            get(workspace_fingerprint),
        )
        .route("/api/clips/{id}/editor/source", get(source))
        .route("/api/clips/{id}/editor/source/retry", post(retry_source))
        .route(
            "/api/clips/{id}/editor/source/{fingerprint}",
            get(source_fingerprint),
        )
        .route(
            "/api/clips/{id}/editor/filmstrip/{source_key}/{tier}/{page}",
            get(editor_nle::serve_filmstrip),
        )
        .route(
            "/api/clips/{id}/editor/caption-cues/prepare",
            post(editor_nle::prepare_caption_cues),
        )
        .route(
            "/api/clips/{id}/editor/composition-preview",
            post(editor_nle::prepare_composition_preview),
        )
        .route(
            "/api/clips/{id}/editor/composition-preview/{key}",
            get(editor_nle::get_composition_preview),
        )
        .route(
            "/api/clips/{id}/editor/composition-preview/{key}/video",
            get(editor_nle::stream_composition_preview),
        )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceRangeQuery {
    source_start: Option<String>,
    source_end: Option<String>,
    source_segments: Option<String>,
    secondary_clip_id: Option<String>,
    secondary_start: Option<String>,
    secondary_end: Option<String>,
}

const KEYS: &[&str] = &[
    "reframe",
    "freeCrop",
    "captions",
    "hookBanner",
    "hookTemplate",
    "hookMotion",
    "hookDisplayMode",
    "hookOverlayDuration",
    "hookOverlayPosition",
    "microPrompt",
    "youtubeCategoryId",
    "clipGoal",
    "shareSaveAction",
    "normalizeAudio",
    "twoSpeakers",
    "facecam",
    "facecamLayout",
    "aspectRatio",
    "captionLanguage",
    "transcriptSource",
    "customHashtags",
    "captionStyle",
    "watermark",
    "sourceWatermark",
    "outro",
    "splitScreen",
    "primarySegments",
    "splitTimeline",
    "splitParts",
    "captionCueEdits",
    "motionSegments",
];

pub(crate) fn public(v: &mut Value) {
    match v {
        Value::Object(obj) => {
            obj.remove("filePath");
            obj.remove("file_path");
            obj.remove("mergedMaster");
            for v in obj.values_mut() {
                public(v)
            }
        }
        Value::Array(a) => a.iter_mut().for_each(public),
        _ => (),
    }
}

fn public_panel_images(v: &Value) -> Option<Value> {
    let obj = v.as_object()?;
    let mut out = serde_json::Map::new();
    for side in ["top", "bottom"] {
        if let Some(img) = obj.get(side).filter(|i| i.is_object()) {
            let mut clean = img.clone();
            public(&mut clean);
            out.insert(side.into(), clean);
        }
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

pub(crate) struct Context {
    pub(crate) clip: Value,
    pub(crate) job: Value,
    pub(crate) settings: Value,
    pub(crate) range: Value,
    pub(crate) path: String,
    pub(crate) caption_source: Option<EditorCaptionSource>,
}

pub(crate) fn load(state: &AppState, db: &Connection, id: &str) -> ApiResult<Context> {
    let (job_id, path, raw_caption_source, mut clip): (String, String, Option<String>, Value) = db
        .query_row("SELECT * FROM clips WHERE id=?1", [id], |r| {
            Ok((
                r.get("job_id")?,
                r.get("file_path")?,
                r.get("editor_caption_source_json")?,
                db::clip(r)?,
            ))
        })?;
    let caption_source = raw_caption_source
        .as_deref()
        .and_then(|raw| serde_json::from_str::<EditorCaptionSource>(raw).ok())
        .filter(|src| src.validate(None).is_ok());
    let mut job = db.query_row("SELECT * FROM jobs WHERE id=?1", [&job_id], db::job)?;
    if let Some(snapshot) = db
        .query_row(
            "SELECT snapshot FROM editor_jobs WHERE job_id=?1",
            [&job_id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        let v: Value = serde_json::from_str(&snapshot).map_err(anyhow::Error::from)?;
        for (k, v) in v.as_object().into_iter().flatten() {
            job[k] = v.clone()
        }
    }
    if clip_merge::is_legacy_merged_job(&job) {
        let clip_span =
            clip["endSec"].as_f64().unwrap_or(0.) - clip["startSec"].as_f64().unwrap_or(0.);
        let duration_sec = if clip_span.is_finite() && clip_span > 0. {
            clip_span
        } else {
            job["targetDurationSec"]
                .as_f64()
                .filter(|d| d.is_finite() && *d > 0.)
                .unwrap_or(1.)
        };
        let primary = clip_merge::merged_master_source(duration_sec);
        if clip_merge::publish_merged_master(&state.0.config.clips_dir, &job_id, &path).is_ok() {
            db.execute(
                "UPDATE jobs SET primary_source_json=?2 WHERE id=?1 AND primary_source_json IS NULL",
                params![&job_id, primary.to_string()],
            )?;
        }
        job["primarySource"] = primary;
    }
    let is_merged = clip_merge::is_merged_master(&job["primarySource"]);
    clip["jobId"] = json!(job_id);
    clip["url"] = job["url"].clone();
    clip["primarySource"] = job["primarySource"].clone();
    public(&mut clip);
    let mut settings =
        json!({"start":clip["startSec"],"end":clip["endSec"],"hookText":clip["hookText"]});
    for &key in KEYS {
        settings[key] = job[key].clone()
    }
    if let Some(badge) = clip.get("microPrompt") {
        settings["microPrompt"] = badge.clone();
    }
    if settings["hookTemplate"].is_null() {
        settings["hookTemplate"] = json!("editorial")
    }
    if !settings["hookMotion"].is_object() {
        settings["hookMotion"] = json!({"entrance": "none", "exit": "none"});
    }
    if job["watermarks"].as_array().is_some_and(|a| !a.is_empty()) {
        settings["watermark"] = job["watermarks"].clone()
    }
    let mut has_snapshot = false;
    if let Some(saved) = db
        .query_row(
            "SELECT settings FROM editor_clips WHERE clip_id=?1",
            [id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        settings = serde_json::from_str(&saved).map_err(anyhow::Error::from)?;
        has_snapshot = true;
    } else if is_merged {
        let master_duration = job["primarySource"]["durationSec"]
            .as_f64()
            .filter(|d| d.is_finite() && *d > 0.)
            .unwrap_or_else(|| clip["endSec"].as_f64().unwrap_or(0.));
        settings["start"] = json!(0.0);
        settings["end"] = json!(master_duration);
        settings["reframe"] = json!("black_bars");
        settings["freeCrop"] = Value::Null;
        settings["captions"] = json!(false);
        settings["captionStyle"] = Value::Null;
        settings["normalizeAudio"] = json!(false);
        settings["hookBanner"] = json!(false);
        settings["twoSpeakers"] = json!(false);
        settings["facecam"] = json!(false);
        settings["facecamLayout"] = Value::Null;
        settings["splitScreen"] = Value::Null;
    }
    if !settings["hookMotion"].is_object() {
        settings["hookMotion"] = json!({"entrance": "none", "exit": "none"});
    }
    let range = settings
        .as_object_mut()
        .and_then(|obj| obj.remove("editorRange"))
        .unwrap_or_else(|| original_range(&job, &clip, has_snapshot));
    for key in [
        "primarySegments",
        "splitTimeline",
        "resolvedSplitTimeline",
        "splitParts",
        "captionCueEdits",
        "motionSegments",
    ] {
        if !has_snapshot || settings.get(key).is_none() {
            if let Some(cuts) = range.get(key).filter(|value| value.is_array()) {
                settings[key] = cuts.clone();
            }
        }
    }
    if let Some(obj) = settings.as_object_mut() {
        for key in ["captionCueEdits", "motionSegments"] {
            if obj.get(key).is_some_and(Value::is_null) && !has_snapshot {
                obj.remove(key);
            }
        }
    }
    if let Some(cuts) = settings["primarySegments"]
        .as_array()
        .filter(|cuts| !cuts.is_empty())
    {
        let start = cuts[0]["startSec"].clone();
        let end = cuts[cuts.len() - 1]["endSec"].clone();
        settings["start"] = start;
        settings["end"] = end;
    }
    public(&mut settings);
    Ok(Context {
        job,
        clip,
        settings,
        range,
        path,
        caption_source,
    })
}

fn original_range(job: &Value, clip: &Value, has_snapshot: bool) -> Value {
    original_range_with_index(job, clip, has_snapshot, None)
}

fn original_range_with_index(
    job: &Value,
    clip: &Value,
    has_snapshot: bool,
    manual_range_index: Option<usize>,
) -> Value {
    let Some(ranges) = job["ranges"].as_array() else {
        return Value::Null;
    };
    if let Some(idx) = manual_range_index.filter(|&i| i < ranges.len()) {
        return ranges[idx].clone();
    }
    let same_start = ranges.iter().filter(|range| {
        range["start"]
            .as_f64()
            .zip(clip["startSec"].as_f64())
            .is_some_and(|(start, clip_start)| (start - clip_start).abs() < 0.01)
    });
    same_start
        .clone()
        .find(|range| {
            let Some(clip_end) = clip["endSec"].as_f64() else {
                return false;
            };
            if range["end"]
                .as_f64()
                .is_some_and(|end| (end - clip_end).abs() < 0.05)
            {
                return true;
            }
            let Ok(cuts) =
                serde_json::from_value::<Vec<MediaCutSegment>>(range["primarySegments"].clone())
            else {
                return false;
            };
            cuts.len() >= 2
                && range["start"].as_f64().is_some_and(|start| {
                    (start + MediaCutSegment::stitched_duration(&cuts) - clip_end).abs() < 0.1
                })
        })
        .or_else(|| {
            (!has_snapshot)
                .then(|| {
                    same_start
                        .clone()
                        .find(|range| range["title"] == clip["title"])
                })
                .flatten()
        })
        .or_else(|| {
            (!has_snapshot && ranges.len() == 1 && job["mode"] == "manual").then(|| &ranges[0])
        })
        .cloned()
        .unwrap_or_default()
}

pub(crate) fn snapshot_initial_clip_settings(
    db: &Connection,
    clip_id: &str,
    job_id: &str,
    clip: &ClipResult,
) -> ApiResult<()> {
    let job = db::snapshot(db, job_id)?;
    if clip_merge::is_merged_master(&job["primarySource"]) {
        return Ok(());
    }
    let clip_json = json!({
        "title": clip.title,
        "startSec": clip.start,
        "endSec": clip.end,
        "hookText": clip.hook_text,
    });
    let mut settings = json!({
        "start": clip.start,
        "end": clip.end,
        "hookText": clip.hook_text,
    });
    for &key in KEYS {
        settings[key] = job[key].clone();
    }
    if let Some(badge) = &clip.micro_prompt_badge {
        settings["microPrompt"] = json!(badge);
    }
    if settings["hookTemplate"].is_null() {
        settings["hookTemplate"] = json!("editorial");
    }
    if !settings["hookMotion"].is_object() {
        settings["hookMotion"] = json!({"entrance": "none", "exit": "none"});
    }
    if job["watermarks"].as_array().is_some_and(|a| !a.is_empty()) {
        settings["watermark"] = job["watermarks"].clone();
    }
    let mut range = original_range_with_index(&job, &clip_json, false, clip.manual_range_index);
    public(&mut range);
    for key in [
        "primarySegments",
        "splitTimeline",
        "resolvedSplitTimeline",
        "splitParts",
        "captionCueEdits",
        "motionSegments",
    ] {
        if let Some(val) = range.get(key).filter(|v| v.is_array()) {
            settings[key] = val.clone();
        }
    }
    if let Some((start, end)) = settings["primarySegments"]
        .as_array()
        .filter(|cuts| !cuts.is_empty())
        .map(|cuts| {
            (
                cuts[0]["startSec"].clone(),
                cuts[cuts.len() - 1]["endSec"].clone(),
            )
        })
    {
        settings["start"] = start;
        settings["end"] = end;
    }
    let resolved_split_timeline = if settings["splitTimeline"].is_null()
        && settings["splitParts"].is_null()
        && settings["splitScreen"]["enabled"] == true
        && settings["splitScreen"]["layout"] != "three_panel"
    {
        clip.resolved_split_timeline
            .as_ref()
            .filter(|segs| !segs.is_empty())
            .map(|segs| json!(segs))
    } else {
        None
    };
    if let Some(resolved) = &resolved_split_timeline {
        settings["resolvedSplitTimeline"] = resolved.clone();
    }
    settings["editorRange"] = json!({
        "primarySegments": range["primarySegments"],
        "splitTimeline": range["splitTimeline"],
        "resolvedSplitTimeline": resolved_split_timeline.unwrap_or(Value::Null),
        "splitParts": range["splitParts"],
        "panelImages": range["panelImages"],
        "captionCueEdits": range["captionCueEdits"],
        "motionSegments": range["motionSegments"],
    });
    public(&mut settings);
    db.execute(
        "INSERT OR IGNORE INTO editor_clips(clip_id,settings) VALUES(?1,?2)",
        params![clip_id, settings.to_string()],
    )?;
    Ok(())
}

pub(crate) fn backfill_resolved_split_timeline(
    db: &Connection,
    job_id: &str,
    file_path: &str,
    clip: &ClipResult,
) -> ApiResult<()> {
    let Some(segs) = clip
        .resolved_split_timeline
        .as_ref()
        .filter(|segs| !segs.is_empty())
    else {
        return Ok(());
    };
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT ec.clip_id, ec.settings FROM editor_clips ec JOIN clips c ON c.id=ec.clip_id WHERE c.job_id=?1 AND c.file_path=?2",
            params![job_id, file_path],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((clip_id, raw)) = row else {
        return Ok(());
    };
    let mut settings: Value = serde_json::from_str(&raw).map_err(anyhow::Error::from)?;
    if settings["splitScreen"]["enabled"] != true
        || settings["splitScreen"]["layout"] == "three_panel"
        || settings["splitTimeline"].as_array().is_some_and(|a| !a.is_empty())
        || settings["splitParts"].as_array().is_some_and(|a| !a.is_empty())
        || settings["resolvedSplitTimeline"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
    {
        return Ok(());
    }
    let resolved = json!(segs);
    settings["resolvedSplitTimeline"] = resolved.clone();
    if let Some(range) = settings.get_mut("editorRange").and_then(Value::as_object_mut) {
        range.insert("resolvedSplitTimeline".into(), resolved);
    }
    db.execute(
        "UPDATE editor_clips SET settings=?2 WHERE clip_id=?1",
        params![clip_id, settings.to_string()],
    )?;
    Ok(())
}

pub(crate) fn effective_secondary_timeline<'a>(range: &'a Value, settings: &'a Value) -> &'a Value {
    if range["splitTimeline"].as_array().is_some_and(|a| !a.is_empty()) {
        return &range["splitTimeline"];
    }
    if range["resolvedSplitTimeline"]
        .as_array()
        .is_some_and(|a| !a.is_empty())
    {
        return &range["resolvedSplitTimeline"];
    }
    if settings["resolvedSplitTimeline"]
        .as_array()
        .is_some_and(|a| !a.is_empty())
    {
        return &settings["resolvedSplitTimeline"];
    }
    &Value::Null
}

pub(crate) fn broll_program_inputs_unchanged(prev: &Value, next: &Value) -> bool {
    if prev["enabled"] != true || next["enabled"] != true {
        return false;
    }
    if prev["layout"] == "three_panel" || next["layout"] == "three_panel" {
        return false;
    }
    if prev["matchMode"] != next["matchMode"] {
        return false;
    }
    let prev_sync = prev["syncOffsetSec"].as_f64().unwrap_or(0.);
    let next_sync = next["syncOffsetSec"].as_f64().unwrap_or(0.);
    if (prev_sync - next_sync).abs() > 1e-6 {
        return false;
    }
    if (prev["loopSecondary"] == true) != (next["loopSecondary"] == true) {
        return false;
    }
    let (Some(a), Some(b)) = (prev["clips"].as_array(), next["clips"].as_array()) else {
        return false;
    };
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b.iter()).all(|(ca, cb)| {
        ca["id"] == cb["id"]
            && ca["kind"] == cb["kind"]
            && ca["url"] == cb["url"]
            && ca["mediaId"] == cb["mediaId"]
            && ca["clipId"] == cb["clipId"]
            && ca["mediaType"] == cb["mediaType"]
            && ca["startSec"].as_f64() == cb["startSec"].as_f64()
            && ca["endSec"].as_f64() == cb["endSec"].as_f64()
    })
}

pub(crate) fn primary_local_source(
    state: &AppState,
    db: &Connection,
    job: &Value,
) -> ApiResult<Option<String>> {
    let primary = &job["primarySource"];
    if clip_merge::is_merged_master(primary) {
        let Some(job_id) = job["id"].as_str() else {
            return Ok(None);
        };
        return Ok(clip_merge::verify_merged_master(
            &state.0.config.clips_dir,
            job_id,
        ));
    }
    local_source(state, db, primary)
}

pub(crate) fn local_source(
    state: &AppState,
    db: &Connection,
    src: &Value,
) -> ApiResult<Option<String>> {
    let root = &state.0.config.clips_dir;
    let path = match src["kind"].as_str() {
        Some("clip") => db.query_row(
            "SELECT file_path FROM clips WHERE id=?1",
            [src["clipId"].as_str()],
            |r| r.get::<_, String>(0),
        )?,
        Some("upload") => {
            let rel = src["filePath"].as_str().ok_or_else(ApiError::missing)?;
            let p = media::checked_path(root, rel)?;
            if !p.starts_with(root.join("media")) {
                return Err(ApiError::missing());
            }
            rel.to_owned()
        }
        _ => return Ok(None),
    };
    let p = media::checked_path(root, &path)?;
    Ok(Some(
        p.strip_prefix(root).unwrap().to_string_lossy().into_owned(),
    ))
}

async fn active_renders(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let db = state.db();
    let store = state
        .0
        .editor_renders
        .read()
        .unwrap_or_else(|e| e.into_inner());
    let mut clip_ids: Vec<_> = store
        .active_by_clip
        .keys()
        .filter(|clip_id| store.active_render(clip_id).is_some())
        .collect();
    clip_ids.sort();
    let active: Vec<_> = clip_ids
        .iter()
        .filter_map(|clip_id| {
            store
                .active_render(clip_id)
                .map(|(render_id, entry)| entry.summary(render_id))
        })
        .collect();
    let mut stmt = db.prepare(
        "SELECT * FROM editor_renders WHERE status IN ('done', 'failed') AND error IS NOT ?1
         AND updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-15 minutes')
         ORDER BY updated_at, rowid",
    )?;
    let finished = stmt.query_map([CANCELLED_FAILURE], |row| {
        let source = row.get::<_, String>("source_clip_id")?;
        let mut value = json!({
            "renderId": row.get::<_, String>("render_id")?,
            "clipId": row.get::<_, Option<String>>("output_clip_id")?.as_deref().unwrap_or(&source),
            "sourceClipId": source,
            "jobId": row.get::<_, String>("job_id")?,
            "mode": row.get::<_, String>("mode")?,
            "status": row.get::<_, String>("status")?,
        });
        if let Some(error) = row.get::<_, Option<String>>("error")? {
            value["error"] = json!(error);
        }
        Ok(value)
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Json(
        json!({ "clipIds": clip_ids, "active": active, "finished": finished }),
    ))
}

fn public_pending(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let mut value = db::json_field(row, "pending_settings_json", Value::Null)?;
    public(&mut value);
    Ok(value)
}

fn last_failure(db: &Connection, id: &str) -> ApiResult<Option<Value>> {
    let latest = db
        .query_row(
            "SELECT * FROM editor_renders WHERE source_clip_id=?1 AND status IN ('done', 'failed')
         AND updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')
         ORDER BY updated_at DESC, rowid DESC LIMIT 1",
            [id],
            |row| {
                let status: String = row.get("status")?;
                let error: Option<String> = row.get("error")?;
                if status != "failed" || error.as_deref() == Some(CANCELLED_FAILURE) {
                    return Ok(None);
                }
                Ok(Some(json!({
                    "renderId": row.get::<_, String>("render_id")?,
                    "mode": row.get::<_, String>("mode")?,
                    "status": status,
                    "error": error.as_deref().unwrap_or(GENERIC_FAILURE),
                    "pendingSettings": public_pending(row)?,
                })))
            },
        )
        .optional()?
        .flatten();
    Ok(latest)
}

fn persisted_status(db: &Connection, id: &str, render_id: &str) -> ApiResult<Value> {
    Ok(db.query_row(
        "SELECT * FROM editor_renders WHERE source_clip_id=?1 AND render_id=?2
         AND updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')",
        params![id, render_id],
        |row| {
            let mut value = json!({
                "status": row.get::<_, String>("status")?,
                "mode": row.get::<_, String>("mode")?,
                "pendingSettings": public_pending(row)?,
            });
            if let Some(clip_id) = row.get::<_, Option<String>>("output_clip_id")? {
                value["clipId"] = json!(clip_id);
            }
            if let Some(error) = row.get::<_, Option<String>>("error")? {
                value["error"] = json!(error);
            }
            Ok(value)
        },
    )?)
}

async fn render_status(
    State(state): State<AppState>,
    Param((id, render_id)): Param<(String, String)>,
) -> ApiResult<Json<Value>> {
    let db = state.db();
    let store = state
        .0
        .editor_renders
        .read()
        .unwrap_or_else(|e| e.into_inner());
    Ok(Json(match store.status(&id, &render_id) {
        Some(status) => status,
        None => persisted_status(&db, &id, &render_id)?,
    }))
}

async fn cancel_render(
    State(state): State<AppState>,
    Param((id, render_id)): Param<(String, String)>,
) -> ApiResult<Json<Value>> {
    let conflict = || {
        ApiError(
            StatusCode::CONFLICT,
            "This render is already committing.".into(),
        )
    };
    {
        let store = state
            .0
            .editor_renders
            .read()
            .unwrap_or_else(|e| e.into_inner());
        if store
            .renders
            .get(&render_id)
            .is_some_and(|entry| entry.source_clip_id == id && entry.committing)
        {
            return Err(conflict());
        }
    }
    let db = state.db();
    let mut store = state
        .0
        .editor_renders
        .write()
        .unwrap_or_else(|e| e.into_inner());
    let Some(entry) = store
        .renders
        .get_mut(&render_id)
        .filter(|entry| entry.source_clip_id == id && entry.is_recent())
    else {
        return persisted_status(&db, &id, &render_id).map(Json);
    };
    if entry.committing {
        return Err(conflict());
    }
    if entry.status == "rendering" {
        save_terminal(&db, &render_id, "failed", None, Some(CANCELLED_FAILURE))?;
        entry.cancelled = true;
        entry.status = "failed";
        entry.error = Some(CANCELLED_FAILURE.into());
        entry.updated_at = Instant::now();
        entry.cancel.cancel();
    }
    Ok(Json(entry.status()))
}

async fn view(
    State(state): State<AppState>,
    Param(id): Param<String>,
    Query(query): Query<SourceRangeQuery>,
) -> ApiResult<Json<Value>> {
    let range_query = editor_source::parse_range_query(
        query.source_start.as_deref(),
        query.source_end.as_deref(),
    )?;
    let segments_query = editor_source::parse_segments_query(query.source_segments.as_deref())?;
    let secondary_query = match (
        query.secondary_clip_id.as_deref(),
        query.secondary_start.as_deref(),
        query.secondary_end.as_deref(),
    ) {
        (None, None, None) => None,
        (Some(clip_id), Some(start), Some(end)) if !clip_id.trim().is_empty() => {
            editor_source::parse_range_query(Some(start), Some(end))?
                .map(|bounds| (clip_id, bounds))
        }
        _ => {
            return Err(ApiError::bad(
                "secondaryClipId, secondaryStart, dan secondaryEnd harus diisi bersamaan.",
            ))
        }
    };
    let (ctx, local_path, mut secondary_sources, secondary_query, active_render, last_render) = {
        let db = state.db();
        let ctx = load(&state, &db, &id)?;
        let secondary_query = if let Some((id, bounds)) = secondary_query {
            let clip = secondary_videos(&ctx.settings)
                .find(|clip| clip["id"] == id && clip["kind"] == "url" && clip["url"].is_string())
                .ok_or_else(ApiError::missing)?;
            Some((id, clamp_secondary_range(clip, bounds)?))
        } else {
            None
        };
        let local_path = primary_local_source(&state, &db, &ctx.job)?;
        let mut sources = serde_json::Map::new();
        for clip in secondary_videos(&ctx.settings).filter(|clip| clip["kind"] != "url") {
            if let Some(clip_id) = clip["id"].as_str() {
                let url = local_secondary_url(&state, &db, clip, &id)?;
                let offset = clip["startSec"].as_f64().unwrap_or(0.);
                sources.insert(
                    clip_id.to_owned(),
                    json!({"url":url,"timelineOffset":offset,"prep":null}),
                );
            }
        }
        let last_render = last_failure(&db, &id)?;
        let store = state
            .0
            .editor_renders
            .read()
            .unwrap_or_else(|e| e.into_inner());
        let active_render = store.active_render(&id).map(|(render_id, entry)| entry.with_progress(json!({
            "renderId": render_id, "mode": entry.mode, "status": "rendering", "pendingSettings": entry.pending_settings,
        })));
        (
            ctx,
            local_path,
            sources,
            secondary_query,
            active_render,
            last_render,
        )
    };
    let prep_target =
        editor_source::resolve_primary_prep_target(&ctx.settings, range_query, segments_query)?;
    let primary = &ctx.job["primarySource"];
    let mut body = json!({
        "clip": ctx.clip,
        "settings": ctx.settings,
        "activeRender": active_render,
        "lastRender": last_render,
    });
    if local_path.is_some() {
        body["sourceUrl"] = json!(format!("/api/clips/{id}/editor/source"));
        body["sourceTimelineOffset"] = json!(0);
    } else if editor_source::needs_prepared_primary(primary) {
        let url = ctx.job["url"].as_str().unwrap_or_default();
        let mut store = state.0.editor_source.write().await;
        let resolved = store
            .resolve_target_for_get(&state, &id, url, &prep_target)
            .await;
        if let Some(source_url) = resolved.source_url {
            body["sourceUrl"] = json!(source_url);
        } else {
            body["sourceUrl"] = Value::Null;
        }
        if let Some(offset) = resolved.source_timeline_offset {
            body["sourceTimelineOffset"] = json!(offset);
        }
        if let Some(seg_map) = resolved.source_segment_map {
            body["sourceSegmentMap"] = json!(seg_map);
        }
        if let Some(sw) = resolved.source_display_width {
            body["sourceDisplayWidth"] = json!(sw);
        }
        if let Some(sh) = resolved.source_display_height {
            body["sourceDisplayHeight"] = json!(sh);
        }
        if let Some(prep) = resolved.source_prep {
            body["sourcePrep"] = prep;
        }
    } else {
        body["sourceUrl"] = Value::Null;
        body["sourcePrep"] = json!({
            "status":"unavailable",
            "rangeKey": prep_target.range_key(),
        });
        if let editor_source::PrepTarget::Window(start, _) = prep_target {
            body["sourceTimelineOffset"] = json!(start);
        }
    }
    let effective_timeline = effective_secondary_timeline(&ctx.range, &ctx.settings);
    for clip in secondary_videos(&ctx.settings).filter(|clip| clip["kind"] == "url") {
        let (Some(clip_id), Some(url)) = (clip["id"].as_str(), clip["url"].as_str()) else {
            continue;
        };
        let (start, end) = match secondary_query.filter(|(id, _)| *id == clip_id) {
            Some((_, bounds)) => bounds,
            None => secondary_prep_range(&ctx.settings, effective_timeline, clip)?,
        };
        let resolved = state
            .0
            .editor_source
            .write()
            .await
            .resolve_for_get(&state, &id, url, start, end, Some(clip_id))
            .await;
        secondary_sources.insert(
            clip_id.to_owned(),
            json!({
                "url":resolved.source_url,
                "timelineOffset":resolved.source_timeline_offset,
                "prep":resolved.source_prep,
            }),
        );
    }
    if !secondary_sources.is_empty() {
        body["secondarySources"] = Value::Object(secondary_sources.clone());
    }
    let split = &ctx.settings["splitScreen"];
    if split["enabled"] == true && split["layout"] != "three_panel" {
        if let Some(segments) = ctx.range["splitTimeline"]
            .as_array()
            .filter(|s| !s.is_empty())
        {
            body["splitTimeline"] = json!(segments);
        } else if !ctx.range["splitParts"]
            .as_array()
            .is_some_and(|p| !p.is_empty())
        {
            if let Some(resolved) = ctx
                .range
                .get("resolvedSplitTimeline")
                .or_else(|| ctx.settings.get("resolvedSplitTimeline"))
                .and_then(Value::as_array)
                .filter(|s| !s.is_empty())
            {
                body["resolvedSplitTimeline"] = json!(resolved);
            }
        }
    }
    if split["enabled"] == true && split["layout"] == "three_panel" {
        if let Some(panel_images) = public_panel_images(&ctx.range["panelImages"]) {
            body["panelImages"] = panel_images;
        }
    }
    let (caption_cues, caption_status) =
        editor_nle::resolve_caption_state_for_view(&state, &id, &ctx, local_path.as_deref());
    if let Some(cues) = caption_cues {
        body["captionCues"] = cues;
    }
    body["captionSourceStatus"] = json!(caption_status);
    let primary_prep_status = body["sourcePrep"]["status"].as_str();
    if let Some(filmstrip) = editor_nle::resolve_filmstrip_for_view(
        &state,
        &id,
        &ctx,
        local_path.as_deref(),
        &prep_target,
        primary_prep_status,
        &secondary_sources,
        secondary_query,
    )
    .await
    {
        body["filmstrip"] = filmstrip;
    }
    Ok(Json(body))
}

async fn source_fingerprint(
    State(state): State<AppState>,
    Param((id, fingerprint)): Param<(String, String)>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    stream_prepared(&state, &id, &fingerprint, &headers).await
}

async fn workspace_fingerprint(
    State(state): State<AppState>,
    Param(fingerprint): Param<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    stream_prepared(
        &state,
        editor_source::WORKSPACE_SCOPE,
        &fingerprint,
        &headers,
    )
    .await
}

async fn stream_prepared(
    state: &AppState,
    scope: &str,
    fingerprint: &str,
    headers: &HeaderMap,
) -> ApiResult<Response> {
    let root = &state.0.config.clips_dir;
    let rel = state
        .0
        .editor_source
        .read()
        .await
        .stream_relative(root, scope, fingerprint)?;
    media::serve(root, &rel, "video/mp4", headers, None).await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspacePreview {
    #[serde(default)]
    primary_source: Option<Value>,
    #[serde(default)]
    start: Option<f64>,
    #[serde(default)]
    end: Option<f64>,
    #[serde(default)]
    primary_segments: Option<Vec<MediaCutSegment>>,
    #[serde(default)]
    secondary_clips: Vec<Value>,
    sync_offset_sec: Option<f64>,
    #[serde(default)]
    split_timeline: Vec<Value>,
    #[serde(default)]
    resolved_split_timeline: Vec<Value>,
    #[serde(default)]
    split_parts: Option<Vec<Value>>,
    secondary_range: Option<WorkspaceSecondaryRange>,
    #[serde(default)]
    retry: bool,
    retry_secondary_clip_id: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceSecondaryRange {
    clip_id: String,
    start: f64,
    end: f64,
}

enum PreviewSource {
    Local(String),
    Remote { url: String, range: (f64, f64) },
}

fn workspace_source(
    state: &AppState,
    db: &Connection,
    source: &Value,
    range: impl FnOnce() -> ApiResult<(f64, f64)>,
) -> ApiResult<PreviewSource> {
    if !source.is_object() {
        return Err(ApiError::bad("Invalid video source"));
    }
    let (url, resolved) = jobs::resolve_primary(db, &Value::Null, source)?;
    if source["kind"] == "url" {
        return Ok(PreviewSource::Remote {
            url,
            range: range()?,
        });
    }
    let url = local_preview_url(state, db, &resolved)?;
    Ok(PreviewSource::Local(url))
}

async fn workspace_preview(
    State(state): State<AppState>,
    body: Result<Json<WorkspacePreview>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(request) = body.map_err(ApiError::bad)?;
    let valid_range =
        |start: f64, end: f64| start.is_finite() && end.is_finite() && start >= 0. && end > start;
    let has_primary = request
        .primary_source
        .as_ref()
        .is_some_and(|v| !v.is_null());
    let canonical_primary = if let Some(raw_cuts) = request.primary_segments.as_deref() {
        let Some(cuts) = MediaCutSegment::canonicalize_list(raw_cuts, None) else {
            return Err(ApiError::bad("Invalid workspace preview primarySegments"));
        };
        Some(cuts)
    } else {
        None
    };
    let (eff_start, eff_end) = if let Some(cuts) = canonical_primary.as_deref() {
        (cuts[0].start_sec, cuts.last().unwrap().end_sec)
    } else if let (Some(s), Some(e)) = (request.start, request.end) {
        (s, e)
    } else if !has_primary {
        (0., 30.)
    } else {
        return Err(ApiError::bad("Invalid workspace preview range"));
    };
    if !valid_range(eff_start, eff_end)
        || (!has_primary && request.secondary_clips.is_empty())
        || request.secondary_clips.len() > 10
        || request.split_timeline.len() > 30
        || request.resolved_split_timeline.len() > 30
        || request.split_parts.as_ref().is_some_and(|p| p.len() > 30)
    {
        return Err(ApiError::bad(
            "Invalid workspace preview range or source count",
        ));
    }
    for timeline in [&request.split_timeline, &request.resolved_split_timeline] {
        for cut in timeline {
            let invalid = || ApiError::bad("Invalid workspace preview splitTimeline");
            let at_start = cut["atStart"].as_f64().ok_or_else(invalid)?;
            let at_end = cut["atEnd"].as_f64().ok_or_else(invalid)?;
            let cut: SplitScreenSegment =
                serde_json::from_value(cut.clone()).map_err(|_| invalid())?;
            let source_start = cut.source_start_sec.unwrap_or(0.);
            if cut.clip_id.trim().is_empty()
                || !valid_range(at_start, at_end)
                || source_start < 0.
                || cut
                    .source_end_sec
                    .is_some_and(|end| end <= source_start + 0.05)
            {
                return Err(invalid());
            }
        }
    }
    let effective_timeline = if !request.split_timeline.is_empty() {
        &request.split_timeline
    } else {
        &request.resolved_split_timeline
    };
    let mut ids = std::collections::HashSet::new();
    for clip in &request.secondary_clips {
        let id = clip["id"]
            .as_str()
            .filter(|id| !id.trim().is_empty() && id.len() <= 128)
            .ok_or_else(|| ApiError::bad("Missing secondary source id"))?;
        if !ids.insert(id)
            || !matches!(clip["kind"].as_str(), Some("url" | "upload" | "clip"))
            || (!clip["mediaType"].is_null()
                && !matches!(clip["mediaType"].as_str(), Some("video" | "image")))
        {
            return Err(ApiError::bad("Invalid secondary source"));
        }
        for key in ["startSec", "endSec", "durationSec"] {
            if !clip[key].is_null() && !clip[key].as_f64().is_some_and(|time| time >= 0.) {
                return Err(ApiError::bad("Invalid secondary source time"));
            }
        }
        let start = clip["startSec"].as_f64().unwrap_or(0.);
        if clip["endSec"].as_f64().is_some_and(|end| end <= start) {
            return Err(ApiError::bad("Invalid secondary source range"));
        }
    }
    if let Some(range) = &request.secondary_range {
        if !valid_range(range.start, range.end) {
            return Err(ApiError::bad("Invalid secondary preview range"));
        }
    }
    for selection in [
        request
            .secondary_range
            .as_ref()
            .map(|range| range.clip_id.as_str()),
        request.retry_secondary_clip_id.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !request.secondary_clips.iter().any(|clip| {
            clip["id"] == selection && clip["kind"] == "url" && clip["mediaType"] != "image"
        }) {
            return Err(ApiError::missing());
        }
    }

    let (primary, secondary) = {
        let db = state.db();
        let primary = if let Some(src) = request.primary_source.as_ref().filter(|v| !v.is_null()) {
            Some(workspace_source(&state, &db, src, || {
                Ok((eff_start, eff_end))
            })?)
        } else {
            None
        };
        let mut settings = json!({
            "start": eff_start, "end": eff_end,
            "splitScreen": { "syncOffsetSec": request.sync_offset_sec.unwrap_or(0.).clamp(-300., 300.) },
        });
        if let Some(cuts) = &canonical_primary {
            settings["primarySegments"] = json!(cuts);
        }
        if let Some(parts) = &request.split_parts {
            settings["splitParts"] = json!(parts);
        }
        let timeline = json!(effective_timeline);
        let mut secondary = Vec::new();
        for clip in request
            .secondary_clips
            .iter()
            .filter(|clip| clip["mediaType"] != "image")
        {
            let id = clip["id"].as_str().unwrap();
            let source = workspace_source(&state, &db, clip, || {
                if let Some(range) = request
                    .secondary_range
                    .as_ref()
                    .filter(|range| range.clip_id == id)
                {
                    clamp_secondary_range(clip, (range.start, range.end))
                } else {
                    secondary_prep_range(&settings, &timeline, clip)
                }
            })?;
            secondary.push((id, clip["startSec"].as_f64().unwrap_or(0.), source));
        }
        (primary, secondary)
    };

    let mut store = state.0.editor_source.write().await;
    let primary_retry = request.retry && request.retry_secondary_clip_id.is_none();
    let primary = match primary {
        None => editor_source::ResolvedSource {
            source_url: None,
            source_timeline_offset: None,
            source_segment_map: None,
            source_display_width: None,
            source_display_height: None,
            source_prep: None,
        },
        Some(PreviewSource::Local(url)) => editor_source::ResolvedSource {
            source_url: Some(url),
            source_timeline_offset: Some(0.),
            source_segment_map: None,
            source_display_width: None,
            source_display_height: None,
            source_prep: None,
        },
        Some(PreviewSource::Remote { url, range }) => {
            let clusters = canonical_primary
                .as_deref()
                .filter(|cuts| cuts.len() >= 2)
                .map(MediaCutSegment::cluster_editor_source_segments)
                .filter(|c| c.len() >= 2);
            if let Some(segs) = clusters {
                store.resolve_segments(
                    &state,
                    editor_source::WORKSPACE_SCOPE,
                    &url,
                    segs,
                    primary_retry,
                )
            } else {
                store.resolve(
                    &state,
                    editor_source::WORKSPACE_SCOPE,
                    &url,
                    range,
                    None,
                    primary_retry,
                )
            }
        }
    };
    let mut resolve_sec = |source, offset, clip_id, retry| match source {
        PreviewSource::Local(url) => editor_source::ResolvedSource {
            source_url: Some(url),
            source_timeline_offset: Some(offset),
            source_segment_map: None,
            source_display_width: None,
            source_display_height: None,
            source_prep: None,
        },
        PreviewSource::Remote { url, range } => store.resolve(
            &state,
            editor_source::WORKSPACE_SCOPE,
            &url,
            range,
            clip_id,
            retry,
        ),
    };
    let mut result = json!({
        "sourceUrl": primary.source_url, "sourceTimelineOffset": primary.source_timeline_offset,
        "sourcePrep": primary.source_prep,
    });
    if let Some(map) = primary.source_segment_map {
        result["sourceSegmentMap"] = json!(map);
    }
    if let Some(sw) = primary.source_display_width {
        result["sourceDisplayWidth"] = json!(sw);
    }
    if let Some(sh) = primary.source_display_height {
        result["sourceDisplayHeight"] = json!(sh);
    }
    if !secondary.is_empty() {
        let mut sources = serde_json::Map::new();
        for (id, offset, source) in secondary {
            let resolved = resolve_sec(
                source,
                offset,
                Some(id),
                request.retry_secondary_clip_id.as_deref() == Some(id),
            );
            sources.insert(id.into(), json!({
                "url": resolved.source_url, "timelineOffset": resolved.source_timeline_offset, "prep": resolved.source_prep,
            }));
        }
        result["secondarySources"] = Value::Object(sources);
    }
    Ok(Json(result))
}

pub(crate) fn secondary_videos(settings: &Value) -> impl Iterator<Item = &Value> {
    let split = &settings["splitScreen"];
    split["clips"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|clip| {
            split["enabled"] == true
                && split["layout"] != "three_panel"
                && clip["mediaType"] != "image"
        })
}

fn clamp_secondary_range(clip: &Value, (start, end): (f64, f64)) -> ApiResult<(f64, f64)> {
    let start = start.max(clip["startSec"].as_f64().unwrap_or(0.));
    let end = end
        .min(clip["endSec"].as_f64().unwrap_or(f64::INFINITY))
        .min(start + editor_source::MAX_SECONDARY_EDITOR_SPAN_SEC);
    if end <= start {
        return Err(ApiError::bad(
            "Rentang pratinjau video sekunder di luar sumber.",
        ));
    }
    Ok((start, end))
}

pub(crate) fn secondary_prep_range(
    settings: &Value,
    timeline: &Value,
    clip: &Value,
) -> ApiResult<(f64, f64)> {
    let start = clip["startSec"].as_f64().unwrap_or(0.);
    let mut margin = settings["splitScreen"]["syncOffsetSec"]
        .as_f64()
        .unwrap_or(0.)
        .abs()
        + 15.;
    let duration = settings["primarySegments"].as_array().map_or_else(
        || settings["end"].as_f64().unwrap_or(0.) - settings["start"].as_f64().unwrap_or(0.),
        |cuts| {
            cuts.iter()
                .filter_map(|cut| Some(cut["endSec"].as_f64()? - cut["startSec"].as_f64()?))
                .sum()
        },
    );
    let mut segment_end = 0.0_f64;
    if let Some(parts) = settings["splitParts"].as_array().filter(|p| !p.is_empty()) {
        for part in parts {
            if part["kind"] != "broll" {
                continue;
            }
            let mut touches = false;
            if let Some(segs) = part["splitTimeline"].as_array() {
                for cut in segs {
                    if cut["clipId"] != clip["id"] {
                        continue;
                    }
                    touches = true;
                    if let Some(end) = cut["sourceEndSec"].as_f64().or_else(|| {
                        Some(
                            cut["sourceStartSec"].as_f64().unwrap_or(0.) + cut["atEnd"].as_f64()?
                                - cut["atStart"].as_f64()?,
                        )
                    }) {
                        segment_end = segment_end.max(end);
                    }
                }
            }
            if touches {
                let offset = part["syncOffsetSec"].as_f64().unwrap_or(0.).abs() + 15.;
                margin = margin.max(offset);
            }
        }
    } else {
        segment_end = timeline
            .as_array()
            .into_iter()
            .flatten()
            .filter(|segment| segment["clipId"] == clip["id"])
            .filter_map(|cut| {
                cut["sourceEndSec"].as_f64().or_else(|| {
                    Some(
                        cut["sourceStartSec"].as_f64().unwrap_or(0.) + cut["atEnd"].as_f64()?
                            - cut["atStart"].as_f64()?,
                    )
                })
            })
            .fold(0., f64::max);
    }
    let end = start + (duration.max(segment_end) + margin).max(15.);
    clamp_secondary_range(clip, (start, end))
}

fn local_secondary_url(
    state: &AppState,
    db: &Connection,
    clip: &Value,
    editor_id: &str,
) -> ApiResult<Option<String>> {
    if clip["clipId"] == editor_id {
        return Ok(None);
    }
    match jobs::resolve_primary(db, &Value::Null, clip)
        .and_then(|(_, source)| local_preview_url(state, db, &source))
    {
        Ok(url) => Ok(Some(url)),
        Err(ApiError(StatusCode::NOT_FOUND | StatusCode::BAD_REQUEST, _)) => Ok(None),
        Err(err) => Err(err),
    }
}

fn local_preview_url(state: &AppState, db: &Connection, source: &Value) -> ApiResult<String> {
    let url = match source["kind"].as_str() {
        Some("upload") => source["mediaId"]
            .as_str()
            .map(|id| format!("/api/media/{id}/file")),
        Some("clip") => source["clipId"]
            .as_str()
            .map(|id| format!("/api/clips/{id}/stream")),
        _ => None,
    }
    .ok_or_else(ApiError::missing)?;
    let path = local_source(state, db, source)?.ok_or_else(ApiError::missing)?;
    if !Path::new(&path)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "mp4" | "m4v" | "webm"))
        || std::fs::metadata(state.0.config.clips_dir.join(&path))?.len() == 0
    {
        return Err(ApiError::missing());
    }
    Ok(url)
}

async fn retry_source(
    State(state): State<AppState>,
    Param(id): Param<String>,
    body: Option<Json<Value>>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let body = body.map_or_else(|| json!({}), |Json(body)| body);
    if !body.is_object() {
        return Err(ApiError::bad("Invalid editor source retry body"));
    }
    let ctx = load(&state, &state.db(), &id)?;
    let requested = if body.get("start").is_some() || body.get("end").is_some() {
        Some(editor_source::parse_range_body(&body)?)
    } else {
        None
    };
    let requested_segments = editor_source::parse_segments_body(&body)?;
    if requested.is_some() && requested_segments.is_some() {
        return Err(ApiError::bad(
            "segments tidak dapat digabung dengan start/end.",
        ));
    }
    let prep = if let Some(value) = body.get("secondaryClipId") {
        if requested_segments.is_some() {
            return Err(ApiError::bad(
                "segments tidak didukung untuk sumber sekunder.",
            ));
        }
        let clip_id = value
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| ApiError::bad("Invalid secondary clip ID"))?;
        let clip = secondary_videos(&ctx.settings)
            .find(|clip| clip["id"] == clip_id && clip["kind"] == "url")
            .ok_or_else(ApiError::missing)?;
        let url = clip["url"].as_str().ok_or_else(ApiError::missing)?;
        let effective_timeline = effective_secondary_timeline(&ctx.range, &ctx.settings);
        let (start, end) = match requested {
            Some(bounds) => clamp_secondary_range(clip, bounds)?,
            None => secondary_prep_range(&ctx.settings, effective_timeline, clip)?,
        };
        state
            .0
            .editor_source
            .write()
            .await
            .retry_prepare(&state, &id, url, start, end, Some(clip_id))
            .await
    } else {
        if !editor_source::needs_prepared_primary(&ctx.job["primarySource"]) {
            return Err(ApiError::missing());
        }
        let target = editor_source::resolve_primary_prep_target(
            &ctx.settings,
            requested,
            requested_segments,
        )?;
        let url = ctx.job["url"].as_str().ok_or_else(ApiError::missing)?;
        state
            .0
            .editor_source
            .write()
            .await
            .retry_prepare_target(&state, &id, url, &target)
            .await
    };
    let status = if prep["status"] == "ready" {
        StatusCode::OK
    } else {
        StatusCode::ACCEPTED
    };
    Ok((status, Json(prep)))
}

async fn source(
    State(state): State<AppState>,
    Param(id): Param<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let path = {
        let db = state.db();
        let ctx = load(&state, &db, &id)?;
        primary_local_source(&state, &db, &ctx.job)?
    }
    .ok_or_else(ApiError::missing)?;
    let mime = match Path::new(&path).extension().and_then(|e| e.to_str()) {
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        _ => "video/mp4",
    };
    media::serve(&state.0.config.clips_dir, &path, mime, &headers, None).await
}

pub(crate) fn effective_cuts_from_settings(s: &Value) -> Vec<MediaCutSegment> {
    let start = s["start"].as_f64().unwrap_or(0.);
    let end = s["end"].as_f64().unwrap_or(0.);
    let cuts = s
        .get("primarySegments")
        .filter(|v| v.is_array())
        .and_then(|v| serde_json::from_value::<Vec<MediaCutSegment>>(v.clone()).ok());
    MediaCutSegment::effective_cuts(start, end, cuts.as_deref())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StrictCutSegment {
    start_sec: f64,
    end_sec: f64,
}

pub(crate) fn validate_and_merge_settings_patch(ctx: &Context, patch: &Value) -> ApiResult<Value> {
    let fields = patch
        .as_object()
        .ok_or_else(|| ApiError::bad("Missing settings"))?;
    if !fields.contains_key("start") || !fields.contains_key("end") {
        return Err(ApiError::bad("Missing trim range"));
    }
    let mut safe = patch.clone();
    public(&mut safe);
    if safe != *patch {
        return Err(ApiError::bad("File paths are not editor settings"));
    }
    let mut s = ctx.settings.clone();
    for (key, val) in fields {
        let valid = match key.as_str() {
            "start" | "end" => val.is_number() && val.as_f64().is_some_and(f64::is_finite),
            "captions" | "normalizeAudio" | "hookBanner" | "twoSpeakers" | "facecam" => {
                val.is_boolean()
            }
            "hookText" => {
                val.is_null()
                    || val
                        .as_str()
                        .is_some_and(|t| t.trim().chars().count() <= 80 && !t.contains('\0'))
            }
            "hookTemplate" => {
                val.is_string() && serde_json::from_value::<HookTemplate>(val.clone()).is_ok()
            }
            "hookMotion" => val.as_object().is_some_and(|motion| {
                let preset = |key: &str| {
                    matches!(
                        motion.get(key).and_then(Value::as_str),
                        Some("none" | "fade" | "zoom" | "slide")
                    )
                };
                motion.len() == 2 && preset("entrance") && preset("exit")
            }),
            "hookDisplayMode" => val.is_null() || HookDisplayMode::from_value(val).is_some(),
            "hookOverlayDuration" => {
                val.is_null() || HookOverlayDuration::from_value(val).is_some()
            }
            "hookOverlayPosition" => {
                serde_json::from_value::<Option<HookOverlayPosition>>(val.clone()).is_ok()
            }
            "microPrompt" => val.is_null() || MicroPromptBadge::from_value(val).is_some(),
            "youtubeCategoryId" => val.is_null() || val.as_str().is_some_and(|id| id.len() <= 32),
            "clipGoal" => val.is_null() || ClipGoal::from_value(val).is_some(),
            "shareSaveAction" => val.is_null() || ShareSaveAction::from_value(val).is_some(),
            "aspectRatio" => matches!(val.as_str(), Some("9:16" | "1:1" | "16:9")),
            "transcriptSource" => {
                matches!(val.as_str(), Some("youtube" | "auto" | "live_chat_stt"))
            }
            "captionLanguage" => matches!(val.as_str(), Some("auto" | "en" | "id")),
            "reframe" => matches!(
                val.as_str(),
                Some("center_crop" | "blurred_fill" | "black_bars" | "face_tracking" | "free_crop")
            ),
            "customHashtags" => val.as_array().is_some_and(|a| {
                a.len() <= 30
                    && a.iter()
                        .all(|t| t.as_str().is_some_and(|t| t.chars().count() <= 100))
            }),
            "facecamLayout" => {
                val.is_null()
                    || serde_json::from_value::<dartclip_core::models::FacecamLayout>(val.clone())
                        .is_ok_and(|v| v.is_valid())
            }
            "freeCrop" => {
                val.is_null() || dartclip_core::models::FreeCrop::from_value(val).is_some()
            }
            "captionStyle" | "sourceWatermark" | "outro" | "splitScreen" => {
                val.is_null() || val.is_object()
            }
            "primarySegments" | "splitTimeline" | "resolvedSplitTimeline" | "splitParts"
            | "captionCueEdits" | "motionSegments" => val.is_null() || val.is_array(),
            "watermark" => val.is_null() || val.is_object() || val.is_array(),
            _ => false,
        };
        if !valid {
            return Err(ApiError::bad(format!("Invalid editor setting: {key}")));
        }
        s[key] = if key == "freeCrop" {
            if val.is_null() {
                Value::Null
            } else {
                json!(dartclip_core::models::FreeCrop::from_value(val).unwrap())
            }
        } else {
            val.clone()
        };
    }
    if s["reframe"].as_str() != Some("free_crop") {
        s["freeCrop"] = Value::Null;
    } else if !s["freeCrop"].is_null() {
        s["freeCrop"] = json!(dartclip_core::models::FreeCrop::from_value(&s["freeCrop"]));
    }

    if fields.get("splitParts").is_some_and(|v| !v.is_null())
        && fields.get("splitTimeline").is_some_and(|v| !v.is_null())
    {
        return Err(ApiError::bad(
            "splitParts and splitTimeline are mutually exclusive",
        ));
    }

    if let Some(raw_edits) = fields.get("captionCueEdits") {
        if raw_edits.is_null() || raw_edits.as_array().is_some_and(Vec::is_empty) {
            s["captionCueEdits"] = Value::Null;
        } else {
            let parsed: Vec<CaptionCueEdit> = serde_json::from_value(raw_edits.clone())
                .map_err(|_| ApiError::bad("Invalid captionCueEdits"))?;
            let normalized =
                CaptionCueEdit::validate_syntax_and_normalize(&parsed).map_err(ApiError::bad)?;
            s["captionCueEdits"] = json!(normalized);
        }
    }

    if let Some(raw_motion) = fields.get("motionSegments") {
        if raw_motion.is_null() || raw_motion.as_array().is_some_and(Vec::is_empty) {
            s["motionSegments"] = Value::Null;
        } else {
            let parsed: Vec<MotionSegment> = serde_json::from_value(raw_motion.clone())
                .map_err(|_| ApiError::bad("Invalid motionSegments"))?;
            MotionSegment::validate_list(&parsed, u64::MAX).map_err(ApiError::bad)?;
            s["motionSegments"] = json!(parsed);
        }
    }

    if !fields.contains_key("primarySegments")
        && (s["start"].as_f64() != ctx.settings["start"].as_f64()
            || s["end"].as_f64() != ctx.settings["end"].as_f64())
    {
        s["primarySegments"] = Value::Null;
    }

    let known_duration = ctx.job["primarySource"]["durationSec"].as_f64();
    let (Some(mut start), Some(mut end)) = (s["start"].as_f64(), s["end"].as_f64()) else {
        return Err(ApiError::bad("Missing trim range"));
    };
    if !start.is_finite() || !end.is_finite() || start < 0. || end <= 0. {
        return Err(ApiError::bad("Invalid trim range"));
    }
    let mut active_cuts: Option<Vec<MediaCutSegment>> = None;
    if !s["primarySegments"].is_null() {
        let strict_cuts: Vec<StrictCutSegment> =
            serde_json::from_value(s["primarySegments"].clone())
                .map_err(|_| ApiError::bad("Invalid primarySegments"))?;
        let raw_cuts: Vec<MediaCutSegment> = strict_cuts
            .into_iter()
            .map(|c| MediaCutSegment {
                start_sec: c.start_sec,
                end_sec: c.end_sec,
            })
            .collect();
        let canonical = MediaCutSegment::canonicalize_list(&raw_cuts, known_duration)
            .ok_or_else(|| ApiError::bad("Invalid primarySegments"))?;
        start = canonical[0].start_sec;
        end = canonical[canonical.len() - 1].end_sec;
        s["start"] = json!(start);
        s["end"] = json!(end);
        if canonical.len() == 1 {
            s["primarySegments"] = Value::Null;
        } else {
            if canonical != raw_cuts {
                s["primarySegments"] = json!(canonical);
            }
            active_cuts = Some(canonical);
        }
    } else if end - start < 0.2 - 1e-9
        || MediaCutSegment::frames(start, end) < EDITOR_MIN_SEGMENT_FRAMES
    {
        return Err(ApiError::bad(
            "End must be at least 0.2 seconds (6 frames) after start.",
        ));
    }

    if s["aspectRatio"] != "9:16" {
        s["twoSpeakers"] = json!(false);
        s["facecam"] = json!(false);
    }
    if s["twoSpeakers"] == true {
        s["facecam"] = json!(false);
    }
    if s["facecam"] != true {
        s["facecamLayout"] = Value::Null;
    }
    if !fields.contains_key("splitScreen")
        && (s["aspectRatio"] != "9:16" || s["facecam"] == true || s["twoSpeakers"] == true)
    {
        s["splitScreen"] = Value::Null;
    }

    let old_cuts = effective_cuts_from_settings(&ctx.settings);
    let new_cuts = MediaCutSegment::effective_cuts(start, end, active_cuts.as_deref());
    let total_frames = MediaCutSegment::total_frames(start, end, active_cuts.as_deref());

    if fields.contains_key("motionSegments") {
        if !s["motionSegments"].is_null() {
            let segs: Vec<MotionSegment> = serde_json::from_value(s["motionSegments"].clone())
                .map_err(|_| ApiError::bad("Invalid motionSegments"))?;
            MotionSegment::validate_list(&segs, total_frames).map_err(ApiError::bad)?;
        }
    } else if !s["motionSegments"].is_null() {
        let existing_segs: Vec<MotionSegment> = serde_json::from_value(s["motionSegments"].clone())
            .map_err(|_| ApiError::bad("Invalid motionSegments"))?;
        if old_cuts != new_cuts {
            let reflowed = MotionSegment::reflow(&existing_segs, &old_cuts, &new_cuts);
            if reflowed.is_empty() {
                s["motionSegments"] = Value::Null;
            } else {
                MotionSegment::validate_list(&reflowed, total_frames).map_err(ApiError::bad)?;
                s["motionSegments"] = json!(reflowed);
            }
        } else {
            MotionSegment::validate_list(&existing_segs, total_frames).map_err(ApiError::bad)?;
        }
    }

    Ok(s)
}

fn prepare(
    state: &AppState,
    db: &Connection,
    ctx: &Context,
    s: &mut Value,
    timeline_patch: Option<&Value>,
    split_parts_patch: Option<&Value>,
    composition_preview_key: Option<&str>,
    render_id: &str,
) -> ApiResult<JobData> {
    let (Some(start), Some(end)) = (s["start"].as_f64(), s["end"].as_f64()) else {
        return Err(ApiError::bad("Missing trim range"));
    };
    let known_duration = ctx.job["primarySource"]["durationSec"].as_f64();
    let mut primary_duration = None;
    let mut active_cuts = None;
    if !s["primarySegments"].is_null() {
        let cuts: Vec<MediaCutSegment> = serde_json::from_value(s["primarySegments"].clone())
            .map_err(|_| ApiError::bad("Invalid primarySegments"))?;
        primary_duration = Some(
            cuts.iter()
                .map(|cut| cut.end_sec - cut.start_sec)
                .sum::<f64>(),
        );
        active_cuts = Some(cuts);
    }
    if end <= start {
        return Err(ApiError::bad("Invalid trim range"));
    }
    if known_duration.is_some_and(|duration| end > duration + 0.001) {
        return Err(ApiError::bad("Trim range exceeds source duration"));
    }

    let edl_cuts = MediaCutSegment::effective_cuts(start, end, active_cuts.as_deref());
    if !s["captionCueEdits"].is_null() {
        let edits: Vec<CaptionCueEdit> = serde_json::from_value(s["captionCueEdits"].clone())
            .map_err(|_| ApiError::bad("Invalid captionCueEdits"))?;
        if !edits.is_empty() {
            let captions_on = s["captions"].as_bool().unwrap_or(true);
            match &ctx.caption_source {
                Some(src) => {
                    src.validate_edits(&edits, known_duration)
                        .map_err(ApiError::bad)?;
                    if captions_on && !src.covers_edl(&edl_cuts) {
                        return Err(ApiError::coded(
                            StatusCode::UNPROCESSABLE_ENTITY,
                            "caption_source_incomplete",
                            "Timed caption coverage is incomplete for the retained timeline segments.",
                        ));
                    }
                }
                None => {
                    if captions_on {
                        return Err(ApiError::coded(
                            StatusCode::UNPROCESSABLE_ENTITY,
                            "caption_source_incomplete",
                            "Timed caption source is not prepared for the active timeline.",
                        ));
                    }
                    return Err(ApiError::bad("Unknown caption cue IDs for this clip."));
                }
            }
        }
    }

    let hook_text = s["hookText"].as_str().unwrap_or_default();
    let effective_duration = primary_duration.unwrap_or(end - start);
    let mut raw = json!({"jobId":render_id,"url":ctx.job["url"],"mode":"manual","ranges":[{"start":start,"end":end,"title":ctx.clip["title"],"hookText":hook_text}],"params":{"clipCount":1,"targetDurationSec":effective_duration},"hookText":hook_text,"editorTimelineVersion":1});
    if primary_duration.is_some() {
        raw["ranges"][0]["primarySegments"] = s["primarySegments"].clone();
    }
    if s["captionCueEdits"]
        .as_array()
        .is_some_and(|a| !a.is_empty())
    {
        raw["ranges"][0]["captionCueEdits"] = s["captionCueEdits"].clone();
    }
    if s["motionSegments"]
        .as_array()
        .is_some_and(|a| !a.is_empty())
    {
        raw["ranges"][0]["motionSegments"] = s["motionSegments"].clone();
    }
    for &key in KEYS {
        if !matches!(
            key,
            "primarySegments"
                | "splitTimeline"
                | "splitParts"
                | "captionCueEdits"
                | "motionSegments"
        ) {
            raw[key] = s[key].clone()
        }
    }
    for key in [
        "viralScore",
        "scores",
        "primaryGoalFit",
        "selectionReason",
        "hookVariants",
    ] {
        if let Some(value) = ctx.clip.get(key) {
            raw["ranges"][0][key] = value.clone();
        }
    }
    raw["primarySource"] = ctx.job["primarySource"].clone();
    if let Some(path) = primary_local_source(state, db, &ctx.job)? {
        if raw["primarySource"]["clipId"] == ctx.clip["id"] {
            return Err(ApiError::bad(
                "A clip cannot use its own render as a source",
            ));
        }
        raw["primarySource"]["filePath"] = json!(path)
    } else if !editor_source::needs_prepared_primary(&raw["primarySource"]) {
        return Err(ApiError(
            StatusCode::NOT_FOUND,
            "Editor source video is unavailable.".into(),
        ));
    } else {
        source_url(&raw["url"])?;
        raw["primarySource"] = Value::Null
    }
    let mut split = jobs::resolve_split(
        db,
        &raw["splitScreen"],
        &jobs::SplitOpts {
            aspect_ratio: raw["aspectRatio"].as_str().unwrap_or("9:16"),
            facecam: raw["facecam"] == true,
            two_speakers: raw["twoSpeakers"] == true,
            allow_partial_three_panel: true,
            original_split: Some(&ctx.job["splitScreen"]),
        },
    )?;
    let three_panel = split["layout"] == "three_panel";
    let split_cfg: Option<SplitScreenConfig> = if split["enabled"] == true {
        serde_json::from_value(split.clone()).ok()
    } else {
        None
    };
    let same_trim = Some(start) == ctx.settings["start"].as_f64()
        && Some(end) == ctx.settings["end"].as_f64()
        && s.get("primarySegments") == ctx.settings.get("primarySegments");
    let resolved_split_parts: Option<Value> = if let Some(patch) = split_parts_patch {
        if patch.is_null() {
            Some(Value::Null)
        } else {
            let parts: Vec<SplitPart> = serde_json::from_value(patch.clone())
                .map_err(|_| ApiError::bad("Invalid splitParts"))?;
            let normalized =
                SplitPart::validate_and_normalize(&parts, &edl_cuts, split_cfg.as_ref(), true)
                    .map_err(|e| ApiError::bad(format!("Invalid splitParts: {e}")))?;
            Some(json!(normalized))
        }
    } else if timeline_patch.is_some_and(|v| !v.is_null()) {
        None
    } else if same_trim && split["enabled"] == true {
        ctx.range["splitParts"]
            .as_array()
            .filter(|parts| !parts.is_empty())
            .and_then(|_| {
                let parts: Vec<SplitPart> =
                    serde_json::from_value(ctx.range["splitParts"].clone()).ok()?;
                let normalized =
                    SplitPart::validate_and_normalize(&parts, &edl_cuts, split_cfg.as_ref(), false)
                        .ok()?;
                Some(json!(normalized))
            })
    } else {
        None
    };
    let has_active_split_parts = resolved_split_parts.as_ref().is_some_and(|v| !v.is_null());
    if let Some(clips) = split.get_mut("clips").and_then(Value::as_array_mut) {
        for c in clips.iter_mut() {
            if c["kind"] != "url" {
                if c["kind"] == "clip" && c["clipId"] == ctx.clip["id"] {
                    return Err(ApiError::bad(
                        "A clip cannot use its own render as a source",
                    ));
                }
                c["filePath"] = json!(local_source(state, db, c)?);
            }
        }
        if three_panel {
            if let Some(parts) = resolved_split_parts.as_ref().filter(|v| !v.is_null()) {
                raw["ranges"][0]["splitParts"] = parts.clone();
            } else if let Some(images) = ctx.range.get("panelImages") {
                raw["ranges"][0]["panelImages"] = images.clone();
            }
            raw["ranges"] = jobs::resolve_three_panel_ranges(db, &raw["ranges"], &split)?;
        }
    }
    if let Some(parts) = resolved_split_parts {
        if !parts.is_null() {
            if !three_panel {
                raw["ranges"][0]["splitParts"] = parts.clone();
            }
            s["splitParts"] = parts;
        } else {
            s["splitParts"] = Value::Null;
        }
    } else {
        s.as_object_mut().unwrap().remove("splitParts");
    }
    let valid_split = split["enabled"] == true && !three_panel;
    let owns_clip = |id: &Value| {
        split["clips"]
            .as_array()
            .is_some_and(|clips| clips.iter().any(|clip| clip["id"] == *id))
    };
    let timeline = if has_active_split_parts {
        None
    } else if let Some(patch) = timeline_patch {
        if !patch.is_null() {
            let cuts: Vec<SplitScreenSegment> = serde_json::from_value(patch.clone())
                .map_err(|_| ApiError::bad("Invalid splitTimeline"))?;
            let fields = [
                "atStart",
                "atEnd",
                "clipId",
                "sourceStartSec",
                "sourceEndSec",
                "reason",
            ];
            let valid_fields = patch.as_array().is_some_and(|cuts| {
                cuts.iter().all(|cut| {
                    cut.as_object().is_some_and(|cut| {
                        ["atStart", "atEnd", "clipId"]
                            .iter()
                            .all(|field| cut.contains_key(*field))
                            && cut.iter().all(|(field, value)| {
                                fields.contains(&field.as_str()) && !value.is_null()
                            })
                    })
                })
            });
            if !valid_split
                || !valid_fields
                || !SplitScreenSegment::valid_manual_timeline(&cuts)
                || cuts.iter().any(|cut| !owns_clip(&json!(cut.clip_id)))
            {
                return Err(ApiError::bad("Invalid splitTimeline"));
            }
        }
        Some(patch.clone())
    } else if valid_split
        && Some(start) == ctx.settings["start"].as_f64()
        && Some(end) == ctx.settings["end"].as_f64()
    {
        ctx.range["splitTimeline"]
            .as_array()
            .filter(|cuts| !cuts.is_empty() && cuts.iter().all(|cut| owns_clip(&cut["clipId"])))
            .map(|cuts| json!(cuts))
    } else {
        None
    };
    if let Some(timeline) = timeline {
        if !timeline.is_null() {
            raw["ranges"][0]["splitTimeline"] = timeline.clone();
        }
        s["splitTimeline"] = timeline;
    } else {
        s.as_object_mut().unwrap().remove("splitTimeline");
    }
    raw["splitScreen"] = split;
    s["splitScreen"] = raw["splitScreen"].clone();
    public(&mut s["splitScreen"]);
    let preserved_resolved = if !has_active_split_parts
        && s.get("splitTimeline").is_none_or(Value::is_null)
        && timeline_patch.is_none()
        && split_parts_patch.is_none()
        && valid_split
        && same_trim
        && broll_program_inputs_unchanged(&ctx.settings["splitScreen"], &s["splitScreen"])
    {
        ctx.range
            .get("resolvedSplitTimeline")
            .or_else(|| ctx.settings.get("resolvedSplitTimeline"))
            .and_then(Value::as_array)
            .filter(|cuts| {
                !cuts.is_empty()
                    && cuts.iter().all(|cut| {
                        s["splitScreen"]["clips"]
                            .as_array()
                            .is_some_and(|clips| clips.iter().any(|c| c["id"] == cut["clipId"]))
                    })
            })
            .map(|cuts| json!(cuts))
    } else {
        None
    };
    if let Some(resolved) = preserved_resolved {
        raw["ranges"][0]["resolvedSplitTimeline"] = resolved.clone();
        s["resolvedSplitTimeline"] = resolved;
    } else {
        s.as_object_mut().unwrap().remove("resolvedSplitTimeline");
    }

    let locked_analysis = if let Some(comp_key) = composition_preview_key {
        let clip_id = ctx.clip["id"].as_str().unwrap_or_default();
        let revision = ctx.clip["editorRevision"].as_i64().unwrap_or(0);
        let sig = editor_nle::compute_composition_signature(
            clip_id,
            revision,
            &edl_cuts,
            s,
            &s["splitScreen"],
            s.get("splitTimeline").unwrap_or(&Value::Null),
            s.get("resolvedSplitTimeline").unwrap_or(&Value::Null),
            s.get("splitParts").unwrap_or(&Value::Null),
        );
        editor_nle::verify_composition_key_for_save(state, clip_id, revision, &sig, comp_key)?
    } else {
        None
    };

    let range = &raw["ranges"][0];
    s["editorRange"] = json!({
        "primarySegments": range["primarySegments"],
        "splitTimeline": range["splitTimeline"],
        "resolvedSplitTimeline": range["resolvedSplitTimeline"],
        "splitParts": range["splitParts"],
        "panelImages": range["panelImages"],
        "captionCueEdits": range["captionCueEdits"],
        "motionSegments": range["motionSegments"],
    });
    public(&mut s["editorRange"]);
    raw["watermark"] = assets::resolve_watermarks(db, &s["watermark"])?;
    raw["outro"] = assets::resolve_outro(db, &s["outro"])?;
    let mut job = JobData::from_json(raw).map_err(ApiError::bad)?;
    job.editor_timeline_version = Some(1);
    job.editor_caption_source = ctx.caption_source.clone();
    job.editor_composition_analysis = locked_analysis;
    jobs::apply_workspace(db, &mut job, ctx.clip["workspaceId"].as_str())?;
    Ok(job)
}

async fn save(
    State(state): State<AppState>,
    Param(original): Param<String>,
    Json(request): Json<Value>,
) -> ApiResult<Response> {
    let Some(req_obj) = request.as_object() else {
        return Err(ApiError::bad("Invalid save request body"));
    };
    if req_obj
        .keys()
        .any(|k| !matches!(k.as_str(), "mode" | "settings" | "compositionPreviewKey"))
    {
        return Err(ApiError::bad("Unexpected field in save request"));
    }
    let overwrite = match request["mode"].as_str() {
        Some("overwrite") => true,
        Some("new") => false,
        _ => return Err(ApiError::bad("Expected overwrite or new")),
    };
    let composition_preview_key = match req_obj.get("compositionPreviewKey") {
        None => None,
        Some(v) => {
            let Some(k) = v.as_str().filter(|k| valid_editor_id(k)) else {
                return Err(ApiError::bad("Invalid compositionPreviewKey"));
            };
            Some(k)
        }
    };
    let root = &state.0.config.clips_dir;
    let staging = tempfile::Builder::new().prefix("edit-").tempdir_in(root)?;
    let render_id = staging
        .path()
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    let (db, ctx, settings, job) = {
        let db = state.db();
        let ctx = load(&state, &db, &original)?;
        if ctx.job["status"].as_str() != Some("done") {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "Wait for the job to finish before saving edits.".into(),
            ));
        }
        let patch = &request["settings"];
        let fields = patch
            .as_object()
            .ok_or_else(|| ApiError::bad("Missing settings"))?;
        let mut s = validate_and_merge_settings_patch(&ctx, patch)?;
        let job = prepare(
            &state,
            &db,
            &ctx,
            &mut s,
            fields.get("splitTimeline"),
            fields.get("splitParts"),
            composition_preview_key,
            &render_id,
        )?;
        (db, ctx, s, job)
    };

    let mut pending_settings = settings.clone();
    pending_settings
        .as_object_mut()
        .unwrap()
        .remove("editorRange");
    public(&mut pending_settings);
    let cancel = state.0.stop.child_token();
    {
        let mut store = state
            .0
            .editor_renders
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let started_at = Instant::now();
        let entry = RenderEntry {
            source_clip_id: original.clone(),
            job_id: ctx.clip["jobId"].as_str().unwrap().into(),
            workspace_id: ctx.clip["workspaceId"]
                .as_str()
                .or_else(|| ctx.job["workspaceId"].as_str())
                .map(str::to_owned),
            title: ctx.clip["title"].as_str().unwrap().into(),
            mode: if overwrite { "overwrite" } else { "new" },
            progress: None,
            pending_settings,
            started_at,
            updated_at: started_at,
            cancelled: false,
            committing: false,
            cancel: cancel.clone(),
            status: "rendering",
            clip_id: None,
            error: None,
        };
        if let Some(existing_id) = store.try_start(&db, &render_id, entry)? {
            let mut body = json!({
                "statusCode": 409,
                "message": "This clip is already rendering. Wait until it finishes.",
                "error": "Conflict",
            });
            if store.active_render(&original).is_some() {
                body["renderId"] = json!(existing_id);
            }
            return Ok((StatusCode::CONFLICT, Json(body)).into_response());
        }
    }

    drop(db);
    let bg_state = state.clone();
    let bg_original = original.clone();
    let bg_render_id = render_id.clone();
    tokio::spawn(async move {
        let mut guard = RenderGuard {
            state: bg_state.clone(),
            clip_id: bg_original.clone(),
            render_id: bg_render_id.clone(),
            settled: false,
        };
        match execute_render(
            &bg_state,
            &bg_original,
            overwrite,
            ctx,
            settings,
            job,
            staging,
            cancel,
        )
        .await
        {
            Ok(()) => guard.settled = true,
            Err(ApiError(_, message)) => {
                let err = if message.trim().is_empty() {
                    GENERIC_FAILURE.to_owned()
                } else {
                    message
                };
                guard.fail(err);
            }
        }
    });

    Ok((
        StatusCode::ACCEPTED,
        Json(json!({ "renderId": render_id, "status": "rendering" })),
    )
        .into_response())
}

async fn execute_render(
    state: &AppState,
    original: &str,
    overwrite: bool,
    ctx: Context,
    mut settings: Value,
    job: JobData,
    staging: tempfile::TempDir,
    cancel: CancellationToken,
) -> ApiResult<()> {
    let root = &state.0.config.clips_dir;
    let (pipeline, _llm) = state.pipeline().await?;
    let result = pipeline
        .run_job(&job, &cancel, |progress: JobProgress| {
            let mut store = state
                .0
                .editor_renders
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = store
                .renders
                .get_mut(&job.job_id)
                .filter(|entry| entry.status == "rendering")
            {
                entry.progress = Some(RenderProgress {
                    stage: progress.stage,
                    percent: progress.percent.round().clamp(0., 100.),
                    message: progress.message,
                });
                entry.updated_at = Instant::now();
            }
            std::future::ready(())
        })
        .await?;
    let [c] = result.clips.as_slice() else {
        return Err(ApiError::bad("Expected exactly one rendered clip"));
    };
    let file = media::checked_path(staging.path(), &c.file)?;
    if file.metadata()?.len() == 0 {
        return Err(ApiError::bad("Empty rendered clip"));
    }
    {
        let mut store = state
            .0
            .editor_renders
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let entry = store
            .renders
            .get_mut(&job.job_id)
            .ok_or_else(ApiError::missing)?;
        if entry.cancelled || cancel.is_cancelled() {
            return Err(ApiError::bad(CANCELLED_FAILURE));
        }
        entry.committing = true;
    }
    let mut db = state.db();
    let tx = db.transaction()?;
    let current = load(state, &tx, original)?;
    if current.path != ctx.path
        || current.clip["editorRevision"] != ctx.clip["editorRevision"]
        || current.job["status"] != "done"
        || current.job["runSeq"] != ctx.job["runSeq"]
    {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "Clip changed while rendering".into(),
        ));
    }
    let clip_id = if overwrite { original.to_owned() } else { id() };
    let job_id = ctx.clip["jobId"].as_str().unwrap();
    let parent = media::checked_path(root, &ctx.path)?
        .parent()
        .unwrap()
        .to_owned();
    let dest = parent.join(format!("edit-{}.mp4", id()));
    let rel = dest.strip_prefix(root).unwrap().to_string_lossy();
    let engagement = db::engagement_json(&json!(c), db::CLIP_ENGAGEMENT_FIELDS);
    let known_dur = ctx.job["primarySource"]["durationSec"].as_f64();
    let incoming_cap = c
        .editor_caption_source
        .as_ref()
        .filter(|src| src.validate(known_dur).is_ok());
    let merged_cap = match (&current.caption_source, incoming_cap) {
        (Some(existing), Some(inc)) => Some(existing.merge(inc, known_dur)),
        (Some(existing), None) => Some(existing.clone()),
        (None, Some(inc)) => Some(inc.clone()),
        (None, None) => None,
    };
    let merged_cap_json = merged_cap
        .as_ref()
        .and_then(|src| serde_json::to_string(src).ok());
    let args: &[&dyn rusqlite::ToSql] = params![
        clip_id,
        job_id,
        c.title,
        c.start,
        c.end,
        rel,
        c.caption,
        json!(c.hashtags).to_string(),
        json!(c.platform_captions).to_string(),
        c.transcript,
        c.viral_score,
        c.hook_text,
        engagement,
        merged_cap_json,
        now(),
        original,
    ];
    if overwrite {
        tx.execute(
            "UPDATE clips SET job_id=?2,title=?3,start_sec=?4,end_sec=?5,file_path=?6,caption=?7,hashtags_json=?8,platform_captions_json=?9,transcript=?10,viral_score=?11,hook_text=?12,engagement_json=?13,editor_caption_source_json=COALESCE(?14,editor_caption_source_json),downloaded_at=NULL,remote_clip_id=NULL,remote_api_base_url=NULL,editor_revision=editor_revision+1 WHERE id=?1",
            &args[..14],
        )?;
    } else {
        tx.execute(
            "INSERT INTO clips(id,job_id,title,start_sec,end_sec,file_path,caption,hashtags_json,platform_captions_json,transcript,viral_score,hook_text,engagement_json,editor_caption_source_json,created_at,workspace_id) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,(SELECT workspace_id FROM clips WHERE id=?16))",
            args,
        )?;
    }
    if let Some(segs) = c
        .resolved_split_timeline
        .as_ref()
        .filter(|segs| {
            !segs.is_empty()
                && settings["splitScreen"]["enabled"] == true
                && settings["splitScreen"]["layout"] != "three_panel"
                && settings["splitTimeline"]
                    .as_array()
                    .is_none_or(Vec::is_empty)
                && settings["splitParts"].as_array().is_none_or(Vec::is_empty)
        })
    {
        let resolved = json!(segs);
        settings["resolvedSplitTimeline"] = resolved.clone();
        if let Some(range) = settings
            .get_mut("editorRange")
            .and_then(Value::as_object_mut)
        {
            range.insert("resolvedSplitTimeline".into(), resolved);
        }
    } else {
        if let Some(obj) = settings.as_object_mut() {
            obj.remove("resolvedSplitTimeline");
        }
        if let Some(range) = settings
            .get_mut("editorRange")
            .and_then(Value::as_object_mut)
        {
            range.insert("resolvedSplitTimeline".into(), Value::Null);
        }
    }
    tx.execute(
        "INSERT OR REPLACE INTO editor_clips(clip_id,settings) VALUES(?1,?2)",
        params![clip_id, settings.to_string()],
    )?;
    save_terminal(&tx, &job.job_id, "done", Some(&clip_id), None)?;
    let staged_poster = dartclip_core::hook_thumbnail::poster_path(&file);
    let dest_poster = dartclip_core::hook_thumbnail::poster_path(&dest);
    std::fs::rename(&file, &dest)?;
    let moved_poster =
        staged_poster.is_file() && std::fs::rename(&staged_poster, &dest_poster).is_ok();
    if let Err(e) = tx.commit() {
        let _ = std::fs::remove_file(&dest);
        if moved_poster {
            let _ = std::fs::remove_file(&dest_poster);
        }
        return Err(e.into());
    }
    if overwrite {
        let _ = media::remove_file(root, &ctx.path);
        media::remove_thumbnail(root, &clip_id, &ctx.path)
    }
    state
        .0
        .editor_renders
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .finish(original, &job.job_id, "done", Some(clip_id), None);
    jobs::publish(state, &db, job_id);
    Ok(())
}
