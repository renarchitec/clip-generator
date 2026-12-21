use super::*;
use axum::{
    extract::{rejection::JsonRejection, Path as Param, Query},
    response::sse::{Event, KeepAlive, Sse},
};
use dartclip_core::models::{AspectRatio, ClipResult, JobMode, MediaSourceKind, TranscriptSource};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::convert::Infallible;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/jobs", get(list).post(create))
        .route("/api/jobs/source-info", get(source_info::handler))
        .route("/api/jobs/bulk-delete", post(bulk_delete))
        .route("/api/jobs/{id}", get(detail).patch(update).delete(remove))
        .route(
            "/api/jobs/{id}/workspace",
            axum::routing::patch(set_workspace),
        )
        .route("/api/jobs/{id}/events", get(events))
        .route("/api/jobs/{id}/cancel", post(cancel))
        .route("/api/jobs/{id}/retry", post(retry))
}

async fn list(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Vec<Value>>> {
    let db = state.db();
    let (workspace_filter, workspace_id) = workspaces::job_filter(&query);
    let mut stmt = db.prepare(&format!(
        "SELECT j.* FROM jobs j WHERE {workspace_filter} ORDER BY created_at DESC, rowid DESC"
    ))?;
    let mut jobs = stmt
        .query_map([workspace_id], db::job)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for job in &mut jobs {
        db::attach_clips(&db, job)?;
        attach_active_renders(&state, job);
    }
    Ok(Json(jobs))
}
async fn detail(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<Json<Value>> {
    Ok(Json(snapshot(&state, &state.db(), &id)?))
}

async fn set_workspace(
    State(state): State<AppState>,
    Param(id): Param<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    let value = raw
        .get("workspaceId")
        .ok_or_else(|| ApiError::bad("workspaceId is required"))?;
    let mut db = state.db();
    let tx = db.transaction()?;
    tx.query_row("SELECT 1 FROM jobs WHERE id=?1", [&id], |_| Ok(()))?;
    let workspace_id = workspaces::resolve_id(&tx, value)?;
    tx.execute(
        "UPDATE jobs SET workspace_id=?2, updated_at=?3 WHERE id=?1",
        params![id, workspace_id, now()],
    )?;
    tx.execute(
        "UPDATE clips SET workspace_id=?2 WHERE job_id=?1",
        params![id, workspace_id],
    )?;
    tx.commit()?;
    publish(&state, &db, &id);
    Ok(Json(snapshot(&state, &db, &id)?))
}

fn validate_params(raw: &Value) -> ApiResult<()> {
    for (key, min, max) in [
        ("clipCount", 1, 10),
        ("targetDurationSec", 15, 180),
        ("maxSourceSec", 60, 36000),
    ] {
        if !raw[key].is_null()
            && !raw[key].as_f64().is_some_and(|n| {
                n.is_finite() && n.fract() == 0.0 && n >= min as f64 && n <= max as f64
            })
        {
            return Err(ApiError::bad(format!(
                "{key} must be an integer between {min} and {max}"
            )));
        }
    }
    if !raw["description"].is_null()
        && !raw["description"]
            .as_str()
            .is_some_and(|s| s.trim().chars().count() <= 500)
    {
        return Err(ApiError::bad("description must be at most 500 characters"));
    }
    Ok(())
}
pub(crate) fn validate_preview(raw: &Value) -> ApiResult<TranscriptSource> {
    validate_params(raw)?;
    workspaces::validate_selection(raw)?;
    transcript_source(&raw["transcriptSource"])
}

fn transcript_source(value: &Value) -> ApiResult<TranscriptSource> {
    match value.as_str() {
        Some("youtube") => Ok(TranscriptSource::Youtube),
        Some("auto") => Ok(TranscriptSource::Auto),
        Some("live_chat_stt") => Ok(TranscriptSource::LiveChatStt),
        None if value.is_null() => Ok(TranscriptSource::default()),
        _ => Err(ApiError::bad(
            "transcriptSource must be youtube, auto, or live_chat_stt",
        )),
    }
}

fn not_found(message: String) -> ApiError {
    ApiError(StatusCode::NOT_FOUND, message)
}
fn text_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v[key].as_str().map(str::trim).filter(|s| !s.is_empty())
}
fn required_id(v: &Value, key: &str) -> ApiResult<String> {
    text_of(v, key)
        .map(str::to_owned)
        .ok_or_else(|| ApiError::bad("Source ID is required"))
}
fn is_image_mime(mime: &str) -> bool {
    mime.to_ascii_lowercase().starts_with("image/")
}

struct MediaRow {
    id: String,
    name: String,
    file_path: String,
    mime_type: String,
    duration_sec: f64,
}
fn find_media(db: &Connection, id: &str) -> ApiResult<MediaRow> {
    db.query_row(
        "SELECT id,name,file_path,mime_type,duration_sec FROM media_assets WHERE id=?1",
        [id],
        |r| {
            Ok(MediaRow {
                id: r.get(0)?,
                name: r.get(1)?,
                file_path: r.get(2)?,
                mime_type: r.get(3)?,
                duration_sec: r.get(4)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| not_found(format!("Media {id} not found")))
}

struct ClipRow {
    id: String,
    title: String,
    file_path: String,
    duration_sec: f64,
    description: Option<String>,
}
fn find_clip(db: &Connection, id: &str) -> ApiResult<ClipRow> {
    db.query_row(
        "SELECT id,title,file_path,start_sec,end_sec,transcript,caption FROM clips WHERE id=?1",
        [id],
        |r| {
            let (start, end): (f64, f64) = (r.get(3)?, r.get(4)?);
            let transcript: Option<String> = r.get(5)?;
            let caption: Option<String> = r.get(6)?;
            Ok(ClipRow {
                id: r.get(0)?,
                title: r.get(1)?,
                file_path: r.get(2)?,
                duration_sec: (end - start).max(0.1),
                description: transcript
                    .filter(|s| !s.trim().is_empty())
                    .or(caption.filter(|s| !s.trim().is_empty())),
            })
        },
    )
    .optional()?
    .ok_or_else(|| not_found(format!("Clip {id} not found")))
}

/// Returns `(job url, primarySource or null)`. Local sources get a `media://` / `clip://`
/// placeholder URL; the real path lives only in `primarySource.filePath`.
pub(crate) fn resolve_primary(
    db: &Connection,
    url: &Value,
    source: &Value,
) -> ApiResult<(String, Value)> {
    if source.is_null() {
        return Ok((source_url(&json!(text_of_value(url)))?, Value::Null));
    }
    if !source.is_object() {
        return Err(ApiError::bad("Invalid video source"));
    }
    let label = text_of(source, "label");
    match source["kind"].as_str() {
        Some("url") => {
            let candidate = text_of_value(url)
                .or_else(|| text_of(source, "url").map(str::to_owned))
                .unwrap_or_default();
            Ok((source_url(&json!(candidate))?, Value::Null))
        }
        Some("upload") => {
            let asset = find_media(db, &required_id(source, "mediaId")?)?;
            if is_image_mime(&asset.mime_type) {
                return Err(ApiError::bad("The primary source must be a video"));
            }
            Ok((
                format!("media://{}", asset.id),
                json!({"kind":"upload","mediaId":asset.id,"filePath":asset.file_path,
                    "label":label.unwrap_or(&asset.name),"durationSec":asset.duration_sec}),
            ))
        }
        Some("clip") => {
            let clip = find_clip(db, &required_id(source, "clipId")?)?;
            Ok((
                format!("clip://{}", clip.id),
                json!({"kind":"clip","clipId":clip.id,"filePath":clip.file_path,
                    "label":label.unwrap_or(&clip.title),"durationSec":clip.duration_sec}),
            ))
        }
        _ => Err(ApiError::bad("Invalid video source type")),
    }
}
fn text_of_value(v: &Value) -> Option<String> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn one_of(v: &Value, allowed: &[&str]) -> bool {
    v.as_str().is_some_and(|s| allowed.contains(&s))
}
fn int_in(v: &Value, min: i64, max: i64) -> bool {
    v.as_f64()
        .is_some_and(|n| n.fract() == 0. && n >= min as f64 && n <= max as f64)
}
fn pct(v: &Value) -> i64 {
    v.as_f64().unwrap_or_default() as i64
}

fn optional_sec(v: &Value, key: &str) -> ApiResult<Option<f64>> {
    if v[key].is_null() {
        return Ok(None);
    }
    v[key]
        .as_f64()
        .filter(|n| n.is_finite() && *n >= 0.)
        .map(Some)
        .ok_or_else(|| ApiError::bad("Invalid split screen clip range"))
}

/// Builds a split clip from library IDs. A client `filePath` is ignored: stored jobs echo
/// theirs back on re-run, and paths only come from the database or the stored split config.
fn resolve_secondary(
    db: &Connection,
    src: &Value,
    id: &str,
    original_split: Option<&Value>,
) -> ApiResult<Value> {
    let (start, end) = (optional_sec(src, "startSec")?, optional_sec(src, "endSec")?);
    if start.zip(end).is_some_and(|(s, e)| e <= s) {
        return Err(ApiError::bad("Invalid split screen clip range"));
    }
    let label = text_of(src, "label");
    let description = text_of(src, "description");
    let mut out = json!({"id":id});
    let timing = |out: &mut Value| {
        if let Some(s) = start {
            out["startSec"] = json!(s);
        }
        if let Some(e) = end {
            out["endSec"] = json!(e);
        }
        if let Some(p) = text_of(src, "momentPrompt") {
            out["momentPrompt"] = json!(p);
        }
    };
    match src["kind"].as_str() {
        Some("url") => {
            let url = source_url(&src["url"])?;
            out["kind"] = json!("url");
            out["url"] = json!(url);
            out["label"] = json!(label.unwrap_or(&url));
            out["description"] = json!(description);
            if src["mediaType"] == "image" {
                out["mediaType"] = json!("image");
            } else {
                timing(&mut out);
            }
        }
        Some("upload") => {
            let media_id = required_id(src, "mediaId")?;
            if let Some(original) = original_split
                .and_then(|split| split["clips"].as_array())
                .and_then(|clips| {
                    clips.iter().find(|clip| {
                        clip["kind"] == "upload"
                            && clip["mediaId"] == media_id
                            && clip["filePath"].is_string()
                    })
                })
            {
                out["kind"] = json!("upload");
                for key in ["mediaId", "filePath", "mediaType", "durationSec"] {
                    if let Some(value) = original.get(key) {
                        out[key] = value.clone();
                    }
                }
                out["label"] = json!(label
                    .or_else(|| original["label"].as_str())
                    .unwrap_or(&media_id));
                out["description"] = json!(description);
                if out["mediaType"] != "image" {
                    timing(&mut out);
                }
                return Ok(out);
            }
            let asset = find_media(db, &media_id)?;
            out["kind"] = json!("upload");
            out["mediaId"] = json!(asset.id);
            out["filePath"] = json!(asset.file_path);
            out["label"] = json!(label.unwrap_or(&asset.name));
            out["description"] = json!(description);
            if is_image_mime(&asset.mime_type) {
                out["mediaType"] = json!("image");
                out["durationSec"] = json!(0);
            } else {
                out["durationSec"] = json!(asset.duration_sec);
                timing(&mut out);
            }
        }
        Some("clip") => {
            let clip = find_clip(db, &required_id(src, "clipId")?)?;
            out["kind"] = json!("clip");
            out["clipId"] = json!(clip.id);
            out["filePath"] = json!(clip.file_path);
            out["durationSec"] = json!(clip.duration_sec);
            out["label"] = json!(label.unwrap_or(&clip.title));
            out["description"] = json!(description.map(str::to_owned).or(clip.description));
            timing(&mut out);
        }
        _ => return Err(ApiError::bad("Invalid split screen clip type")),
    }
    Ok(out)
}

pub(crate) struct SplitOpts<'a> {
    pub aspect_ratio: &'a str,
    pub two_speakers: bool,
    pub facecam: bool,
    pub allow_partial_three_panel: bool,
    pub original_split: Option<&'a Value>,
}

/// Validates and resolves a client split-screen config into a server-built one (or `null`).
pub(crate) fn resolve_split(db: &Connection, config: &Value, opts: &SplitOpts) -> ApiResult<Value> {
    if config["enabled"].as_bool() != Some(true) {
        return Ok(Value::Null);
    }
    if opts.aspect_ratio != "9:16" || opts.two_speakers || opts.facecam {
        return Err(ApiError::bad(
            "Split screen is only available for 9:16 without two speakers or facecam",
        ));
    }
    let fits = ["cover", "contain_blur"];
    let optional_fit = |key: &str| config[key].is_null() || one_of(&config[key], &fits);
    let volume = config["secondaryVolume"].as_f64().filter(|n| n.is_finite());
    if !one_of(&config["ratio"], &["50:50", "40:60", "60:40"])
        || !one_of(&config["primaryFit"], &fits)
        || !one_of(&config["secondaryFit"], &fits)
        || !optional_fit("topFit")
        || !optional_fit("bottomFit")
        || !one_of(&config["matchMode"], &["auto", "sequential"])
        || !config["swap"].is_boolean()
        || volume.is_none()
    {
        return Err(ApiError::bad("Invalid split screen settings"));
    }
    let three = config["layout"].as_str() == Some("three_panel");
    let mut out = json!({
        "enabled":true,"ratio":config["ratio"],"swap":config["swap"],
        "primaryFit":config["primaryFit"],"secondaryFit":config["secondaryFit"],
        "matchMode":config["matchMode"],"secondaryVolume":volume.unwrap().clamp(0.,1.),
    });
    if !three && !config["syncOffsetSec"].is_null() {
        let offset = config["syncOffsetSec"]
            .as_f64()
            .filter(|v| v.is_finite() && (-300. ..=300.).contains(v))
            .ok_or_else(|| ApiError::bad("Invalid split screen sync offset"))?;
        let rounded = (offset * 1000. + 0.5).floor() / 1000.;
        if rounded != 0. {
            out["syncOffsetSec"] = json!(rounded);
        }
    }
    if !three && !config["loopSecondary"].is_null() {
        let loop_secondary = config["loopSecondary"]
            .as_bool()
            .ok_or_else(|| ApiError::bad("Invalid split screen settings"))?;
        if loop_secondary {
            out["loopSecondary"] = json!(true);
        }
    }
    if let Some(layout) = config["layout"].as_str() {
        out["layout"] = json!(layout);
    }
    let (top, bottom) = (&config["topPct"], &config["bottomPct"]);
    if three {
        if (!top.is_null() && !int_in(top, 10, 60))
            || (!bottom.is_null() && !int_in(bottom, 10, 60))
        {
            return Err(ApiError::bad(
                "Top and bottom panel size must be between 10% and 60%",
            ));
        }
        let effective = |v: &Value| if v.is_null() { 25 } else { pct(v) };
        if effective(top) + effective(bottom) > 80 {
            return Err(ApiError::bad("The main video panel must be at least 20%"));
        }
        for (key, value) in [
            ("topPct", top),
            ("bottomPct", bottom),
            ("topFit", &config["topFit"]),
            ("bottomFit", &config["bottomFit"]),
        ] {
            if !value.is_null() {
                out[key] = value.clone();
            }
        }
        for key in ["topPct", "bottomPct"] {
            if !out[key].is_null() {
                out[key] = json!(pct(&out[key]));
            }
        }
    } else if !top.is_null() {
        if !int_in(top, 20, 80) {
            return Err(ApiError::bad(
                "Split screen layout size must be between 20% and 80%",
            ));
        }
        out["topPct"] = json!(pct(top));
    }
    let clips = config["clips"].as_array();
    let (min, max) = (
        if three && opts.allow_partial_three_panel {
            0
        } else {
            1
        },
        if three { 2 } else { 10 },
    );
    let Some(clips) = clips.filter(|c| (min..=max).contains(&c.len())) else {
        return Err(ApiError::bad(if three {
            "Three-panel layout needs two uploaded images".to_owned()
        } else {
            "Split screen needs 1-10 clips".to_owned()
        }));
    };
    let ids: Vec<String> = clips
        .iter()
        .enumerate()
        .map(|(i, c)| text_of(c, "id").map_or_else(|| format!("b{}", i + 1), str::to_owned))
        .collect();
    if ids.iter().enumerate().any(|(i, id)| ids[..i].contains(id)) {
        return Err(ApiError::bad("Split screen clip IDs must be unique"));
    }
    let resolved = clips
        .iter()
        .zip(&ids)
        .map(|(clip, id)| resolve_secondary(db, clip, id, opts.original_split))
        .collect::<ApiResult<Vec<_>>>()?;
    if three {
        let image_upload = |c: &Value| c["kind"] == "upload" && c["mediaType"] == "image";
        if !resolved.iter().all(image_upload)
            || (!opts.allow_partial_three_panel && resolved.len() != 2)
        {
            return Err(ApiError::bad(
                "Three-panel layout needs two uploaded images",
            ));
        }
        if opts.allow_partial_three_panel
            && resolved.len() == 1
            && !one_of(&resolved[0]["id"], &["panel-top", "panel-bottom"])
        {
            return Err(ApiError::bad(
                "Three-panel image IDs must be panel-top or panel-bottom",
            ));
        }
    }
    out["clips"] = json!(resolved);
    Ok(out)
}

/// Core also reads snake_case spellings of these keys; accepting them would skip the DB resolution
/// above and let a client-chosen path reach the renderer.
fn reject_aliases(v: &Value, keys: &[&str]) -> ApiResult<()> {
    match keys.iter().find(|k| v.get(**k).is_some()) {
        Some(key) => Err(ApiError::bad(format!("Unsupported field {key}"))),
        None => Ok(()),
    }
}

/// Rebuilds per-range three-panel images from `media_assets`; strips them for other layouts.
pub(crate) fn resolve_three_panel_ranges(
    db: &Connection,
    ranges: &Value,
    split: &Value,
) -> ApiResult<Value> {
    let Some(list) = ranges.as_array() else {
        return Ok(ranges.clone());
    };
    let three = split["enabled"] == true && split["layout"] == "three_panel";
    let clips = split["clips"].as_array().cloned().unwrap_or_default();
    let has_default = |side: &str| {
        let id = format!("panel-{side}");
        clips.len() == 2 || clips.iter().any(|c| c["id"] == id.as_str())
    };
    let resolve_image = |src: &Value| -> ApiResult<Value> {
        if src["kind"] != "upload" {
            return Err(ApiError::bad("Three-panel images must be uploaded images"));
        }
        let asset = find_media(db, &required_id(src, "mediaId")?)?;
        if !is_image_mime(&asset.mime_type) {
            return Err(ApiError::bad("Three-panel images must be uploaded images"));
        }
        Ok(
            json!({"kind":"upload","mediaType":"image","mediaId":asset.id,"filePath":asset.file_path,
            "label":text_of(src, "label").unwrap_or(&asset.name)}),
        )
    };
    let mut out = Vec::with_capacity(list.len());
    for range in list {
        reject_aliases(range, &["panel_images", "split_parts"])?;
        let mut range = range.clone();
        let has_split_parts = range
            .get("splitParts")
            .and_then(Value::as_array)
            .is_some_and(|parts| !parts.is_empty());
        if three && has_split_parts {
            let parts = range["splitParts"].as_array().cloned().unwrap_or_default();
            let mut resolved_parts = Vec::with_capacity(parts.len());
            for mut part in parts {
                if part["kind"] != "banners" {
                    return Err(ApiError::bad(
                        "Three-panel layout permits only banners splitParts",
                    ));
                }
                let images = part
                    .as_object_mut()
                    .and_then(|o| o.remove("panelImages"))
                    .unwrap_or(Value::Null);
                let side = |key: &str| {
                    (!images[key].is_null())
                        .then(|| resolve_image(&images[key]))
                        .transpose()
                };
                let (top, bottom) = (side("top")?, side("bottom")?);
                if !(top.is_some() || has_default("top"))
                    || !(bottom.is_some() || has_default("bottom"))
                {
                    return Err(ApiError::bad(
                        "Every moment in the three-panel layout needs a top and bottom image",
                    ));
                }
                if top.is_some() || bottom.is_some() {
                    let mut panel = json!({});
                    if let Some(t) = top {
                        panel["top"] = t;
                    }
                    if let Some(b) = bottom {
                        panel["bottom"] = b;
                    }
                    part["panelImages"] = panel;
                }
                resolved_parts.push(part);
            }
            if let Some(obj) = range.as_object_mut() {
                obj.remove("panelImages");
            }
            range["splitParts"] = json!(resolved_parts);
            out.push(range);
            continue;
        }
        let images = range
            .as_object_mut()
            .and_then(|o| o.remove("panelImages"))
            .unwrap_or(Value::Null);
        if three {
            let side = |key: &str| {
                (!images[key].is_null())
                    .then(|| resolve_image(&images[key]))
                    .transpose()
            };
            let (top, bottom) = (side("top")?, side("bottom")?);
            if !(top.is_some() || has_default("top"))
                || !(bottom.is_some() || has_default("bottom"))
            {
                return Err(ApiError::bad(
                    "Every moment in the three-panel layout needs a top and bottom image",
                ));
            }
            if top.is_some() || bottom.is_some() {
                let mut panel = json!({});
                if let Some(t) = top {
                    panel["top"] = t;
                }
                if let Some(b) = bottom {
                    panel["bottom"] = b;
                }
                range["panelImages"] = panel;
            }
        }
        out.push(range);
    }
    Ok(json!(out))
}

/// Resolves `url`, `primarySource` and `splitScreen` in place (shared by jobs, previews, frames).
/// Returns the primary source kind (`url`, `upload` or `clip`).
pub(crate) fn resolve_sources(
    db: &Connection,
    raw: &mut Value,
    allow_partial_three_panel: bool,
) -> ApiResult<&'static str> {
    reject_aliases(raw, &["primary_source", "split_screen"])?;
    let (url, primary) = resolve_primary(db, &raw["url"], &raw["primarySource"])?;
    let kind = match primary["kind"].as_str() {
        Some("upload") => "upload",
        Some("clip") => "clip",
        _ => "url",
    };
    let split = resolve_split(
        db,
        &raw["splitScreen"],
        &SplitOpts {
            aspect_ratio: raw["aspectRatio"].as_str().unwrap_or("9:16"),
            two_speakers: raw["twoSpeakers"].as_bool().unwrap_or(false),
            facecam: raw["facecam"].as_bool().unwrap_or(false),
            allow_partial_three_panel,
            original_split: None,
        },
    )?;
    raw["url"] = json!(url);
    raw["primarySource"] = primary;
    raw["splitScreen"] = split;
    Ok(kind)
}

/// Job-level resolution: sources, three-panel range images and the source watermark.
async fn resolve_job_sources(state: &AppState, raw: &mut Value) -> ApiResult<Option<f64>> {
    if !raw.is_object() {
        return Err(ApiError::bad("Request body must be a JSON object"));
    }
    let url_duration = raw["primarySource"]["durationSec"].as_f64();
    let (kind, primary_duration) = {
        let db = state.db();
        let kind = resolve_sources(&db, raw, raw["mode"] == "manual")?;
        raw["ranges"] = resolve_three_panel_ranges(&db, &raw["ranges"], &raw["splitScreen"])?;
        let primary_duration = if kind == "url" {
            url_duration
        } else {
            raw["primarySource"]["durationSec"].as_f64()
        };
        (kind, primary_duration)
    };
    let url = raw["url"].as_str().unwrap_or_default().to_owned();
    raw["sourceWatermark"] =
        source_info::resolve_source_watermark(&raw["sourceWatermark"], &url, kind).await;
    Ok(primary_duration)
}

fn validate_manual_cuts(raw: &mut Value, primary_duration: Option<f64>) -> ApiResult<()> {
    use dartclip_core::models::{
        MediaCutSegment, SplitPart, SplitScreenConfig, SplitScreenSegment,
    };

    let split = raw["splitScreen"].clone();
    let split_cfg: Option<SplitScreenConfig> = if split["enabled"] == true {
        serde_json::from_value(split.clone()).ok()
    } else {
        None
    };
    let ranges = raw["ranges"]
        .as_array_mut()
        .ok_or_else(|| ApiError::bad("Missing manual ranges"))?;
    for (i, range) in ranges.iter_mut().enumerate() {
        if !range.is_object() {
            return Err(ApiError::bad(format!("Invalid ranges[{i}]")));
        }
        let primary = range
            .get("primarySegments")
            .unwrap_or(&range["primary_segments"])
            .clone();
        let mut parsed_primary: Option<Vec<MediaCutSegment>> = None;
        if !primary.is_null() {
            let invalid = || ApiError::bad(format!("Invalid ranges[{i}].primarySegments"));
            let cuts: Vec<MediaCutSegment> =
                serde_json::from_value(primary).map_err(|_| invalid())?;
            if !MediaCutSegment::valid_for(&cuts, primary_duration) {
                return Err(invalid());
            }
            parsed_primary = Some(cuts);
        }
        let timeline = range
            .get("splitTimeline")
            .unwrap_or(&range["split_timeline"])
            .clone();
        let has_timeline = !timeline.is_null();
        let has_panel_images = range.get("panelImages").is_some_and(|v| !v.is_null());
        if has_timeline {
            let invalid = || ApiError::bad(format!("Invalid ranges[{i}].splitTimeline"));
            let cuts: Vec<SplitScreenSegment> =
                serde_json::from_value(timeline.clone()).map_err(|_| invalid())?;
            let has_bounds = timeline
                .as_array()
                .unwrap()
                .iter()
                .all(|cut| cut["atStart"].is_number() && cut["atEnd"].is_number());
            let valid_sources = split["enabled"] == true
                && split["layout"] != "three_panel"
                && split["clips"].as_array().is_some_and(|clips| {
                    cuts.iter()
                        .all(|cut| clips.iter().any(|clip| clip["id"] == cut.clip_id))
                });
            if !has_bounds || !valid_sources || !SplitScreenSegment::valid_manual_timeline(&cuts) {
                return Err(invalid());
            }
        }
        if let Some(raw_parts) = range
            .get("splitParts")
            .or_else(|| range.get("split_parts"))
            .cloned()
        {
            if raw_parts.is_null() {
                return Err(ApiError::bad(format!(
                    "Invalid ranges[{i}].splitParts: null is not allowed on job create"
                )));
            }
            if has_timeline || has_panel_images {
                return Err(ApiError::bad(format!("Invalid ranges[{i}].splitParts: mutually exclusive with splitTimeline and panelImages")));
            }
            let parts: Vec<SplitPart> = serde_json::from_value(raw_parts)
                .map_err(|_| ApiError::bad(format!("Invalid ranges[{i}].splitParts")))?;
            let start = range["start"].as_f64().unwrap_or(0.);
            let end = range["end"].as_f64().unwrap_or(0.);
            let effective = MediaCutSegment::effective_cuts(start, end, parsed_primary.as_deref());
            let normalized =
                SplitPart::validate_and_normalize(&parts, &effective, split_cfg.as_ref(), false)
                    .map_err(|e| ApiError::bad(format!("Invalid ranges[{i}].splitParts: {e}")))?;
            range["splitParts"] = json!(normalized);
        }
    }
    Ok(())
}

fn build_job(
    mut raw: Value,
    job_id: &str,
    watermark: &Value,
    outro: &Value,
    primary_duration: Option<f64>,
) -> ApiResult<JobData> {
    validate_params(&raw)?;
    let source = transcript_source(&raw["transcriptSource"])?;
    if raw["mode"] == "manual" {
        validate_manual_cuts(&mut raw, primary_duration)?;
    }
    raw["jobId"] = json!(job_id);
    raw["params"] =
        json!({"clipCount":raw["clipCount"],"targetDurationSec":raw["targetDurationSec"]});
    if !raw["aspectRatio"].is_null()
        && !matches!(raw["aspectRatio"].as_str(), Some("9:16" | "1:1" | "16:9"))
    {
        return Err(ApiError::bad("Invalid aspect ratio"));
    }
    raw["watermark"] = watermark.clone();
    raw["watermarks"] = Value::Null;
    raw["outro"] = outro.clone();
    // Internal editor jobs are built server-side (`JobData::from_json` in editor.rs/editor_nle.rs).
    // Core reads both spellings and takes render output paths from them, so public ingress refuses both.
    reject_aliases(
        &raw,
        &[
            "editorTimelineVersion",
            "editor_timeline_version",
            "editorCaptionSource",
            "editor_caption_source",
            "editorCaptionPrep",
            "editor_caption_prep",
            "editorCompositionPrep",
            "editor_composition_prep",
            "editorCompositionAnalysis",
            "editor_composition_analysis",
        ],
    )?;
    let mut job = JobData::from_json(raw).map_err(ApiError::bad)?;
    job.transcript_source = source;
    // The run prefix is assigned server-side only (see `update`).
    job.clip_file_prefix = None;
    if job.live_stream_id.is_some()
        && (job.mode != JobMode::Manual
            || job
                .primary_source
                .as_ref()
                .is_some_and(|source| source.kind != MediaSourceKind::Url)
            || !dartclip_core::live::supports_url(&job.url))
    {
        return Err(ApiError::bad(
            "A YouTube DVR window requires a manual job with a YouTube URL.",
        ));
    }
    if job.mode == JobMode::Manual {
        if job.ranges.is_empty()
            || job.ranges.len() > 10
            || job.ranges.iter().any(|r| r.start < 0. || r.end <= r.start)
        {
            return Err(ApiError::bad("Manual jobs require valid time ranges"));
        }
        job.max_source_sec = None;
        job.description = None;
    } else {
        job.ranges.clear();
    }
    if job.aspect_ratio != AspectRatio::Portrait {
        job.two_speakers = false;
        job.facecam = false;
    }
    if job.two_speakers {
        job.facecam = false;
    }
    if !job.captions {
        job.caption_style = None;
    }
    Ok(job)
}

async fn create(
    State(state): State<AppState>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Json(mut raw) = body.map_err(ApiError::bad)?;
    let primary_duration = resolve_job_sources(&state, &mut raw).await?;
    let db = state.db();
    let workspace = raw
        .as_object_mut()
        .and_then(|fields| fields.remove("workspaceId"));
    let workspace_id = if workspace.as_ref().and_then(Value::as_str) == Some("") {
        None
    } else {
        workspaces::resolve_id(&db, workspace.as_ref().unwrap_or(&Value::Null))?
    };
    // Only library IDs are accepted; never use a client-supplied path for rendering.
    let watermark = assets::resolve_watermarks(&db, &raw["watermark"])?;
    let outro = assets::resolve_outro(&db, &raw["outro"])?;
    workspaces::apply_engagement_defaults(&db, &mut raw, workspace_id)?;
    workspaces::validate_selection(&raw)?;
    let job = build_job(raw, &id(), &watermark, &outro, primary_duration)?;
    let value = enqueue(&state, &db, job, &watermark, &outro, workspace_id)?;
    if let Some(brief) = value["description"].as_str() {
        let _ = db::record_brief(&db, brief);
    }
    Ok((StatusCode::CREATED, Json(value)))
}

/// Serialized pieces of a job that map to database columns.
struct Columns {
    value: Value,
    ranges: Option<String>,
    style: Option<String>,
    primary: Option<String>,
    split: Option<String>,
    source_watermark: Option<String>,
    engagement: Option<String>,
}
impl Columns {
    fn of(job: &JobData) -> ApiResult<Self> {
        let v = serde_json::to_value(job).map_err(anyhow::Error::from)?;
        let opt = |key: &str| (!v[key].is_null()).then(|| v[key].to_string());
        Ok(Self {
            ranges: (!job.ranges.is_empty()).then(|| v["ranges"].to_string()),
            style: job
                .caption_style
                .as_ref()
                .map(|_| v["captionStyle"].to_string()),
            primary: opt("primarySource"),
            split: opt("splitScreen"),
            source_watermark: opt("sourceWatermark"),
            engagement: db::engagement_json(&v, db::JOB_ENGAGEMENT_FIELDS),
            value: v,
        })
    }
}

/// Run sequence encoded in the clip file prefix (`r<N>-`); the first run has no prefix.
fn run_seq_of(job: &JobData) -> i64 {
    job.clip_file_prefix
        .as_deref()
        .and_then(|p| p.strip_prefix('r')?.strip_suffix('-')?.parse::<i64>().ok())
        .filter(|n| *n > 1)
        .unwrap_or(1)
}
fn run_key(id: &str, seq: i64) -> String {
    format!("{id}#{seq}")
}

pub(crate) fn apply_workspace(
    db: &Connection,
    job: &mut JobData,
    workspace_id: Option<&str>,
) -> ApiResult<()> {
    workspaces::apply_caption_context(db, &mut job.caption_options, workspace_id)
}

fn enqueue(
    state: &AppState,
    db: &Connection,
    mut job: JobData,
    watermark: &Value,
    outro: &Value,
    workspace_id: Option<&str>,
) -> ApiResult<Value> {
    if state.0.stop.is_cancelled() {
        return Err(ApiError::unavailable("Local API is shutting down"));
    }
    apply_workspace(db, &mut job, workspace_id)?;
    let c = Columns::of(&job)?;
    let v = &c.value;
    let at = now();
    db.execute("INSERT INTO jobs (id,url,mode,reframe,captions,two_speakers,facecam,aspect_ratio,caption_language,custom_hashtags_json,max_source_sec,description,clip_count,target_duration_sec,ranges_json,caption_style_json,watermark_json,outro_json,hook_banner,normalize_audio,created_at,updated_at,transcript_source,primary_source_json,split_screen_json,source_watermark_json,hook_template,hook_motion_entrance,hook_motion_exit,live_stream_id,run_seq,free_crop_json,workspace_id,engagement_json) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?21,?22,?23,?24,?25,?26,?27,?28,?29,1,?30,?31,?32)", params![job.job_id, job.url, v["mode"].as_str(), v["reframe"].as_str(), job.captions, job.two_speakers, job.facecam, v["aspectRatio"].as_str(), job.caption_language, v["customHashtags"].to_string(), job.max_source_sec, job.description, job.params.clip_count, job.params.target_duration_sec, c.ranges, c.style, watermark.to_string(), outro.to_string(), job.hook_banner, job.normalize_audio, at, v["transcriptSource"].as_str(), c.primary, c.split, c.source_watermark, v["hookTemplate"].as_str(), job.hook_motion.entrance.as_str(), job.hook_motion.exit.as_str(), job.live_stream_id, job.free_crop.as_ref().and_then(|crop| serde_json::to_string(crop).ok()), workspace_id, c.engagement])?;
    db.execute(
        "INSERT INTO editor_jobs(job_id, snapshot) VALUES (?1, ?2)",
        params![job.job_id, v.to_string()],
    )?;
    let initial = snapshot(state, db, &job.job_id)?;
    state
        .0
        .job_cancel_tokens
        .write()
        .unwrap()
        .insert(run_key(&job.job_id, 1), state.0.stop.child_token());
    if state.0.queue.send(job).is_err() {
        let id = initial["id"].as_str().unwrap();
        state
            .0
            .job_cancel_tokens
            .write()
            .unwrap()
            .remove(&run_key(id, 1));
        db.execute("UPDATE jobs SET status='failed', error='Local worker unavailable', finished_at=?2, updated_at=?2 WHERE id=?1", params![id, now()])?;
        return Err(ApiError::unavailable("Local worker unavailable"));
    }
    Ok(initial)
}

/// PATCH: re-run an existing job in place (same id, next run). An active run is cancelled and
/// superseded; `existingClips` is `replace` (default, delete old clips) or `keep`.
async fn update(
    State(state): State<AppState>,
    Param(id): Param<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(mut raw) = body.map_err(ApiError::bad)?;
    let replace = match raw["existingClips"].as_str() {
        None if raw["existingClips"].is_null() => true,
        Some("replace") => true,
        Some("keep") => false,
        _ => return Err(ApiError::bad("existingClips must be replace or keep")),
    };
    let (old_seq, engagement): (i64, Value) = state.db().query_row(
        "SELECT run_seq,engagement_json FROM jobs WHERE id=?1",
        [&id],
        |row| {
            Ok((
                row.get(0)?,
                db::json_field(row, "engagement_json", Value::Null)?,
            ))
        },
    )?;
    if let Some(fields) = raw.as_object_mut() {
        for (key, value) in engagement.as_object().into_iter().flatten() {
            fields.entry(key.clone()).or_insert_with(|| value.clone());
        }
    }
    let primary_duration = resolve_job_sources(&state, &mut raw).await?;
    let db = state.db();
    let workspace = raw
        .as_object_mut()
        .and_then(|fields| fields.remove("workspaceId"));
    let workspace_id = workspace
        .as_ref()
        .map(|value| workspaces::resolve_id(&db, value))
        .transpose()?;
    let watermark = assets::resolve_watermarks(&db, &raw["watermark"])?;
    let outro = assets::resolve_outro(&db, &raw["outro"])?;
    workspaces::validate_selection(&raw)?;
    let mut job = build_job(raw, &id, &watermark, &outro, primary_duration)?;
    let old_seq = old_seq.max(1);
    let next = old_seq + 1;
    job.clip_file_prefix = Some(format!("r{next}-"));
    let value = replace_run(
        &state,
        &db,
        job,
        &watermark,
        &outro,
        old_seq,
        replace,
        workspace_id,
    )?;
    if let Some(brief) = value["description"].as_str() {
        let _ = db::record_brief(&db, brief);
    }
    Ok(Json(value))
}

fn replace_run(
    state: &AppState,
    db: &Connection,
    mut job: JobData,
    watermark: &Value,
    outro: &Value,
    old_seq: i64,
    replace_clips: bool,
    workspace_id: Option<Option<&str>>,
) -> ApiResult<Value> {
    if state.0.stop.is_cancelled() {
        return Err(ApiError::unavailable("Local API is shutting down"));
    }
    let id = job.job_id.clone();
    let context_id = match workspace_id {
        Some(id) => id.map(str::to_owned),
        None => db.query_row("SELECT workspace_id FROM jobs WHERE id=?1", [&id], |row| {
            row.get(0)
        })?,
    };
    apply_workspace(db, &mut job, context_id.as_deref())?;
    let next = run_seq_of(&job);
    let c = Columns::of(&job)?;
    let v = &c.value;
    let old_clips = if replace_clips {
        db.prepare("SELECT id,file_path FROM clips WHERE job_id=?1")?
            .query_map([&id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?
    } else {
        vec![]
    };
    let tx = db.unchecked_transaction()?;
    tx.execute("UPDATE jobs SET url=?2,mode=?3,reframe=?4,captions=?5,two_speakers=?6,facecam=?7,aspect_ratio=?8,caption_language=?9,custom_hashtags_json=?10,max_source_sec=?11,description=?12,clip_count=?13,target_duration_sec=?14,ranges_json=?15,caption_style_json=?16,watermark_json=?17,outro_json=?18,hook_banner=?19,normalize_audio=?20,updated_at=?21,transcript_source=?22,primary_source_json=?23,split_screen_json=?24,source_watermark_json=?25,hook_template=?26,hook_motion_entrance=?27,hook_motion_exit=?28,run_seq=?29,live_stream_id=?30,free_crop_json=?31,workspace_id=CASE WHEN ?32 THEN ?33 ELSE workspace_id END,engagement_json=?34,status='queued',stage=NULL,progress=0,message=NULL,error=NULL,started_at=NULL,finished_at=NULL WHERE id=?1", params![id, job.url, v["mode"].as_str(), v["reframe"].as_str(), job.captions, job.two_speakers, job.facecam, v["aspectRatio"].as_str(), job.caption_language, v["customHashtags"].to_string(), job.max_source_sec, job.description, job.params.clip_count, job.params.target_duration_sec, c.ranges, c.style, watermark.to_string(), outro.to_string(), job.hook_banner, job.normalize_audio, now(), v["transcriptSource"].as_str(), c.primary, c.split, c.source_watermark, v["hookTemplate"].as_str(), job.hook_motion.entrance.as_str(), job.hook_motion.exit.as_str(), next, job.live_stream_id, job.free_crop.as_ref().and_then(|crop| serde_json::to_string(crop).ok()), workspace_id.is_some(), workspace_id.flatten(), c.engagement])?;
    tx.execute(
        "INSERT INTO editor_jobs(job_id, snapshot) VALUES (?1, ?2) ON CONFLICT(job_id) DO UPDATE SET snapshot=excluded.snapshot",
        params![id, v.to_string()],
    )?;
    if replace_clips {
        tx.execute("DELETE FROM clips WHERE job_id=?1", [&id])?;
    }
    tx.commit()?;
    // Stop the superseded run; its updates are ignored from now on because run_seq changed.
    if let Some(token) = state
        .0
        .job_cancel_tokens
        .write()
        .unwrap()
        .remove(&run_key(&id, old_seq))
    {
        token.cancel();
    }
    let root = &state.0.config.clips_dir;
    for (_, path) in &old_clips {
        let _ = media::remove_file(root, path);
    }
    for (clip_id, path) in &old_clips {
        media::remove_thumbnail(root, clip_id, path);
    }
    state
        .0
        .job_cancel_tokens
        .write()
        .unwrap()
        .insert(run_key(&id, next), state.0.stop.child_token());
    if state.0.queue.send(job).is_err() {
        state
            .0
            .job_cancel_tokens
            .write()
            .unwrap()
            .remove(&run_key(&id, next));
        db.execute("UPDATE jobs SET status='failed', error='Local worker unavailable', finished_at=?2, updated_at=?2 WHERE id=?1 AND run_seq=?3", params![id, now(), next])?;
        return Err(ApiError::unavailable("Local worker unavailable"));
    }
    publish(state, db, &id);
    snapshot(state, db, &id)
}

async fn retry(
    State(state): State<AppState>,
    Param(old_id): Param<String>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let mut raw = db::snapshot(&state.db(), &old_id)?;
    // Only a finished-unsuccessfully job can be retried; an active (or done) run is never touched.
    if !matches!(raw["status"].as_str(), Some("failed" | "cancelled")) {
        return Err(ApiError::bad(
            "Only failed or cancelled jobs can be retried",
        ));
    }
    // Re-resolve stored sources so ownership/paths are rechecked against the current library.
    crate::editor::public(&mut raw["ranges"]);
    let primary_duration = resolve_job_sources(&state, &mut raw).await?;
    let db = state.db();
    let workspace_id: Option<String> = db.query_row(
        "SELECT workspace_id FROM jobs WHERE id=?1",
        [&old_id],
        |row| row.get(0),
    )?;
    let missing_asset = |name: &str, error| match error {
        ApiError(StatusCode::NOT_FOUND, _) => {
            ApiError::bad(format!("The saved {name} is no longer available"))
        }
        error => error,
    };
    let watermark = assets::resolve_watermarks(&db, &raw["watermark"])
        .map_err(|error| missing_asset("watermark", error))?;
    let outro =
        assets::resolve_outro(&db, &raw["outro"]).map_err(|error| missing_asset("outro", error))?;
    let job = build_job(raw, &id(), &watermark, &outro, primary_duration)?;
    Ok((
        StatusCode::CREATED,
        Json(enqueue(
            &state,
            &db,
            job,
            &watermark,
            &outro,
            workspace_id.as_deref(),
        )?),
    ))
}

fn attach_active_renders(state: &AppState, job: &mut Value) {
    if let Some(clips) = job["clips"].as_array_mut() {
        editor::attach_active_renders(state, clips);
    }
}

fn snapshot(state: &AppState, db: &Connection, id: &str) -> ApiResult<Value> {
    let mut job = db::snapshot(db, id)?;
    attach_active_renders(state, &mut job);
    Ok(job)
}

pub(crate) fn publish(state: &AppState, db: &Connection, id: &str) {
    if let Some(tx) = state.0.job_events_tx.read().unwrap().get(id) {
        if let Ok(value) = snapshot(state, db, id) {
            let _ = tx.send(value);
        }
    }
}
fn terminal(value: &Value) -> bool {
    matches!(
        value["status"].as_str(),
        Some("done" | "failed" | "cancelled")
    )
}

async fn events(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<Response> {
    let (initial, mut rx) = {
        let db = state.db();
        let initial = snapshot(&state, &db, &id)?;
        let rx = (!terminal(&initial)).then(|| {
            state
                .0
                .job_events_tx
                .write()
                .unwrap()
                .entry(id.clone())
                .or_insert_with(|| broadcast::channel(32).0)
                .subscribe()
        });
        (initial, rx)
    };
    let stream = async_stream::stream! {
        let initial_terminal = terminal(&initial);
        yield Ok::<_, Infallible>(Event::default().data(initial.to_string()));
        if !initial_terminal {
            if let Some(rx) = &mut rx {
                loop {
                    let value = tokio::select! {
                        _ = state.0.stop.cancelled() => break,
                        value = rx.recv() => match value {
                            Ok(v) => v,
                            Err(broadcast::error::RecvError::Lagged(_)) => match snapshot(&state, &state.db(), &id) { Ok(v) => v, Err(_) => break },
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    };
                    let done = terminal(&value);
                    yield Ok(Event::default().data(value.to_string()));
                    if done { break; }
                }
            }
        }
    };
    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response())
}

fn set_cancelled(state: &AppState, db: &Connection, id: &str) -> ApiResult<()> {
    let (run_seq, clips): (i64, i64) = db.query_row(
        "SELECT j.run_seq,count(c.id) FROM jobs j LEFT JOIN clips c ON c.job_id=j.id WHERE j.id=?1 GROUP BY j.id",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let at = now();
    let changed = if clips > 0 {
        db.execute(
            "UPDATE jobs SET status='done',stage='save',progress=100,message=NULL,error=NULL,finished_at=?2,updated_at=?2 WHERE id=?1 AND run_seq=?3 AND status IN ('queued','running')",
            params![id, at, run_seq],
        )?
    } else {
        db.execute(
            "UPDATE jobs SET status='cancelled',message='Cancelled by user',finished_at=?2,updated_at=?2 WHERE id=?1 AND run_seq=?3 AND status IN ('queued','running')",
            params![id, at, run_seq],
        )?
    };
    if changed != 0 {
        if let Some(token) = state
            .0
            .job_cancel_tokens
            .read()
            .unwrap()
            .get(&run_key(id, run_seq))
        {
            token.cancel();
        }
        publish(state, db, id);
        state.0.job_events_tx.write().unwrap().remove(id);
    }
    Ok(())
}
async fn cancel(
    State(state): State<AppState>,
    Param(id): Param<String>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let db = state.db();
    set_cancelled(&state, &db, &id)?;
    Ok((StatusCode::CREATED, Json(snapshot(&state, &db, &id)?)))
}
async fn remove(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<StatusCode> {
    let db = state.db();
    let run_seq: i64 = db.query_row("SELECT run_seq FROM jobs WHERE id=?", [&id], |row| {
        row.get(0)
    })?;
    set_cancelled(&state, &db, &id)?;
    let clips = db
        .prepare("SELECT id,file_path FROM clips WHERE job_id=?")?
        .query_map([&id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let root = &state.0.config.clips_dir;
    for (_, path) in &clips {
        media::remove_file(root, path)?;
    }
    db.execute("DELETE FROM jobs WHERE id=?", [&id])?;
    clip_merge::remove_merged_master(root, &id);
    for (clip_id, path) in clips {
        media::remove_thumbnail(root, &clip_id, &path);
    }
    state
        .0
        .job_cancel_tokens
        .write()
        .unwrap()
        .remove(&run_key(&id, run_seq));
    state.0.job_events_tx.write().unwrap().remove(&id);
    Ok(StatusCode::NO_CONTENT)
}

const JOB_BULK_MAX: usize = 100;
const PENDING_DELETE_JOURNAL: &str = ".bulk-delete-pending.json";

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingStagedDelete {
    job_id: String,
    orig_path: String,
    staged_path: String,
}

fn journal_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

fn bulk_delete_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

fn read_pending_journal(root: &Path) -> std::io::Result<Vec<PendingStagedDelete>> {
    let path = root.join(PENDING_DELETE_JOURNAL);
    match std::fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw)
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(err),
    }
}

fn write_pending_journal(root: &Path, entries: &[PendingStagedDelete]) -> std::io::Result<()> {
    let target = root.join(PENDING_DELETE_JOURNAL);
    if entries.is_empty() {
        match std::fs::remove_file(target) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        }
    } else {
        let tmp = root.join(format!(
            "{PENDING_DELETE_JOURNAL}.{}.tmp",
            uuid::Uuid::new_v4().simple()
        ));
        let json = serde_json::to_string(entries).map_err(std::io::Error::other)?;
        std::fs::write(&tmp, json)?;
        std::fs::rename(tmp, target)
    }
}

fn update_pending_journal(
    root: &Path,
    updater: impl FnOnce(Vec<PendingStagedDelete>) -> Vec<PendingStagedDelete>,
) -> std::io::Result<()> {
    let _guard = journal_lock().lock().unwrap();
    let next = updater(read_pending_journal(root)?);
    write_pending_journal(root, &next)
}

fn reconcile_pending_job_deletes(root: &Path, db: &rusqlite::Connection) -> ApiResult<()> {
    let entries = {
        let _guard = journal_lock().lock().unwrap();
        read_pending_journal(root)?
    };
    if entries.is_empty() {
        return Ok(());
    }
    let real_root = match root.canonicalize() {
        Ok(path) => path,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };
    let mut resolved = std::collections::HashSet::new();
    for entry in &entries {
        let staged_path = PathBuf::from(&entry.staged_path);
        let orig_path = PathBuf::from(&entry.orig_path);
        if staged_path == real_root
            || orig_path == real_root
            || !staged_path.starts_with(&real_root)
            || !orig_path.starts_with(&real_root)
        {
            resolved.insert(entry.staged_path.clone());
            continue;
        }
        let exists_in_db = match db
            .query_row(
                "SELECT 1 FROM jobs WHERE id=?1",
                [&entry.job_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
        {
            Ok(Some(_)) => true,
            Ok(None) => false,
            Err(_) => continue,
        };
        if !exists_in_db {
            match media::checked_path(&real_root, &staged_path) {
                Ok(checked) => match std::fs::remove_file(checked) {
                    Ok(()) => {
                        resolved.insert(entry.staged_path.clone());
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        resolved.insert(entry.staged_path.clone());
                    }
                    Err(_) => {}
                },
                Err(ApiError(StatusCode::NOT_FOUND, _)) => {
                    resolved.insert(entry.staged_path.clone());
                }
                Err(_) => {}
            }
        } else {
            match media::checked_path(&real_root, &staged_path) {
                Ok(checked) => match std::fs::symlink_metadata(&orig_path) {
                    Ok(_) => {
                        resolved.insert(entry.staged_path.clone());
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        match std::fs::rename(checked, &orig_path) {
                            Ok(()) => {
                                resolved.insert(entry.staged_path.clone());
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                                resolved.insert(entry.staged_path.clone());
                            }
                            Err(_) => {}
                        }
                    }
                    Err(_) => {}
                },
                Err(ApiError(StatusCode::NOT_FOUND, _)) => {
                    resolved.insert(entry.staged_path.clone());
                }
                Err(_) => {}
            }
        }
    }
    if !resolved.is_empty() {
        let _ = update_pending_journal(root, |current| {
            current
                .into_iter()
                .filter(|item| !resolved.contains(&item.staged_path))
                .collect()
        });
    }
    Ok(())
}

/// Validates bulk job IDs with the same whitespace and control-char policy as Cloud.
fn bulk_job_ids(raw: &Value) -> ApiResult<Vec<&str>> {
    let entries = raw["jobIds"]
        .as_array()
        .filter(|entries| (1..=JOB_BULK_MAX).contains(&entries.len()))
        .ok_or_else(|| ApiError::bad(format!("jobIds must contain 1 to {JOB_BULK_MAX} IDs")))?;
    let mut seen = std::collections::HashSet::new();
    let mut ids = Vec::new();
    for entry in entries {
        let id = entry
            .as_str()
            .map(|value| value.trim_matches(|c: char| matches!(c, ' ' | '\t' | '\r' | '\n')))
            .filter(|id| !id.is_empty() && !id.chars().any(char::is_control))
            .ok_or_else(|| {
                ApiError::bad("jobIds must contain non-empty strings without control characters")
            })?;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    Ok(ids)
}

/// Deletes terminal jobs only; active, missing and repeated IDs are skipped without error.
async fn bulk_delete(
    State(state): State<AppState>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    let ids = bulk_job_ids(&raw)?;
    let _bulk_guard = bulk_delete_lock().lock().unwrap();
    let root = &state.0.config.clips_dir;
    let mut db = state.db();
    reconcile_pending_job_deletes(root, &db)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut jobs = Vec::new();
    {
        let mut select = tx.prepare(
            "SELECT run_seq FROM jobs WHERE id=?1 AND status IN ('done','failed','cancelled')",
        )?;
        let mut clips = tx.prepare("SELECT id,file_path FROM clips WHERE job_id=?1")?;
        for id in ids {
            let Some(run_seq) = select
                .query_row([id], |row| row.get::<_, i64>(0))
                .optional()?
            else {
                continue;
            };
            let clips = clips
                .query_map([id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            jobs.push((id, run_seq, clips));
        }
    }
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let mut planned: Vec<PendingStagedDelete> = Vec::new();
    for (id, _, clips) in &jobs {
        for (_, path) in clips {
            let orig = match media::checked_path(root, path) {
                Ok(path) => path,
                Err(ApiError(StatusCode::NOT_FOUND, _)) => continue,
                Err(err) => return Err(err),
            };
            let mut tmp_name = orig.file_name().unwrap_or_default().to_os_string();
            tmp_name.push(format!(".deleting.{nonce}"));
            let tmp = orig.with_file_name(tmp_name);
            planned.push(PendingStagedDelete {
                job_id: (*id).to_string(),
                orig_path: orig.to_string_lossy().into_owned(),
                staged_path: tmp.to_string_lossy().into_owned(),
            });
        }
    }
    if !planned.is_empty() {
        let to_record = planned.clone();
        update_pending_journal(root, |mut current| {
            current.extend(to_record);
            current
        })?;
    }
    let mut staged: Vec<PendingStagedDelete> = Vec::new();
    let restore = |planned: &[PendingStagedDelete], staged: &[PendingStagedDelete]| {
        let staged_paths: std::collections::HashSet<&str> =
            staged.iter().map(|e| e.staged_path.as_str()).collect();
        let mut cleared = std::collections::HashSet::new();
        for entry in planned {
            if !staged_paths.contains(entry.staged_path.as_str()) {
                cleared.insert(entry.staged_path.clone());
            }
        }
        for entry in staged.iter().rev() {
            match std::fs::rename(&entry.staged_path, &entry.orig_path) {
                Ok(()) => {
                    cleared.insert(entry.staged_path.clone());
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    cleared.insert(entry.staged_path.clone());
                }
                Err(_) => {}
            }
        }
        if !cleared.is_empty() {
            let _ = update_pending_journal(root, |current| {
                current
                    .into_iter()
                    .filter(|item| !cleared.contains(&item.staged_path))
                    .collect()
            });
        }
    };
    for entry in &planned {
        match std::fs::rename(&entry.orig_path, &entry.staged_path) {
            Ok(()) => staged.push(entry.clone()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                restore(&planned, &staged);
                return Err(err.into());
            }
        }
    }
    let delete_res: rusqlite::Result<()> = (|| {
        {
            let mut delete = tx.prepare("DELETE FROM jobs WHERE id=?1")?;
            for (id, _, _) in &jobs {
                delete.execute([id])?;
            }
        }
        tx.commit()
    })();
    if let Err(err) = delete_res {
        restore(&planned, &staged);
        return Err(err.into());
    }
    let staged_paths: std::collections::HashSet<&str> =
        staged.iter().map(|e| e.staged_path.as_str()).collect();
    let mut cleaned = std::collections::HashSet::new();
    for entry in &planned {
        if !staged_paths.contains(entry.staged_path.as_str()) {
            cleaned.insert(entry.staged_path.clone());
        }
    }
    for entry in &staged {
        match std::fs::remove_file(&entry.staged_path) {
            Ok(()) => {
                cleaned.insert(entry.staged_path.clone());
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                cleaned.insert(entry.staged_path.clone());
            }
            Err(_) => {}
        }
    }
    if !cleaned.is_empty() {
        let _ = update_pending_journal(root, |current| {
            current
                .into_iter()
                .filter(|item| !cleaned.contains(&item.staged_path))
                .collect()
        });
    }
    let mut job_ids = Vec::new();
    for (id, run_seq, clips) in jobs {
        clip_merge::remove_merged_master(root, id);
        for (clip_id, path) in clips {
            media::remove_thumbnail(root, &clip_id, &path);
        }
        state
            .0
            .job_cancel_tokens
            .write()
            .unwrap()
            .remove(&run_key(id, run_seq));
        state.0.job_events_tx.write().unwrap().remove(id);
        job_ids.push(id);
    }
    Ok(Json(
        json!({"deletedCount": job_ids.len(), "jobIds": job_ids}),
    ))
}

pub(crate) fn spawn_worker(state: &AppState, mut rx: mpsc::UnboundedReceiver<JobData>) {
    let weak = Arc::downgrade(&state.0);
    let stop = state.0.stop.clone();
    tokio::spawn(async move {
        loop {
            let job = tokio::select! { biased; _ = stop.cancelled() => break, next = rx.recv() => match next { Some(job) => job, None => break } };
            let Some(inner) = weak.upgrade() else {
                break;
            };
            run(AppState(inner), job).await;
        }
    });
}

async fn run(state: AppState, job: JobData) {
    let id = job.job_id.clone();
    let run_seq = run_seq_of(&job);
    let key = run_key(&id, run_seq);
    let Some(token) = state.0.job_cancel_tokens.read().unwrap().get(&key).cloned() else {
        return;
    };
    let result: ApiResult<()> = async {
        {
            let db = state.db();
            if db.execute("UPDATE jobs SET status='running',started_at=?2,updated_at=?2 WHERE id=?1 AND run_seq=?3 AND status='queued'", params![id, now(), run_seq])? == 0 { return Ok(()); }
            publish(&state, &db, &id);
        }
        let (pipeline, llm) = state.pipeline().await?;
        if let Some(llm) = &llm { state.settings().tracker = Some(llm.client.status_tracker()); }
        let mut progress_error = None;
        let result = pipeline.run_job(&job, &token, |progress| {
            let db = state.db();
            let persisted: ApiResult<()> = (|| {
                let changed = db.execute("UPDATE jobs SET stage=?2,progress=?3,message=?4,updated_at=?5 WHERE id=?1 AND run_seq=?6 AND status='running'", params![id, progress.stage, progress.percent.clamp(0.,100.), progress.message, now(), run_seq])?;
                if changed != 0 {
                    if let Some(clip) = progress.clip { insert_clip(&db, &id, &clip)?; }
                    publish(&state, &db, &id);
                }
                Ok(())
            })();
            if let Err(error) = persisted { progress_error = Some(error); }
            std::future::ready(())
        }).await?;
        if let Some(error) = progress_error { return Err(error); }
        let mut db = state.db();
        let tx = db.transaction()?;
        if tx.execute("UPDATE jobs SET status='done',stage='save',progress=100,updated_at=?2,finished_at=?2 WHERE id=?1 AND run_seq=?3 AND status='running'", params![id,now(),run_seq])? != 0 {
            for clip in result.clips {
                let (tags, platforms) = clip_json(&clip)?;
                let cap_src = serialized_caption_source(&clip);
                let path = clip_path(&id, &clip);
                // Progress already inserted the clip. A user can delete it before captions finish.
                tx.execute("UPDATE clips SET caption=?3,hashtags_json=?4,platform_captions_json=?5,editor_caption_source_json=COALESCE(?6,editor_caption_source_json) WHERE job_id=?1 AND file_path=?2", params![id, path, clip.caption, tags, platforms, cap_src])?;
                if let Err(err) = crate::editor::backfill_resolved_split_timeline(&tx, &id, &path, &clip) {
                    eprintln!("Failed to backfill resolved split timeline for job {id} clip {path}: {}", err.1);
                }
            }
            tx.commit()?;
            publish(&state, &db, &id);
        }
        Ok(())
    }.await;
    let db = state.db();
    if let Err(err) = result {
        let status = if token.is_cancelled() {
            "cancelled"
        } else {
            "failed"
        };
        let _ = db.execute("UPDATE jobs SET status=?2,error=?3,updated_at=?4,finished_at=?4 WHERE id=?1 AND run_seq=?5 AND status='running'", params![id, status, (!token.is_cancelled()).then_some(err.1), now(), run_seq]);
        publish(&state, &db, &id);
    }
    state.0.job_cancel_tokens.write().unwrap().remove(&key);
    let current_run = db
        .query_row("SELECT run_seq FROM jobs WHERE id=?1", [&id], |row| {
            row.get::<_, i64>(0)
        })
        .optional()
        .ok()
        .flatten();
    if current_run == Some(run_seq) {
        state.0.job_events_tx.write().unwrap().remove(&id);
    }
    if matches!(
        db::snapshot(&db, &id),
        Err(ApiError(StatusCode::NOT_FOUND, _))
    ) {
        // The pipeline may have written another file just as the job was deleted.
        // IDs in the worker are generated locally, so this only targets its output directory.
        let root = &state.0.config.clips_dir;
        if let Ok(path) = root.join(&id).canonicalize() {
            if path == root.join(&id) {
                let _ = std::fs::remove_dir_all(path);
            }
        }
    }
}

fn clip_path(job: &str, clip: &ClipResult) -> String {
    format!("{job}/{}", clip.file)
}

fn clip_json(clip: &ClipResult) -> ApiResult<(String, String)> {
    Ok((
        serde_json::to_string(&clip.hashtags).map_err(anyhow::Error::from)?,
        serde_json::to_string(&clip.platform_captions).map_err(anyhow::Error::from)?,
    ))
}

fn serialized_caption_source(clip: &ClipResult) -> Option<String> {
    let src = clip.editor_caption_source.as_ref()?;
    src.validate(None).ok()?;
    serde_json::to_string(src).ok()
}

fn insert_clip(db: &Connection, job: &str, clip: &ClipResult) -> ApiResult<()> {
    let path = clip_path(job, clip);
    let (tags, platforms) = clip_json(clip)?;
    let engagement = db::engagement_json(&json!(clip), db::CLIP_ENGAGEMENT_FIELDS);
    let cap_src = serialized_caption_source(clip);
    let new_id = id();
    db.execute("INSERT INTO clips (id,job_id,title,start_sec,end_sec,file_path,caption,hashtags_json,platform_captions_json,transcript,viral_score,hook_text,created_at,workspace_id,engagement_json,editor_caption_source_json) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,(SELECT workspace_id FROM jobs WHERE id=?2),?14,?15) ON CONFLICT(job_id,file_path) DO UPDATE SET title=excluded.title,caption=excluded.caption,hashtags_json=excluded.hashtags_json,platform_captions_json=excluded.platform_captions_json,transcript=excluded.transcript,viral_score=excluded.viral_score,hook_text=excluded.hook_text,engagement_json=excluded.engagement_json,editor_caption_source_json=COALESCE(excluded.editor_caption_source_json,clips.editor_caption_source_json)", params![new_id,job,clip.title,clip.start,clip.end,path,clip.caption,tags,platforms,clip.transcript,clip.viral_score,clip.hook_text,now(),engagement,cap_src])?;
    if let Some(clip_id) = db
        .query_row(
            "SELECT id FROM clips WHERE job_id=?1 AND file_path=?2",
            params![job, path],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        let _ = crate::editor::snapshot_initial_clip_settings(db, &clip_id, job, clip);
    }
    Ok(())
}
