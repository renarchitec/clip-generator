use super::*;
use axum::{
    body::Body,
    extract::{rejection::JsonRejection, Path as Param, Query},
    http::HeaderMap,
    routing::patch,
};
use dartclip_core::{
    hook_thumbnail::poster_path,
    models::{CaptionRequest, ClipGoal, ShareSaveAction},
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use std::collections::HashSet;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/clips", get(list))
        .route("/api/clips/recent", get(recent))
        .route("/api/clips/bulk-workspace", patch(bulk_move_workspace))
        .route("/api/clips/bulk-delete", post(bulk_delete))
        .route("/api/clips/merge", post(clip_merge::start))
        .route("/api/clips/merge/{merge_id}", get(clip_merge::status))
        .route("/api/clips/{id}", axum::routing::delete(remove))
        .route("/api/clips/{id}/stream", get(stream))
        .route("/api/clips/{id}/thumbnail", get(thumbnail))
        .route("/api/clips/{id}/download", get(download))
        .route("/api/clips/{id}/caption", post(caption))
        .route(
            "/api/clips/{id}/remote-link",
            axum::routing::patch(set_remote_link),
        )
}

/// Stored paths may be absolute (imported data) or relative to the clips root.
fn joined_path(root: &Path, path: &Path) -> ApiResult<PathBuf> {
    let joined = if path.is_absolute() {
        path.to_owned()
    } else {
        root.join(path)
    };
    if joined == root
        || !joined.starts_with(root)
        || joined
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(ApiError::missing());
    }
    Ok(joined)
}

pub(crate) fn checked_path(root: &Path, path: impl AsRef<Path>) -> ApiResult<PathBuf> {
    let resolved = joined_path(root, path.as_ref())?.canonicalize()?;
    if !resolved.starts_with(root) || !resolved.is_file() {
        return Err(ApiError::missing());
    }
    Ok(resolved)
}

