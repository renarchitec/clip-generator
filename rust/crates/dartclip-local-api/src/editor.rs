use super::*;
use axum::{
    extract::{Path as Param, Query},
    http::HeaderMap,
};
use dartclip_core::models::{
    ClipGoal, HookDisplayMode, HookOverlayDuration, MicroPromptBadge, ShareSaveAction,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::time::{Duration, Instant};

const RENDER_STATE_TTL: Duration = Duration::from_secs(60 * 60);
const RENDER_STATE_CAP: usize = 500;
const GENERIC_FAILURE: &str = "Clip render failed. Original clip was kept.";

#[derive(Default)]
pub(crate) struct RenderStore {
    renders: HashMap<String, RenderEntry>,
    active_by_clip: HashMap<String, String>,
}

#[derive(Clone)]
struct RenderEntry {
    source_clip_id: String,
    status: &'static str,
    clip_id: Option<String>,
    error: Option<String>,
    updated_at: Instant,
}

impl RenderStore {
    fn prune(&mut self) {
        let now = Instant::now();
        self.renders.retain(|_, entry| {
            entry.status == "rendering" || now.duration_since(entry.updated_at) <= RENDER_STATE_TTL
        });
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

    fn active_render(&self, clip_id: &str) -> Option<Value> {
        let render_id = self.active_by_clip.get(clip_id)?;
        let entry = self.renders.get(render_id)?;
        if entry.status != "rendering" {
            return None;
        }
        Some(json!({ "renderId": render_id, "status": "rendering" }))
    }

    fn active_clip_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .active_by_clip
            .iter()
            .filter(|(_, render_id)| {
                self.renders
                    .get(*render_id)
                    .is_some_and(|entry| entry.status == "rendering")
            })
            .map(|(clip_id, _)| clip_id.clone())
            .collect();
        ids.sort();
        ids
    }

    fn try_start(&mut self, clip_id: &str, render_id: &str) -> Result<(), Option<String>> {
        if let Some(existing) = self.active_by_clip.get(clip_id) {
            return Err(Some(existing.clone()));
        }
        self.prune();
        self.renders.insert(
            render_id.to_owned(),
            RenderEntry {
                source_clip_id: clip_id.to_owned(),
                status: "rendering",
                clip_id: None,
                error: None,
                updated_at: Instant::now(),
            },
        );
        self.active_by_clip
            .insert(clip_id.to_owned(), render_id.to_owned());
        Ok(())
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
            entry.status = status;
            entry.clip_id = output_clip_id;
            entry.error = error;
            entry.updated_at = Instant::now();
        }
        if self
            .active_by_clip
            .get(clip_id)
            .is_some_and(|active| active == render_id)
        {
            self.active_by_clip.remove(clip_id);
        }
    }

    fn status(&mut self, clip_id: &str, render_id: &str) -> Option<Value> {
        self.prune();
        let entry = self.renders.get(render_id)?;
        if entry.source_clip_id != clip_id {
            return None;
        }
        let mut out = json!({ "status": entry.status });
        if let Some(id) = &entry.clip_id {
            out["clipId"] = json!(id);
        }
        if let Some(err) = &entry.error {
            out["error"] = json!(err);
        }
        Some(out)
    }
}

/// Ensures an in-flight render lock is released even if the background task is cancelled or panics.
struct RenderGuard {
    state: AppState,
    clip_id: String,
    render_id: String,
    settled: bool,
}

impl RenderGuard {
    fn settle(
        mut self,
        status: &'static str,
        output_clip_id: Option<String>,
        error: Option<String>,
    ) {
        let mut store = self
            .state
            .0
            .editor_renders
            .write()
            .unwrap_or_else(|e| e.into_inner());
        store.finish(
            &self.clip_id,
            &self.render_id,
            status,
            output_clip_id,
            error,
        );
        self.settled = true;
    }
}