pub(crate) fn remove_file(root: &Path, path: &str) -> ApiResult<()> {
    let path = match checked_path(root, path) {
        Ok(path) => path,
        Err(ApiError(StatusCode::NOT_FOUND, _)) => return Ok(()),
        Err(err) => return Err(err),
    };
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

const LIST_CLIP_COLUMNS: &str =
    "c.*, j.url AS job_url, j.aspect_ratio, j.workspace_id AS job_workspace_id,
    j.hook_banner, j.hook_motion_entrance, j.hook_motion_exit, j.engagement_json AS job_engagement,
    e.settings AS clip_editor_settings";
const LIST_CLIP_FROM: &str =
    "FROM clips c JOIN jobs j ON j.id=c.job_id LEFT JOIN editor_clips e ON e.clip_id=c.id";

pub(crate) fn job_hook_settings(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let engagement = db::json_field(row, "job_engagement", Value::Null)?;
    Ok(json!({
        "hookBanner": row.get::<_, bool>("hook_banner")?,
        "hookMotion": {
            "entrance": row.get::<_, String>("hook_motion_entrance")?,
            "exit": row.get::<_, String>("hook_motion_exit")?,
        },
        "hookDisplayMode": engagement["hookDisplayMode"],
        "hookOverlayDuration": engagement["hookOverlayDuration"],
    }))
}

fn map_list_clip(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let mut clip = db::clip_with_hooks(row, &job_hook_settings(row)?)?;
    clip["job"] = json!({
        "id": row.get::<_, String>("job_id")?,
        "workspaceId": row.get::<_, Option<String>>("job_workspace_id")?,
        "url": row.get::<_, String>("job_url")?,
        "aspectRatio": row.get::<_, String>("aspect_ratio")?,
    });
    Ok(clip)
}

pub(crate) fn list_clip_by_id(db: &rusqlite::Connection, id: &str) -> ApiResult<Value> {
    let mut clip = db.query_row(
        &format!("SELECT {LIST_CLIP_COLUMNS} {LIST_CLIP_FROM} WHERE c.id=?1"),
        [id],
        map_list_clip,
    )?;
    clip["activeRender"] = Value::Null;
    Ok(clip)
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

async fn list(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let requested_page = query
        .get("page")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(1)
        .max(1);
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|n| *n != 0)
        .unwrap_or(24)
        .clamp(1, 48);
    let search = query
        .get("search")
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
        .map(|v| format!("%{}%", escape_like(&v.to_lowercase())));

    let db = state.db();
    let (workspace_filter, workspace_id) = workspaces::clip_filter(&query);
    let from = format!(
        "{LIST_CLIP_FROM} WHERE j.status='done' AND {workspace_filter}
         AND (?2 IS NULL OR LOWER(c.title) LIKE ?2 ESCAPE '\\' OR LOWER(j.url) LIKE ?2 ESCAPE '\\')"
    );
    let total: i64 = db.query_row(
        &format!("SELECT COUNT(*) {from}"),
        params![workspace_id, search],
        |row| row.get(0),
    )?;

    let total_pages = ((total + limit - 1) / limit).max(1);
    let page = requested_page.min(total_pages);
    let offset = (page - 1) * limit;

    let mut items: Vec<Value> = if total == 0 {
        Vec::new()
    } else {
        let mut stmt = db.prepare(&format!(
            "SELECT {LIST_CLIP_COLUMNS} {from}
             ORDER BY c.created_at DESC, c.rowid DESC LIMIT ?3 OFFSET ?4"
        ))?;
        let rows = stmt.query_map(params![workspace_id, search, limit, offset], map_list_clip)?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    editor::attach_active_renders(&state, &mut items);
    Ok(Json(json!({
        "items": items,
        "total": total,
        "page": page,
        "limit": limit,
        "totalPages": total_pages,
    })))
}

async fn recent(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Vec<Value>>> {
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|n| *n != 0)
        .unwrap_or(8)
        .clamp(1, 24);
    let db = state.db();
    let (workspace_filter, workspace_id) = workspaces::clip_filter(&query);
    let mut stmt = db.prepare(&format!(
        "SELECT {LIST_CLIP_COLUMNS} {LIST_CLIP_FROM}
         WHERE j.status='done' AND {workspace_filter} ORDER BY c.created_at DESC,c.rowid DESC LIMIT ?2"
    ))?;
    let mut rows = stmt
        .query_map(params![workspace_id, limit], map_list_clip)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    editor::attach_active_renders(&state, &mut rows);
    Ok(Json(rows))
}

/// Shared `CLIP_BULK_MAX` / `JOB_BULK_MAX` from `@clipper/shared`.
const BULK_MAX: usize = 100;

/// Validates a bulk ID list: 1..=100 non-blank strings, trimmed and deduped in request order.
pub(crate) fn bulk_ids<'a>(raw: &'a Value, key: &str) -> ApiResult<Vec<&'a str>> {
    let entries = raw[key]
        .as_array()
        .filter(|entries| (1..=BULK_MAX).contains(&entries.len()))
        .ok_or_else(|| ApiError::bad(format!("{key} must contain 1 to {BULK_MAX} IDs")))?;
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    for entry in entries {
        let id = entry
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| ApiError::bad(format!("{key} must contain non-empty strings")))?;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    Ok(ids)
}

async fn bulk_move_workspace(
    State(state): State<AppState>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    let ids = bulk_ids(&raw, "clipIds")?;
    let value = raw
        .get("workspaceId")
        .filter(|value| value.as_str() != Some(""))
        .ok_or_else(|| ApiError::bad("workspaceId must be a non-empty string or null"))?;
    let mut db = state.db();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let workspace_id = workspaces::resolve_id(&tx, value)?;
    let mut clip_ids = Vec::new();
    let mut affected_jobs = HashSet::new();
    {
        let mut update =
            tx.prepare("UPDATE clips SET workspace_id=?2 WHERE id=?1 RETURNING job_id")?;
        for id in ids {
            let job = update
                .query_row(params![id, workspace_id], |row| row.get::<_, String>(0))
                .optional()?;
            if let Some(job) = job {
                affected_jobs.insert(job);
                clip_ids.push(id);
            }
        }
    }
    tx.commit()?;
    for job in affected_jobs {
        jobs::publish(&state, &db, &job);
    }
    Ok(Json(
        json!({"updatedCount": clip_ids.len(), "clipIds": clip_ids, "workspaceId": workspace_id}),
    ))
}

async fn bulk_delete(
    State(state): State<AppState>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    let ids = bulk_ids(&raw, "clipIds")?;
    let root = &state.0.config.clips_dir;
    let mut db = state.db();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut clips = Vec::new();
    {
        let mut select = tx.prepare("SELECT file_path, job_id FROM clips WHERE id=?1")?;
        for id in ids {
            let clip = select
                .query_row([id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .optional()?;
            if let Some((path, job)) = clip {
                clips.push((id, path, job));
            }
        }
    }
    for (_, path, _) in &clips {
        remove_file(root, path)?;
    }
    {
        let mut delete = tx.prepare("DELETE FROM clips WHERE id=?1")?;
        for (id, _, _) in &clips {
            delete.execute([id])?;
        }
    }
    tx.commit()?;
    let mut clip_ids = Vec::new();
    let mut affected_jobs = HashSet::new();
    for (id, path, job) in clips {
        remove_thumbnail(root, id, &path);
        clip_ids.push(id);
        affected_jobs.insert(job);
    }
    for job in affected_jobs {
        jobs::publish(&state, &db, &job);
    }
    Ok(Json(
        json!({"deletedCount": clip_ids.len(), "clipIds": clip_ids}),
    ))
}

fn clip_file(state: &AppState, id: &str) -> ApiResult<(String, String)> {
    Ok(state.db().query_row(
        "SELECT file_path,title FROM clips WHERE id=?",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?)
}

pub(crate) async fn local_path(
    State(state): State<AppState>,
    Param(id): Param<String>,
) -> ApiResult<Json<Value>> {
    let (path, _) = clip_file(&state, &id)?;
    let path = checked_path(&state.0.config.clips_dir, &path)?;
    Ok(Json(json!({"path":path})))
}
async fn stream(
    State(state): State<AppState>,
    Param(id): Param<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let (path, _) = clip_file(&state, &id)?;
    serve(
        &state.0.config.clips_dir,
        &path,
        "video/mp4",
        &headers,
        None,
    )
    .await
}
fn thumbnail_path(root: &Path, id: &str) -> Option<PathBuf> {
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return None;
    }
    Some(root.join(".thumbs").join(format!("{id}.jpg")))
}

pub(crate) fn remove_thumbnail(root: &Path, id: &str, clip_path: &str) {
    if let Ok(poster) = joined_path(root, &poster_path(Path::new(clip_path))) {
        if poster.parent().is_some_and(|parent| {
            parent
                .canonicalize()
                .is_ok_and(|resolved| resolved.starts_with(root))
        }) {
            let _ = std::fs::remove_file(poster);
        }
    }
    // Remove previews left by older desktop builds when their clips are deleted.
    if let Some(path) = thumbnail_path(root, id) {
        if path
            .parent()
            .is_some_and(|dir| dir.symlink_metadata().is_ok_and(|meta| meta.is_dir()))
        {
            let _ = std::fs::remove_file(path);
        }
    }
}

async fn thumbnail(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<Response> {
    let root = &state.0.config.clips_dir;
    let (path, _) = clip_file(&state, &id)?;
    let poster = checked_path(root, poster_path(Path::new(&path)))?;
    let mut file = tokio::fs::File::open(poster).await?;
    let size = file.metadata().await?.len();
    let mut signature = [0; 8];
    if file.read_exact(&mut signature).await.is_err() || &signature != b"\x89PNG\r\n\x1a\n" {
        return Err(ApiError::missing());
    }
    file.rewind().await?;
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, "image/png")
        .header(header::CONTENT_LENGTH, size)
        .header(header::CACHE_CONTROL, "private, no-cache")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(Body::from_stream(ReaderStream::new(file.take(size))))
        .map_err(anyhow::Error::from)?)
}

async fn download(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<Response> {
    let (path, title) = clip_file(&state, &id)?;
    let name: String = title
        .chars()
        .take(80)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let name = if name.trim_matches('_').is_empty() {
        "clip"
    } else {
        &name
    };
    let response = serve(
        &state.0.config.clips_dir,
        &path,
        "video/mp4",
        &HeaderMap::new(),
        Some(&format!("{name}.mp4")),
    )
    .await?;
    let db = state.db();
    if db.execute(
        "UPDATE clips SET downloaded_at=?2 WHERE id=?1 AND downloaded_at IS NULL",
        params![id, now()],
    )? != 0
    {
        if let Ok(job) = db.query_row("SELECT job_id FROM clips WHERE id=?", [&id], |r| {
            r.get::<_, String>(0)
        }) {
            jobs::publish(&state, &db, &job);
        }
    }
    Ok(response)
}
async fn remove(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<StatusCode> {
    let db = state.db();
    let (path, job): (String, String) = db.query_row(
        "SELECT file_path,job_id FROM clips WHERE id=?",
        [&id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    remove_file(&state.0.config.clips_dir, &path)?;
    db.execute("DELETE FROM clips WHERE id=?", [&id])?;
    remove_thumbnail(&state.0.config.clips_dir, &id, &path);
    jobs::publish(&state, &db, &job);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteLink {
    remote_clip_id: Option<String>,
    remote_api_base_url: Option<String>,
}

async fn set_remote_link(
    State(state): State<AppState>,
    Param(id): Param<String>,
    body: Result<Json<RemoteLink>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(link) = body.map_err(ApiError::bad)?;
    let clip = link.remote_clip_id.as_deref().unwrap_or_default().trim();
    let base = link
        .remote_api_base_url
        .as_deref()
        .unwrap_or_default()
        .trim();
    let (remote_clip_id, remote_api_base_url) = match (clip.is_empty(), base.is_empty()) {
        (true, true) => (None, None),
        (false, false)
            if clip.len() <= 128
                && clip
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_')) =>
        {
            (Some(clip), Some(settings::publish_api_base(base)?))
        }
        _ => return Err(ApiError::bad("Invalid remote clip link")),
    };

    let db = state.db();
    let job: String = db.query_row(
        "UPDATE clips SET remote_clip_id=?2,remote_api_base_url=?3 WHERE id=?1 RETURNING job_id",
        params![id, remote_clip_id, remote_api_base_url],
        |row| row.get(0),
    )?;
    jobs::publish(&state, &db, &job);
    Ok(Json(
        json!({"id": id, "remoteClipId": remote_clip_id, "remoteApiBaseUrl": remote_api_base_url}),
    ))
}

async fn caption(
    State(state): State<AppState>,
    Param(id): Param<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    validate_caption_input(&raw)?;
    let (job, mut request, file_path) = {
        let db = state.db();
        let (job, clip_workspace, file_path, input) = db.query_row(
            "SELECT c.job_id,c.workspace_id,c.title,c.transcript,c.caption,j.caption_language,j.description,j.custom_hashtags_json,c.file_path FROM clips c JOIN jobs j ON c.job_id=j.id WHERE c.id=?1",
            [&id],
            |row| {
                let lang: String = row.get(5)?;
                let tags: String = row.get(7)?;
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, String>(8)?, json!({
                    "title": row.get::<_, String>(2)?,
                    "transcript": row.get::<_, Option<String>>(3)?,
                    "currentCaption": row.get::<_, Option<String>>(4)?,
                    "language": raw["language"].as_str().unwrap_or(&lang),
                    "description": row.get::<_, Option<String>>(6)?,
                    "customHashtags": serde_json::from_str::<Value>(&tags).unwrap_or_default(),
                    "clipGoal": raw["clipGoal"],
                    "shareSaveAction": raw["shareSaveAction"],
                })))
            },
        )?;
        let workspace_id = match raw.get("workspaceId") {
            Some(value) => workspaces::resolve_id(&db, value)?,
            None => clip_workspace.as_deref(),
        };
        let mut request = CaptionRequest::from_value(&input);
        request.caption_options.workspace_context = workspaces::caption_context(&db, workspace_id)?;
        (job, request, file_path)
    };
    if request.transcript.is_none() {
        request.transcript = backfill_transcript(&state, &id, &file_path, &request.language).await;
    }
    if dartclip_core::llm::caption_lacks_source(
        &request.title,
        request.transcript.as_deref(),
        request.description.as_deref(),
    ) {
        return Err(ApiError::unprocessable(
            dartclip_core::llm::NO_CAPTION_SOURCE_ERROR,
        ));
    }
    let result = settings::caption(&state, &request).await?;
    let db = state.db();
    let tags = serde_json::to_string(&result.hashtags).map_err(anyhow::Error::from)?;
    let platforms =
        serde_json::to_string(&result.platform_captions).map_err(anyhow::Error::from)?;
    if db.execute(
        "UPDATE clips SET caption=?2,hashtags_json=?3,platform_captions_json=?4 WHERE id=?1",
        params![id, result.caption, tags, platforms],
    )? == 0
    {
        return Err(ApiError::missing());
    }
    jobs::publish(&state, &db, &job);
    Ok(Json(
        json!({"caption":result.caption,"hashtags":result.hashtags,"platformCaptions":result.platform_captions}),
    ))
}

/// Clips rendered without captions can lack a transcript; transcribe the file
/// once (when STT is set up) and keep the text so captions use real words.
async fn backfill_transcript(
    state: &AppState,
    id: &str,
    file_path: &str,
    language: &str,
) -> Option<String> {
    let stt = state.settings().stt_config()?;
    let config = &state.0.config;
    let path = checked_path(&config.clips_dir, file_path).ok()?;
    let tools = dartclip_core::tools::ToolPaths::resolve(&config.data_dir).ok()?;
    let mut pipeline_config = PipelineConfig::new(tools, &config.clips_dir);
    pipeline_config.temp_root = Some(config.data_dir.join("work"));
    let transcript = Pipeline::new(pipeline_config)
        .with_stt(stt)
        .transcribe_clip(&path, language, &CancellationToken::new())
        .await
        .inspect_err(|err| eprintln!("Caption transcript for clip {id} failed: {err:#}"))
        .ok()
        .filter(|text| !text.is_empty())?;
    if let Err(err) = state.db().execute(
        "UPDATE clips SET transcript=?2 WHERE id=?1",
        params![id, transcript],
    ) {
        eprintln!("Failed to save transcript for clip {id}: {err}");
    }
    Some(transcript)
}

fn validate_caption_input(raw: &Value) -> ApiResult<()> {
    if !raw.is_object() {
        return Err(ApiError::bad("Expected an object"));
    }
    if !raw["language"].is_null() && !matches!(raw["language"].as_str(), Some("auto" | "id" | "en"))
    {
        return Err(ApiError::bad("Unknown caption language"));
    }
    if raw
        .get("clipGoal")
        .is_some_and(|value| ClipGoal::from_value(value).is_none())
    {
        return Err(ApiError::bad("Unknown clip goal"));
    }
    if raw
        .get("shareSaveAction")
        .is_some_and(|value| ShareSaveAction::from_value(value).is_none())
    {
        return Err(ApiError::bad("Unknown share or save action"));
    }
    if raw.get("workspaceId").is_some_and(|value| {
        !value.as_str().is_some_and(|id| {
            id.len() == 36
                && uuid::Uuid::parse_str(id).is_ok_and(|uuid| {
                    uuid.get_version_num() == 4 && uuid.get_variant() == uuid::Variant::RFC4122
                })
        })
    }) {
        return Err(ApiError::bad("Invalid workspaceId"));
    }
    Ok(())
}

fn byte_range(raw: &str, size: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = raw.strip_prefix("bytes=")?.trim();
    if spec.contains(',') {
        return None;
    }
    let (start, end) = match spec.split_once('-') {
        Some(v) => v,
        None => return Some(Err(())),
    };
    Some((|| {
        let last = size.checked_sub(1).ok_or(())?;
        if start.is_empty() {
            let n: u64 = end.parse().map_err(|_| ())?;
            if n == 0 {
                return Err(());
            }
            return Ok((size.saturating_sub(n), last));
        }
        let start: u64 = start.parse().map_err(|_| ())?;
        let end = if end.is_empty() {
            last
        } else {
            end.parse::<u64>().map_err(|_| ())?.min(last)
        };
        if start > end {
            return Err(());
        }
        Ok((start, end))
    })())
}

pub(crate) async fn serve(
    root: &Path,
    path: &str,
    mime: &str,
    headers: &HeaderMap,
    attachment: Option<&str>,
) -> ApiResult<Response> {
    let path = checked_path(root, path)?;
    let mut file = tokio::fs::File::open(path).await?;
    let size = file.metadata().await?.len();
    let mut response = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "private, no-cache")
        .header(header::CONTENT_TYPE, mime)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if let Some(name) = attachment {
        response = response.header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{name}\""),
        );
    }
    let (start, len) = match headers
        .get(header::RANGE)
        .and_then(|h| h.to_str().ok())
        .and_then(|raw| byte_range(raw, size))
    {
        None => (0, size),
        Some(Ok((start, end))) => {
            response = response
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
            (start, end - start + 1)
        }
        Some(Err(())) => {
            return Ok(response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .header(header::CONTENT_LENGTH, 0)
                .body(Body::empty())
                .map_err(anyhow::Error::from)?)
        }
    };
    if start != 0 {
        file.seek(std::io::SeekFrom::Start(start)).await?;
    }
    Ok(response
        .header(header::CONTENT_LENGTH, len)
        .body(Body::from_stream(ReaderStream::new(file.take(len))))
        .map_err(anyhow::Error::from)?)
}