impl Drop for RenderGuard {
    fn drop(&mut self) {
        if !self.settled {
            let mut store = self
                .state
                .0
                .editor_renders
                .write()
                .unwrap_or_else(|e| e.into_inner());
            store.finish(
                &self.clip_id,
                &self.render_id,
                "failed",
                None,
                Some(GENERIC_FAILURE.into()),
            );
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
        .route("/api/clips/{id}/editor/source", get(source))
        .route("/api/clips/{id}/editor/source/retry", post(retry_source))
        .route(
            "/api/clips/{id}/editor/source/{fingerprint}",
            get(source_fingerprint),
        )
}

#[derive(serde::Deserialize)]
struct SourceRangeQuery {
    #[serde(rename = "sourceStart")]
    source_start: Option<String>,
    #[serde(rename = "sourceEnd")]
    source_end: Option<String>,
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
    "microPromptBadge",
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
];

fn public(v: &mut Value) {
    match v {
        Value::Object(obj) => {
            obj.remove("filePath");
            obj.remove("file_path");
            for v in obj.values_mut() {
                public(v)
            }
        }
        Value::Array(a) => a.iter_mut().for_each(public),
        _ => (),
    }
}

struct Context {
    clip: Value,
    job: Value,
    settings: Value,
    path: String,
}

fn load(db: &Connection, id: &str) -> ApiResult<Context> {
    let (job_id, path, mut clip): (String, String, Value) =
        db.query_row("SELECT * FROM clips WHERE id=?1", [id], |r| {
            Ok((r.get("job_id")?, r.get("file_path")?, db::clip(r)?))
        })?;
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
    clip["jobId"] = json!(job_id);
    clip["url"] = job["url"].clone();
    clip["primarySource"] = job["primarySource"].clone();
    public(&mut clip);
    let mut settings =
        json!({"start":clip["startSec"],"end":clip["endSec"],"hookText":clip["hookText"]});
    for &key in KEYS {
        settings[key] = job[key].clone()
    }
    if let Some(badge) = clip.get("microPromptBadge") {
        settings["microPromptBadge"] = badge.clone();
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
    if let Some(saved) = db
        .query_row(
            "SELECT settings FROM editor_clips WHERE clip_id=?1",
            [id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        settings = serde_json::from_str(&saved).map_err(anyhow::Error::from)?
    }
    if !settings["hookMotion"].is_object() {
        settings["hookMotion"] = json!({"entrance": "none", "exit": "none"});
    }
    public(&mut settings);
    Ok(Context {
        job,
        clip,
        settings,
        path,
    })
}

fn local_source(state: &AppState, db: &Connection, src: &Value) -> ApiResult<Option<String>> {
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

async fn active_renders(State(state): State<AppState>) -> Json<Value> {
    let store = state
        .0
        .editor_renders
        .read()
        .unwrap_or_else(|e| e.into_inner());
    Json(json!({ "clipIds": store.active_clip_ids() }))
}

async fn render_status(
    State(state): State<AppState>,
    Param((id, render_id)): Param<(String, String)>,
) -> ApiResult<Json<Value>> {
    let mut store = state
        .0
        .editor_renders
        .write()
        .unwrap_or_else(|e| e.into_inner());
    store
        .status(&id, &render_id)
        .map(Json)
        .ok_or_else(ApiError::missing)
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
    let (ctx, local_path) = {
        let db = state.db();
        let ctx = load(&db, &id)?;
        let local_path = local_source(&state, &db, &ctx.job["primarySource"])?;
        (ctx, local_path)
    };
    let (start, end) = match range_query {
        Some((start, end)) => (start, end),
        None => editor_source::resolve_prep_range(&ctx.settings, None, None)?,
    };
    let active_render = state
        .0
        .editor_renders
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .active_render(&id);
    let primary = &ctx.job["primarySource"];
    let mut body = json!({
        "clip": ctx.clip,
        "settings": ctx.settings,
        "activeRender": active_render,
    });
    if let Some(_) = local_path {
        body["sourceUrl"] = json!(format!("/api/clips/{id}/editor/source"));
        body["sourceTimelineOffset"] = json!(0);
    } else if editor_source::needs_prepared_primary(primary) {
        let url = ctx.job["url"].as_str().unwrap_or_default();
        let mut store = state.0.editor_source.write().await;
        let resolved = store.resolve_for_get(&state, &id, url, start, end).await;
        if let Some(source_url) = resolved.source_url {
            body["sourceUrl"] = json!(source_url);
        } else {
            body["sourceUrl"] = Value::Null;
        }
        if let Some(offset) = resolved.source_timeline_offset {
            body["sourceTimelineOffset"] = json!(offset);
        }
        if let Some(prep) = resolved.source_prep {
            body["sourcePrep"] = prep;
        }
    } else {
        body["sourceUrl"] = Value::Null;
        body["sourcePrep"] = json!({
            "status":"unavailable",
            "rangeKey": editor_source::format_range_key(start, end),
        });
        body["sourceTimelineOffset"] = json!(start);
    }
    Ok(Json(body))
}

async fn source_fingerprint(
    State(state): State<AppState>,
    Param((id, fingerprint)): Param<(String, String)>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let rel = state.0.editor_source.read().await.stream_relative(
        &state.0.config.clips_dir,
        &id,
        &fingerprint,
    )?;
    media::serve(&state.0.config.clips_dir, &rel, "video/mp4", &headers, None).await
}

async fn retry_source(
    State(state): State<AppState>,
    Param(id): Param<String>,
    Json(body): Json<Value>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let (start, end) = editor_source::parse_range_body(&body)?;
    let url = {
        let db = state.db();
        load(&db, &id)?.job["url"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    };
    let prep = {
        let mut store = state.0.editor_source.write().await;
        store.retry_prepare(&state, &id, &url, start, end).await
    };
    let editor = view(
        State(state.clone()),
        Param(id.clone()),
        Query(SourceRangeQuery {
            source_start: Some(start.to_string()),
            source_end: Some(end.to_string()),
        }),
    )
    .await?;
    if editor.0.get("sourceUrl").is_some_and(|u| !u.is_null()) && prep["status"] == "ready" {
        return Ok((StatusCode::OK, Json(prep)));
    }
    Ok((StatusCode::ACCEPTED, Json(prep)))
}

async fn source(
    State(state): State<AppState>,
    Param(id): Param<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let path = {
        let db = state.db();
        local_source(&state, &db, &load(&db, &id)?.job["primarySource"])?
    }
    .ok_or_else(ApiError::missing)?;
    let mime = match Path::new(&path).extension().and_then(|e| e.to_str()) {
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        _ => "video/mp4",
    };
    media::serve(&state.0.config.clips_dir, &path, mime, &headers, None).await
}

fn prepare(
    state: &AppState,
    db: &Connection,
    ctx: &Context,
    s: &Value,
    render_id: &str,
) -> ApiResult<JobData> {
    let (Some(start), Some(end)) = (s["start"].as_f64(), s["end"].as_f64()) else {
        return Err(ApiError::bad("Missing trim range"));
    };
    if start < 0. || end <= start {
        return Err(ApiError::bad("Invalid trim range"));
    }
    let hook_text = s["hookText"].as_str().unwrap_or_default();
    let mut raw = json!({"jobId":render_id,"url":ctx.job["url"],"mode":"manual","ranges":[{"start":start,"end":end,"title":ctx.clip["title"],"hookText":hook_text}],"params":{"clipCount":1,"targetDurationSec":end-start},"hookText":hook_text});
    for &key in KEYS {
        raw[key] = s[key].clone()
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
    if let Some(path) = local_source(state, db, &raw["primarySource"])? {
        raw["primarySource"]["filePath"] = json!(path)
    } else {
        source_url(&raw["url"])?;
        raw["primarySource"] = Value::Null
    }
    if let Some(clips) = raw["splitScreen"]
        .get_mut("clips")
        .and_then(Value::as_array_mut)
    {
        for c in clips {
            match c["kind"].as_str() {
                Some("url") => {
                    source_url(&c["url"])?;
                }
                Some("clip") => {
                    c["filePath"] = json!(local_source(state, db, c)?);
                }
                Some("upload") => {
                    let orig = ctx.job["splitScreen"]["clips"]
                        .as_array()
                        .and_then(|a| {
                            a.iter().find(|x| {
                                x["kind"] == "upload"
                                    && !x["mediaId"].is_null()
                                    && x["mediaId"] == c["mediaId"]
                            })
                        })
                        .ok_or_else(ApiError::missing)?;
                    c["filePath"] = json!(local_source(state, db, orig)?);
                }
                _ => return Err(ApiError::bad("Invalid split-screen source")),
            }
        }
    }
    raw["watermark"] = assets::resolve_watermarks(db, &s["watermark"])?;
    raw["outro"] = assets::resolve_outro(db, &s["outro"])?;
    let mut job = JobData::from_json(raw).map_err(ApiError::bad)?;
    jobs::apply_workspace(db, &mut job, ctx.clip["workspaceId"].as_str())?;
    Ok(job)
}

async fn save(
    State(state): State<AppState>,
    Param(original): Param<String>,
    Json(request): Json<Value>,
) -> ApiResult<Response> {
    let overwrite = match request["mode"].as_str() {
        Some("overwrite") => true,
        Some("new") => false,
        _ => return Err(ApiError::bad("Expected overwrite or new")),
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
    let (ctx, settings, job) = {
        let db = state.db();
        let ctx = load(&db, &original)?;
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
                "start" | "end" => val.is_number(),
                "captions" | "normalizeAudio" | "hookBanner" | "twoSpeakers" | "facecam" => {
                    val.is_boolean()
                }
                "hookText" => {
                    val.is_null() || val.as_str().is_some_and(|s| s.trim().chars().count() <= 80)
                }
                "hookTemplate" => matches!(
                    val.as_str(),
                    Some(
                        "editorial"
                            | "bold_box"
                            | "paper_cut"
                            | "neon_pulse"
                            | "breaking"
                            | "comic_pop"
                            | "gold_luxe"
                            | "tape_slam"
                            | "signal_glitch"
                    )
                ),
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
                "microPromptBadge" => val.is_null() || MicroPromptBadge::from_value(val).is_some(),
                "youtubeCategoryId" => {
                    val.is_null() || val.as_str().is_some_and(|id| id.len() <= 32)
                }
                "clipGoal" => val.is_null() || ClipGoal::from_value(val).is_some(),
                "shareSaveAction" => val.is_null() || ShareSaveAction::from_value(val).is_some(),
                "aspectRatio" => matches!(val.as_str(), Some("9:16" | "1:1" | "16:9")),
                "transcriptSource" => {
                    matches!(val.as_str(), Some("youtube" | "auto" | "live_chat_stt"))
                }
                "captionLanguage" => matches!(val.as_str(), Some("auto" | "en" | "id")),
                "reframe" => matches!(
                    val.as_str(),
                    Some(
                        "center_crop"
                            | "blurred_fill"
                            | "black_bars"
                            | "face_tracking"
                            | "free_crop"
                    )
                ),
                "customHashtags" => val.as_array().is_some_and(|a| {
                    a.len() <= 30
                        && a.iter()
                            .all(|t| t.as_str().is_some_and(|t| t.chars().count() <= 100))
                }),
                "facecamLayout" => {
                    val.is_null()
                        || serde_json::from_value::<dartclip_core::models::FacecamLayout>(
                            val.clone(),
                        )
                        .is_ok_and(|v| v.is_valid())
                }
                "freeCrop" => {
                    val.is_null() || dartclip_core::models::FreeCrop::from_value(val).is_some()
                }
                "captionStyle" | "sourceWatermark" | "outro" | "splitScreen" => {
                    val.is_null() || val.is_object()
                }
                "watermark" => val.is_null() || val.is_object() || val.is_array(),
                _ => false,
            };
            if !valid {
                return Err(ApiError::bad(format!("Invalid editor setting: {key}")));
            }
            s[key] = val.clone();
        }
        let job = prepare(&state, &db, &ctx, &s, &render_id)?;
        (ctx, s, job)
    };

    {
        let mut store = state
            .0
            .editor_renders
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Err(existing) = store.try_start(&original, &render_id) {
            let mut body = json!({
                "statusCode": 409,
                "message": "This clip is already rendering. Wait until it finishes.",
                "error": "Conflict",
            });
            if let Some(existing_id) = existing {
                body["renderId"] = json!(existing_id);
            }
            return Ok((StatusCode::CONFLICT, Json(body)).into_response());
        }
    }

    let bg_state = state.clone();
    let bg_original = original.clone();
    let bg_render_id = render_id.clone();
    tokio::spawn(async move {
        let guard = RenderGuard {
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
        )
        .await
        {
            Ok(clip_id) => guard.settle("done", Some(clip_id), None),
            Err(ApiError(_, message)) => {
                let err = if message.trim().is_empty() {
                    GENERIC_FAILURE.to_owned()
                } else {
                    message
                };
                guard.settle("failed", None, Some(err));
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
    settings: Value,
    job: JobData,
    staging: tempfile::TempDir,
) -> ApiResult<String> {
    let root = &state.0.config.clips_dir;
    let (pipeline, _llm) = state.pipeline().await?;
    let result = pipeline
        .run_job(&job, &state.0.stop, |_| std::future::ready(()))
        .await?;
    let [c] = result.clips.as_slice() else {
        return Err(ApiError::bad("Expected exactly one rendered clip"));
    };
    let file = media::checked_path(staging.path(), &c.file)?;
    if file.metadata()?.len() == 0 {
        return Err(ApiError::bad("Empty rendered clip"));
    }
    let mut db = state.db();
    let tx = db.transaction()?;
    let current = load(&tx, original)?;
    if current.path != ctx.path {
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
        now(),
        original,
    ];
    if overwrite {
        tx.execute(
            "UPDATE clips SET job_id=?2,title=?3,start_sec=?4,end_sec=?5,file_path=?6,caption=?7,hashtags_json=?8,platform_captions_json=?9,transcript=?10,viral_score=?11,hook_text=?12,engagement_json=?13,downloaded_at=NULL,remote_clip_id=NULL,remote_api_base_url=NULL WHERE id=?1",
            &args[..13],
        )?;
    } else {
        tx.execute(
            "INSERT INTO clips(id,job_id,title,start_sec,end_sec,file_path,caption,hashtags_json,platform_captions_json,transcript,viral_score,hook_text,engagement_json,created_at,workspace_id) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,(SELECT workspace_id FROM clips WHERE id=?15))",
            args,
        )?;
    }
    tx.execute(
        "INSERT OR REPLACE INTO editor_clips(clip_id,settings) VALUES(?1,?2)",
        params![clip_id, settings.to_string()],
    )?;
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
    Ok(clip_id)
}
