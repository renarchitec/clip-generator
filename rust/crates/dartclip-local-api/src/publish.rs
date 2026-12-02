use super::*;
use axum::extract::{DefaultBodyLimit, Multipart, Path as Param};
use rusqlite::{params, OptionalExtension};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const STOPPED: &str = "The upload stopped because DartClip closed. Retry it from the clip.";
const INSTAGRAM_DESKTOP: &str =
    "Desktop Instagram publish needs the Unified Login config id in Settings. Instagram cannot fetch a video from this computer.";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/clips/{id}/publish", post(publish_clip))
        .route("/api/clips/{id}/publications", get(list_publications))
        .route("/api/clips/{id}/publications/refresh-metrics", post(refresh_clip))
        .route(
            "/api/clips/{id}/cover",
            post(upload_cover).layer(DefaultBodyLimit::max(2 * 1024 * 1024 + 64 * 1024)),
        )
        .route("/api/publications/refresh-metrics", post(refresh_bulk))
        .route("/api/jobs/{id}/schedule-publish", post(schedule))
        .route("/api/publications/{id}/cancel", post(cancel))
        .route("/api/publications/{id}/retry", post(retry_publication))
}

/// Publish runs beside the render queue because that queue only carries clip jobs.
pub(crate) fn spawn(state: &AppState) {
    let state = state.clone();
    tokio::spawn(async move {
        let _ = state.db().execute(
            "UPDATE publications SET status='failed', error=?1, updated_at=?2 WHERE status='uploading'",
            params![STOPPED, now()],
        );
        let stop = state.0.stop.clone();
        loop {
            tokio::select! {
                _ = stop.cancelled() => break,
                _ = tokio::time::sleep(std::time::Duration::from_secs(2)) => {
                    let _ = tick(&state).await;
                }
            }
        }
    });
}

async fn tick(state: &AppState) -> ApiResult<()> {
    if let Some(id) = next_processing(state)? {
        if let Err(error) = check_one(state, &id).await {
            mark_failed(state, &id, &error);
        }
        return Ok(());
    }
    if let Some(id) = claim_upload(state)? {
        if let Err(error) = upload_one(state, &id).await {
            mark_failed(state, &id, &error);
        }
    }
    Ok(())
}

fn next_processing(state: &AppState) -> ApiResult<Option<String>> {
    let db = state.db();
    let mut stmt = db.prepare("SELECT id, platform, updated_at FROM publications WHERE status='processing' ORDER BY updated_at LIMIT 8")?;
    let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))?;
    for row in rows {
        let (id, platform, updated) = row?;
        let delay = if platform == "youtube" { 15 } else { 5 };
        let due = chrono::DateTime::parse_from_rfc3339(&updated)
            .map(|time| chrono::Utc::now().signed_duration_since(time).num_seconds() >= delay)
            .unwrap_or(true);
        if due {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

fn claim_upload(state: &AppState) -> ApiResult<Option<String>> {
    let stamp = now();
    let db = state.db();
    let id: Option<String> = db
        .query_row(
            "UPDATE publications SET status='uploading', updated_at=?1, attempts=attempts+1 WHERE id=(SELECT id FROM publications WHERE status='queued' OR (status='scheduled' AND scheduled_at<=?1) ORDER BY created_at LIMIT 1) AND status IN ('queued','scheduled') RETURNING id",
            [&stamp],
            |row| row.get(0),
        )
        .optional()?;
    Ok(id)
}

fn mark_failed(state: &AppState, id: &str, error: &str) {
    let _ = state.db().execute(
        "UPDATE publications SET status='failed', error=?1, updated_at=?2 WHERE id=?3 AND status IN ('uploading','processing')",
        params![error, now(), id],
    );
}

async fn upload_one(state: &AppState, id: &str) -> Result<(), String> {
    let row = load(state, id).map_err(|error| error.1)?;
    let token = social::access_token(state, row.account_id.as_deref().unwrap_or_default())
        .await
        .map_err(|error| if error.1.is_empty() { social::NOT_CONFIGURED.into() } else { error.1 })?;
    let path = media::checked_path(&state.0.config.clips_dir, &row.file_path).map_err(|_| "The clip file is missing.".to_owned())?;
    let size = std::fs::metadata(&path).map_err(|_| "The clip file is missing.".to_owned())?.len();
    if size == 0 {
        return Err("The clip file is empty.".into());
    }
    match row.platform.as_str() {
        "youtube" => {
            let video_id = youtube_upload(&token, &row, &path, size).await?;
            if let Some(cover) = row.cover_path.clone() {
                if let Err(error) = youtube_thumbnail(&token, &video_id, &state.0.config.clips_dir, &cover).await {
                    set_option(state, id, "coverError", &error);
                }
            }
            finish_upload(state, id, &video_id, &format!("https://youtube.com/shorts/{video_id}"), "processing")?;
        }
        "tiktok" => {
            let publish_id = tiktok_upload(&token, &row, &path, size).await?;
            finish_upload(state, id, &publish_id, "", "processing")?;
        }
        "instagram" => {
            if !token.starts_with("EAA") {
                return Err(INSTAGRAM_DESKTOP.into());
            }
            let ig_user = social::account_external_id(state, row.account_id.as_deref().unwrap_or_default()).map_err(|_| INSTAGRAM_DESKTOP.to_owned())?;
            let container = instagram_upload(&token, &ig_user, &row, &path, size).await?;
            finish_upload(state, id, &container, "", "processing")?;
        }
        _ => return Err("platform_unavailable".into()),
    }
    Ok(())
}

async fn check_one(state: &AppState, id: &str) -> Result<(), String> {
    let row = load(state, id).map_err(|error| error.1)?;
    let token = social::access_token(state, row.account_id.as_deref().unwrap_or_default()).await.map_err(|error| error.1)?;
    let checks = row.checks + 1;
    match row.platform.as_str() {
        "youtube" => match youtube_status(&token, row.external_id.as_deref().unwrap_or_default()).await? {
            Poll::Published => mark_published(state, id, row.external_url.as_deref())?,
            Poll::Failed(reason) => return Err(reason),
            Poll::Pending => {
                if checks >= 80 && row.external_id.is_some() {
                    mark_published(state, id, row.external_url.as_deref())?;
                } else {
                    bump_check(state, id, checks)?;
                }
            }
        },
        "tiktok" => {
            let data = social::tiktok_post("/v2/post/publish/status/fetch/", &token, json!({"publish_id": row.external_id})).await?;
            let status = data["status"].as_str().unwrap_or("");
            if status == "FAILED" {
                return Err(data["fail_reason"].as_str().unwrap_or("TikTok publishing failed").to_owned());
            }
            if status == "PUBLISH_COMPLETE" || (status == "SEND_TO_USER_INBOX" && row.mode == "inbox") {
                mark_published(state, id, None)?;
            } else if checks >= 120 {
                return Err("TikTok is still processing this video. Retry it from the clip.".into());
            } else {
                bump_check(state, id, checks)?;
            }
        }
        "instagram" => {
            let container = row.external_id.clone().unwrap_or_default();
            let status = instagram_container_status(&token, &container).await?;
            if status == "ERROR" || status == "EXPIRED" {
                return Err("Instagram could not process the video.".into());
            }
            if status == "FINISHED" || status == "PUBLISHED" {
                let ig_user = social::account_external_id(state, row.account_id.as_deref().unwrap_or_default()).map_err(|error| error.1)?;
                let media = instagram_publish(&token, &ig_user, &container).await?;
                let permalink = instagram_permalink(&token, &media).await.ok();
                let db = state.db();
                db.execute(
                    "UPDATE publications SET status='published', external_id=?1, external_url=?2, progress=100, published_at=?3, updated_at=?3, error=NULL WHERE id=?4",
                    params![media, permalink, now(), id],
                ).map_err(|error| error.to_string())?;
            } else if checks >= 120 {
                return Err("Instagram is still processing this video. Retry it from the clip.".into());
            } else {
                bump_check(state, id, checks)?;
            }
        }
        _ => return Err("platform_unavailable".into()),
    }
    Ok(())
}

enum Poll {
    Published,
    Pending,
    Failed(String),
}

fn finish_upload(state: &AppState, id: &str, external_id: &str, external_url: &str, status: &str) -> Result<(), String> {
    let url = if external_url.is_empty() { None } else { Some(external_url) };
    state
        .db()
        .execute(
            "UPDATE publications SET status=?1, external_id=?2, external_url=?3, progress=100, updated_at=?4 WHERE id=?5",
            params![status, external_id, url, now(), id],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn mark_published(state: &AppState, id: &str, url: Option<&str>) -> Result<(), String> {
    state
        .db()
        .execute(
            "UPDATE publications SET status='published', external_url=COALESCE(?1, external_url), progress=100, published_at=?2, updated_at=?2, error=NULL WHERE id=?3",
            params![url, now(), id],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn bump_check(state: &AppState, id: &str, checks: i64) -> Result<(), String> {
    state
        .db()
        .execute("UPDATE publications SET checks=?1, updated_at=?2 WHERE id=?3", params![checks, now(), id])
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn set_option(state: &AppState, id: &str, key: &str, value: &str) {
    if let Ok(row) = load(state, id) {
        let mut options = row.options;
        options[key] = json!(value);
        let _ = state.db().execute(
            "UPDATE publications SET options_json=?1 WHERE id=?2",
            params![options.to_string(), id],
        );
    }
}

struct Row {
    account_id: Option<String>,
    platform: String,
    mode: String,
    title: String,
    caption: String,
    privacy: String,
    options: Value,
    made_for_kids: bool,
    external_id: Option<String>,
    external_url: Option<String>,
    checks: i64,
    file_path: String,
    cover_path: Option<String>,
}

fn load(state: &AppState, id: &str) -> ApiResult<Row> {
    let db = state.db();
    db.query_row(
        "SELECT p.social_account_id, p.platform, p.mode, p.title, p.caption, p.privacy, p.options_json, p.made_for_kids, p.external_id, p.external_url, p.checks, c.file_path FROM publications p JOIN clips c ON c.id=p.clip_id WHERE p.id=?",
        [id],
        |row| {
            let options = row.get::<_, Option<String>>(6)?.and_then(|value| serde_json::from_str(&value).ok()).unwrap_or_else(|| json!({}));
            let cover = options.get("coverPath").and_then(Value::as_str).map(str::to_owned);
            Ok(Row {
                account_id: row.get(0)?,
                platform: row.get(1)?,
                mode: row.get(2)?,
                title: row.get(3)?,
                caption: row.get(4)?,
                privacy: row.get(5)?,
                options,
                made_for_kids: row.get::<_, i64>(7)? != 0,
                external_id: row.get(8)?,
                external_url: row.get(9)?,
                checks: row.get(10)?,
                file_path: row.get(11)?,
                cover_path: cover,
            })
        },
    )
    .map_err(ApiError::from)
}

async fn youtube_upload(token: &str, row: &Row, path: &std::path::Path, size: u64) -> Result<String, String> {
    let response = social::http()
        .post("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json; charset=UTF-8")
        .header("x-upload-content-type", "video/mp4")
        .header("x-upload-content-length", size.to_string())
        .json(&json!({
            "snippet": {"title": row.title, "description": row.caption, "categoryId": "22"},
            "status": {"privacyStatus": row.privacy, "selfDeclaredMadeForKids": row.made_for_kids}
        }))
        .send()
        .await
        .map_err(|_| "Could not reach YouTube, retry later".to_owned())?;
    if !response.status().is_success() {
        return Err("YouTube rejected the upload.".into());
    }
    let Some(session) = response.headers().get("location").and_then(|value| value.to_str().ok()).map(str::to_owned) else {
        return Err("YouTube did not return an upload session".into());
    };
    let mut offset = 0u64;
    let mut retries = 0u32;
    loop {
        let end = (offset + 8 * 1024 * 1024).min(size).saturating_sub(1);
        let bytes = read_range(path, offset, end).await.map_err(|_| "The clip file is missing.".to_owned())?;
        let response = social::http()
            .put(&session)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "video/mp4")
            .header("content-length", bytes.len().to_string())
            .header("content-range", format!("bytes {offset}-{end}/{size}"))
            .body(bytes)
            .send()
            .await;
        let response = match response {
            Ok(response) => response,
            Err(_) if retries < 5 => {
                retries += 1;
                tokio::time::sleep(std::time::Duration::from_secs(1 << retries.min(4))).await;
                continue;
            }
            Err(_) => return Err("Could not reach YouTube, retry later".into()),
        };
        if response.status().as_u16() == 308 {
            let next = response
                .headers()
                .get("range")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.rsplit('-').next())
                .and_then(|value| value.parse::<u64>().ok())
                .map(|last| last + 1)
                .unwrap_or(offset);
            if next > offset {
                offset = next;
                retries = 0;
            } else {
                retries += 1;
                if retries > 5 {
                    return Err("YouTube stopped accepting the upload, retry later".into());
                }
            }
            continue;
        }
        if response.status().is_success() {
            let body: Value = response.json().await.unwrap_or(Value::Null);
            return body["id"].as_str().map(str::to_owned).ok_or_else(|| "YouTube did not return a video id".into());
        }
        if retries < 5 && response.status().is_server_error() {
            retries += 1;
            continue;
        }
        return Err("YouTube rejected the upload.".into());
    }
}

async fn youtube_thumbnail(token: &str, video_id: &str, root: &std::path::Path, cover: &str) -> Result<(), String> {
    let path = media::checked_path(root, cover).map_err(|_| "Cover thumbnail file is missing".to_owned())?;
    let bytes = tokio::fs::read(&path).await.map_err(|_| "Cover thumbnail file is missing".to_owned())?;
    let mime = image_mime(&bytes).ok_or_else(|| "Invalid cover thumbnail image".to_owned())?;
    let response = social::http()
        .post(format!("https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId={video_id}&uploadType=media"))
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", mime)
        .body(bytes)
        .send()
        .await
        .map_err(|_| "Could not reach YouTube, retry later".to_owned())?;
    if response.status().is_success() { Ok(()) } else { Err("YouTube rejected the cover thumbnail.".into()) }
}

async fn youtube_status(token: &str, video_id: &str) -> Result<Poll, String> {
    if video_id.is_empty() {
        return Err("YouTube did not return a video id".into());
    }
    let response = social::http()
        .get(format!("https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails&id={video_id}"))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .map_err(|_| "Could not reach YouTube, retry later".to_owned())?;
    if !response.status().is_success() {
        return Err("Could not reach YouTube, retry later".into());
    }
    let body: Value = response.json().await.map_err(|_| "YouTube returned an unexpected response".to_owned())?;
    let item = &body["items"][0];
    let upload = item["status"]["uploadStatus"].as_str().unwrap_or("");
    let processing = item["processingDetails"]["processingStatus"].as_str().unwrap_or("");
    Ok(match upload {
        "failed" | "rejected" | "deleted" => Poll::Failed(format!("YouTube processing failed ({upload})")),
        "processed" => Poll::Published,
        "uploaded" if processing != "processing" && processing != "failed" && processing != "terminated" => Poll::Published,
        _ if processing == "failed" || processing == "terminated" => Poll::Failed("YouTube processing failed".into()),
        _ if processing == "succeeded" => Poll::Published,
        _ => Poll::Pending,
    })
}

async fn tiktok_upload(token: &str, row: &Row, path: &std::path::Path, size: u64) -> Result<String, String> {
    let (chunk, count) = plan_tiktok_chunks(size).ok_or_else(|| "Clip is too large for TikTok upload".to_owned())?;
    let source = json!({"source": "FILE_UPLOAD", "video_size": size, "chunk_size": chunk, "total_chunk_count": count});
    let init = if row.mode == "inbox" {
        social::tiktok_post("/v2/post/publish/inbox/video/init/", token, json!({"source_info": source})).await?
    } else {
        let options = &row.options["tiktok"];
        let mut post = json!({
            "title": if row.caption.is_empty() { &row.title } else { &row.caption },
            "privacy_level": row.privacy,
            "disable_comment": options["disableComment"].as_bool().unwrap_or(false),
            "disable_duet": options["disableDuet"].as_bool().unwrap_or(false),
            "disable_stitch": options["disableStitch"].as_bool().unwrap_or(false),
            "brand_content_toggle": options["brandContent"].as_bool().unwrap_or(false),
            "brand_organic_toggle": options["brandOrganic"].as_bool().unwrap_or(false),
        });
        if let Some(ms) = row.options["coverTimestampMs"].as_i64() {
            post["video_cover_timestamp_ms"] = json!(ms);
        }
        social::tiktok_post("/v2/post/publish/video/init/", token, json!({"post_info": post, "source_info": source})).await?
    };
    let upload_url = init["upload_url"].as_str().ok_or_else(|| "TikTok did not return an upload session".to_owned())?;
    let publish_id = init["publish_id"].as_str().ok_or_else(|| "TikTok did not return an upload session".to_owned())?.to_owned();
    for index in 0..count {
        let start = index * chunk;
        let end = if index + 1 == count { size - 1 } else { start + chunk - 1 };
        let bytes = read_range(path, start, end).await.map_err(|_| "The clip file is missing.".to_owned())?;
        let response = social::http()
            .put(upload_url)
            .header("content-type", "video/mp4")
            .header("content-length", bytes.len().to_string())
            .header("content-range", format!("bytes {start}-{end}/{size}"))
            .body(bytes)
            .send()
            .await
            .map_err(|_| "Network error while uploading to TikTok".to_owned())?;
        if !response.status().is_success() {
            return Err("TikTok rejected an upload chunk".into());
        }
    }
    Ok(publish_id)
}

fn plan_tiktok_chunks(size: u64) -> Option<(u64, u64)> {
    const MIB: u64 = 1024 * 1024;
    const MAX: u64 = 64 * MIB;
    const DEFAULT: u64 = 10 * MIB;
    const MAX_LAST: u64 = 128 * MIB;
    if size == 0 {
        return None;
    }
    if size <= DEFAULT {
        return (size <= MAX).then_some((size, 1));
    }
    let count = size / DEFAULT;
    if count > 1000 {
        return None;
    }
    if count <= 1 {
        return (size <= MAX).then_some((size, 1));
    }
    let last = size - DEFAULT * (count - 1);
    (last <= MAX_LAST).then_some((DEFAULT, count))
}

async fn instagram_upload(token: &str, ig_user: &str, row: &Row, path: &std::path::Path, size: u64) -> Result<String, String> {
    let response = social::http()
        .post(format!("https://graph.facebook.com/v27.0/{ig_user}/media"))
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/x-www-form-urlencoded")
        .body(format!("media_type=REELS&upload_type=resumable&caption={}", urlencoding_encode(&row.caption)))
        .send()
        .await
        .map_err(|_| "Could not reach Instagram, retry later".to_owned())?;
    let body: Value = response.json().await.unwrap_or(Value::Null);
    let container = body["id"].as_str().ok_or_else(|| "Instagram did not return a media container".to_owned())?;
    let uri = body["uri"].as_str().unwrap_or("").to_owned();
    let target = if uri.is_empty() {
        format!("https://rupload.facebook.com/ig-api-upload/v27.0/{container}")
    } else {
        uri
    };
    let file = tokio::fs::File::open(path).await.map_err(|_| "The clip file is missing.".to_owned())?;
    let uploaded = social::http()
        .post(target)
        .header("authorization", format!("OAuth {token}"))
        .header("offset", "0")
        .header("file_size", size.to_string())
        .header("content-length", size.to_string())
        .header("content-type", "application/octet-stream")
        .body(reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::new(file)))
        .send()
        .await
        .map_err(|_| "Could not reach Instagram, retry later".to_owned())?;
    if !uploaded.status().is_success() {
        return Err("Instagram rejected the video upload.".into());
    }
    Ok(container.to_owned())
}

async fn instagram_container_status(token: &str, container: &str) -> Result<String, String> {
    let response = social::http()
        .get(format!("https://graph.facebook.com/v27.0/{container}?fields=status_code"))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .map_err(|_| "Could not reach Instagram, retry later".to_owned())?;
    let body: Value = response.json().await.unwrap_or(Value::Null);
    Ok(body["status_code"].as_str().unwrap_or("IN_PROGRESS").to_owned())
}

async fn instagram_publish(token: &str, ig_user: &str, container: &str) -> Result<String, String> {
    let response = social::http()
        .post(format!("https://graph.facebook.com/v27.0/{ig_user}/media_publish"))
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/x-www-form-urlencoded")
        .body(format!("creation_id={}", urlencoding_encode(container)))
        .send()
        .await
        .map_err(|_| "Could not reach Instagram, retry later".to_owned())?;
    let body: Value = response.json().await.unwrap_or(Value::Null);
    body["id"].as_str().filter(|id| !id.is_empty()).map(str::to_owned).ok_or_else(|| "Instagram did not publish the reel.".into())
}

async fn instagram_permalink(token: &str, media: &str) -> Result<String, String> {
    let response = social::http()
        .get(format!("https://graph.facebook.com/v27.0/{media}?fields=permalink"))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .map_err(|_| "Could not reach Instagram, retry later".to_owned())?;
    let body: Value = response.json().await.unwrap_or(Value::Null);
    body["permalink"].as_str().map(str::to_owned).ok_or_else(|| "permalink".into())
}

fn urlencoding_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

async fn read_range(path: &std::path::Path, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
    let mut file = tokio::fs::File::open(path).await?;
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let len = usize::try_from(end - start + 1).map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    let mut bytes = vec![0u8; len];
    file.read_exact(&mut bytes).await?;
    Ok(bytes)
}

async fn publish_clip(State(state): State<AppState>, Param(clip_id): Param<String>, Json(body): Json<Value>) -> ApiResult<(StatusCode, Json<Value>)> {
    ensure_clip(&state, &clip_id)?;
    let targets = body["targets"].as_array().cloned().unwrap_or_default();
    if targets.is_empty() || targets.len() > 5 {
        return Err(ApiError::bad("targets wajib berisi minimal 1 akun."));
    }
    let mut seen = std::collections::HashSet::new();
    let mut created = Vec::new();
    for target in &targets {
        let account_id = target["accountId"].as_str().unwrap_or("");
        if account_id.is_empty() || !seen.insert(account_id.to_owned()) {
            return Err(ApiError::bad("accountId tidak boleh duplikat."));
        }
        let account = account(&state, account_id)?;
        validate_target(&account.platform, target)?;
        if active(&state, &clip_id, account_id)? {
            return Err(ApiError::conflict("publication_in_progress"));
        }
        let scheduled = schedule_of(target.get("scheduledAt").and_then(Value::as_str).or(body["scheduledAt"].as_str()))?;
        let id = insert_publication(&state, &clip_id, &account, target, scheduled.as_deref(), body.get("coverTimestampMs"), body.get("coverId"))?;
        created.push(publication_json(&state, &id)?);
    }
    Ok((StatusCode::CREATED, Json(json!(created))))
}

async fn list_publications(State(state): State<AppState>, Param(clip_id): Param<String>) -> ApiResult<Json<Value>> {
    ensure_clip(&state, &clip_id)?;
    let db = state.db();
    let mut stmt = db.prepare("SELECT id FROM publications WHERE clip_id=? ORDER BY created_at DESC")?;
    let ids = stmt.query_map([&clip_id], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    drop(stmt);
    drop(db);
    let mut items = Vec::new();
    for id in ids {
        items.push(publication_json(&state, &id)?);
    }
    Ok(Json(json!(items)))
}

async fn refresh_clip(State(state): State<AppState>, Param(clip_id): Param<String>) -> ApiResult<Json<Value>> {
    let publications = list_publications(State(state), Param(clip_id)).await?;
    Ok(Json(json!({"publications": publications.0, "refreshed": 0, "skipped": 0, "nextAllowedAt": null})))
}

async fn refresh_bulk() -> Json<Value> {
    Json(json!({"refreshed": 0, "skipped": 0, "nextAllowedAt": null}))
}

async fn upload_cover(
    State(state): State<AppState>,
    Param(clip_id): Param<String>,
    body: Result<Multipart, axum::extract::multipart::MultipartRejection>,
) -> ApiResult<Json<Value>> {
    ensure_clip(&state, &clip_id)?;
    let mut multipart = body.map_err(ApiError::bad)?;
    let mut bytes = None;
    while let Some(field) = multipart.next_field().await.map_err(ApiError::bad)? {
        if field.name() == Some("file") && bytes.is_none() {
            let data = field.bytes().await.map_err(ApiError::bad)?;
            if data.len() > 2 * 1024 * 1024 {
                return Err(ApiError::bad("Cover image is too large."));
            }
            bytes = Some(data);
        }
    }
    let Some(bytes) = bytes else {
        return Err(ApiError::bad("Cover image is required."));
    };
    let ext = image_ext(&bytes).ok_or_else(|| ApiError::bad("Invalid cover thumbnail image"))?;
    let cover_id = format!("{}.{}", id(), ext);
    let directory = state.0.config.clips_dir.join("covers");
    std::fs::create_dir_all(&directory)?;
    std::fs::write(directory.join(&cover_id), &bytes)?;
    Ok(Json(json!({"coverId": cover_id})))
}

async fn cancel(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<Json<Value>> {
    let changed = state.db().execute(
        "UPDATE publications SET status='cancelled', error=NULL, updated_at=?1 WHERE id=?2 AND status IN ('scheduled','queued')",
        params![now(), id],
    )?;
    if changed == 0 {
        let exists = state.db().query_row("SELECT 1 FROM publications WHERE id=?", [&id], |_| Ok(())).optional()?.is_some();
        return Err(if exists { ApiError::bad("publication_not_cancellable") } else { ApiError::missing() });
    }
    Ok(Json(publication_json(&state, &id)?))
}

async fn retry_publication(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<Json<Value>> {
    let (clip_id, account_id, status): (String, Option<String>, String) = state.db().query_row(
        "SELECT clip_id, social_account_id, status FROM publications WHERE id=?",
        [&id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if !matches!(status.as_str(), "failed" | "cancelled") {
        return Err(ApiError::bad("Hanya publikasi failed atau cancelled yang bisa diulang."));
    }
    let Some(account_id) = account_id else {
        return Err(ApiError::bad("social_account_disconnected"));
    };
    if active(&state, &clip_id, &account_id)? {
        return Err(ApiError::conflict("publication_in_progress"));
    }
    state.db().execute(
        "UPDATE publications SET status='queued', error=NULL, progress=0, attempts=0, checks=0, updated_at=?1 WHERE id=?2",
        params![now(), id],
    )?;
    Ok(Json(publication_json(&state, &id)?))
}

async fn schedule(State(state): State<AppState>, Param(job_id): Param<String>, Json(body): Json<Value>) -> ApiResult<(StatusCode, Json<Value>)> {
    let hours = body["intervalHours"].as_f64().filter(|hours| (0.5..=168.0).contains(hours)).ok_or_else(|| ApiError::bad("intervalHours must be between 0.5 and 168."))?;
    let account_ids = body["accountIds"].as_array().cloned().unwrap_or_default();
    if account_ids.is_empty() || account_ids.len() > 5 {
        return Err(ApiError::bad("accountIds wajib berisi 1 sampai 5 akun."));
    }
    let requested = body["clipIds"].as_array().map(|ids| ids.iter().filter_map(|id| id.as_str().map(str::to_owned)).take(20).collect::<Vec<_>>());
    let db = state.db();
    let mut stmt = db.prepare("SELECT id, title, caption, hashtags_json, platform_captions_json FROM clips WHERE job_id=? ORDER BY viral_score DESC, created_at ASC")?;
    let clips = stmt.query_map([&job_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, String>(3)?, row.get::<_, Option<String>>(4)?))
    })?.collect::<Result<Vec<_>, _>>()?;
    drop(stmt);
    drop(db);
    if clips.is_empty() && state.db().query_row("SELECT 1 FROM jobs WHERE id=?", [&job_id], |_| Ok(())).optional()?.is_none() {
        return Err(ApiError::missing());
    }
    let clips: Vec<_> = if let Some(ids) = &requested {
        ids.iter().filter_map(|id| clips.iter().find(|clip| &clip.0 == id).cloned()).collect()
    } else {
        clips
    };
    let accounts: Vec<_> = account_ids.iter().filter_map(|id| id.as_str()).map(|id| account(&state, id)).collect::<ApiResult<_>>()?;
    let start = schedule_of(body["startAt"].as_str())?.unwrap_or_else(now);
    let mut scheduled = Vec::new();
    let mut skipped = Vec::new();
    for (index, clip) in clips.iter().enumerate() {
        let when = chrono::DateTime::parse_from_rfc3339(&start).ok().and_then(|time| {
            time.checked_add_signed(chrono::Duration::milliseconds((index as f64 * hours * 3_600_000.0).round() as i64))
        });
        let slot = when.map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).unwrap_or_else(now);
        let scheduled_at = schedule_of(Some(slot.as_str()))?.or(Some(slot));
        for account in &accounts {
            if blocked(&state, &clip.0, &account.id)? {
                skipped.push(json!({"clipId": clip.0, "accountId": account.id, "reason": "already_published_or_scheduled"}));
                continue;
            }
            let caption = clip.2.clone().unwrap_or_default();
            let hashtags = serde_json::from_str::<Vec<String>>(&clip.3).unwrap_or_default();
            let mut text = caption;
            if !hashtags.is_empty() {
                if !text.is_empty() { text.push_str("\n\n"); }
                text.push_str(&hashtags.iter().map(|tag| if tag.starts_with('#') { tag.clone() } else { format!("#{tag}") }).collect::<Vec<_>>().join(" "));
            }
            let privacy = if account.platform == "youtube" { body["privacy"].as_str().unwrap_or("private") } else { "inbox" };
            let mode = if account.platform == "tiktok" && body["tiktokMode"].as_str() == Some("direct") { "direct" } else if account.platform == "tiktok" { "inbox" } else { "direct" };
            let target = json!({
                "title": clip.1,
                "caption": text,
                "privacy": privacy,
                "madeForKids": body["madeForKids"].as_bool().unwrap_or(false),
                "mode": mode,
                "tiktok": body["tiktok"],
            });
            let id = insert_publication(&state, &clip.0, account, &target, scheduled_at.as_deref(), None, None)?;
            scheduled.push(publication_json(&state, &id)?);
        }
    }
    Ok((StatusCode::CREATED, Json(json!({"scheduled": scheduled, "skipped": skipped}))))
}

struct Account {
    id: String,
    platform: String,
    display_name: String,
    external_id: String,
}

fn account(state: &AppState, id: &str) -> ApiResult<Account> {
    state.db().query_row(
        "SELECT id, platform, display_name, external_id FROM social_accounts WHERE id=?",
        [id],
        |row| Ok(Account { id: row.get(0)?, platform: row.get(1)?, display_name: row.get(2)?, external_id: row.get(3)? }),
    ).map_err(|_| ApiError(StatusCode::NOT_FOUND, format!("Akun sosial {id} tidak ditemukan.")))
}

fn ensure_clip(state: &AppState, id: &str) -> ApiResult<()> {
    state.db().query_row("SELECT 1 FROM clips WHERE id=?", [id], |_| Ok(())).map_err(|_| ApiError(StatusCode::NOT_FOUND, format!("Clip {id} tidak ditemukan.")))
}

fn active(state: &AppState, clip_id: &str, account_id: &str) -> ApiResult<bool> {
    Ok(state.db().query_row(
        "SELECT 1 FROM publications WHERE clip_id=?1 AND social_account_id=?2 AND status IN ('scheduled','queued','uploading','processing')",
        params![clip_id, account_id],
        |_| Ok(()),
    ).optional()?.is_some())
}

fn blocked(state: &AppState, clip_id: &str, account_id: &str) -> ApiResult<bool> {
    Ok(state.db().query_row(
        "SELECT 1 FROM publications WHERE clip_id=?1 AND social_account_id=?2 AND status IN ('scheduled','queued','uploading','processing','published')",
        params![clip_id, account_id],
        |_| Ok(()),
    ).optional()?.is_some())
}

fn validate_target(platform: &str, target: &Value) -> ApiResult<()> {
    let caption = target["caption"].as_str().ok_or_else(|| ApiError::bad("caption wajib berupa teks."))?;
    match platform {
        "youtube" => {
            let title = target["title"].as_str().unwrap_or("").trim();
            if title.is_empty() || title.chars().count() > 100 || title.contains('<') || title.contains('>') {
                return Err(ApiError::bad("title YouTube wajib diisi, maksimal 100 karakter, tanpa < atau >."));
            }
            if !matches!(target["privacy"].as_str(), Some("public" | "unlisted" | "private")) {
                return Err(ApiError::bad("privacy harus public, unlisted, atau private."));
            }
            if caption.encode_utf16().count() > 5000 {
                return Err(ApiError::bad("caption terlalu panjang."));
            }
        }
        "tiktok" => {
            if caption.encode_utf16().count() > 2200 {
                return Err(ApiError::bad("caption TikTok maksimal 2200 karakter."));
            }
            if target["mode"].as_str() == Some("inbox") {
                return Ok(());
            }
            let level = target["tiktok"]["privacyLevel"].as_str().unwrap_or("");
            if level.is_empty() {
                return Err(ApiError::bad("tiktok wajib diisi untuk mode direct."));
            }
            if target["tiktok"]["brandContent"].as_bool() == Some(true) && level == "SELF_ONLY" {
                return Err(ApiError::bad("Konten bermerek (brandContent) tidak boleh berprivasi SELF_ONLY."));
            }
        }
        "instagram" => {
            if caption.encode_utf16().count() > 2200 {
                return Err(ApiError::bad("caption Instagram maksimal 2200 karakter."));
            }
        }
        _ => return Err(ApiError::bad("platform_unavailable")),
    }
    Ok(())
}

fn schedule_of(raw: Option<&str>) -> ApiResult<Option<String>> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let time = chrono::DateTime::parse_from_rfc3339(raw).map_err(|_| ApiError::bad("invalid_scheduled_at"))?;
    let offset = time.signed_duration_since(chrono::Utc::now()).num_milliseconds();
    if !(-60_000..=90 * 86_400_000).contains(&offset) {
        return Err(ApiError::bad("scheduled_at_out_of_range"));
    }
    if offset <= 15_000 {
        return Ok(None);
    }
    Ok(Some(time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)))
}

fn insert_publication(state: &AppState, clip_id: &str, account: &Account, target: &Value, scheduled: Option<&str>, cover_ms: Option<&Value>, cover_id: Option<&Value>) -> ApiResult<String> {
    let publication_id = id();
    let stamp = now();
    let mode = if account.platform == "tiktok" { target["mode"].as_str().unwrap_or("direct") } else { "direct" };
    let privacy = if account.platform == "instagram" {
        "public"
    } else if account.platform == "tiktok" {
        if mode == "inbox" { "inbox" } else { target["tiktok"]["privacyLevel"].as_str().unwrap_or("") }
    } else {
        target["privacy"].as_str().unwrap_or("private")
    };
    let mut options = json!({});
    if account.platform == "tiktok" && mode != "inbox" {
        options["tiktok"] = target["tiktok"].clone();
    }
    if let Some(ms) = cover_ms.and_then(Value::as_i64) {
        options["coverTimestampMs"] = json!(ms);
    }
    if let Some(cover_id) = cover_id.and_then(Value::as_str) {
        if cover_id.contains("..") || cover_id.contains('/') || cover_id.contains('\\') {
            return Err(ApiError::bad("Invalid cover."));
        }
        let relative = format!("covers/{cover_id}");
        media::checked_path(&state.0.config.clips_dir, &relative)?;
        options["coverPath"] = json!(relative);
    }
    let status = if scheduled.is_some() { "scheduled" } else { "queued" };
    state.db().execute(
        "INSERT INTO publications (id, clip_id, social_account_id, account_name, account_external_id, platform, mode, title, caption, privacy, options_json, made_for_kids, status, scheduled_at, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?15)",
        params![
            publication_id,
            clip_id,
            account.id,
            account.display_name,
            account.external_id,
            account.platform,
            mode,
            target["title"].as_str().unwrap_or(""),
            target["caption"].as_str().unwrap_or(""),
            privacy,
            options.to_string(),
            target["madeForKids"].as_bool().unwrap_or(false),
            status,
            scheduled,
            stamp,
        ],
    )?;
    Ok(publication_id)
}

fn publication_json(state: &AppState, id: &str) -> ApiResult<Value> {
    let db = state.db();
    db.query_row(
        "SELECT id, clip_id, platform, social_account_id, account_name, title, caption, privacy, mode, status, progress, external_id, external_url, error, created_at, updated_at, published_at, scheduled_at, options_json FROM publications WHERE id=?",
        [id],
        |row| {
            let options: Value = row.get::<_, Option<String>>(18)?.and_then(|value| serde_json::from_str(&value).ok()).unwrap_or_else(|| json!({}));
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "clipId": row.get::<_, String>(1)?,
                "platform": row.get::<_, String>(2)?,
                "accountId": row.get::<_, Option<String>>(3)?,
                "accountName": row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                "title": row.get::<_, String>(5)?,
                "caption": row.get::<_, String>(6)?,
                "privacy": row.get::<_, String>(7)?,
                "mode": row.get::<_, String>(8)?,
                "status": row.get::<_, String>(9)?,
                "progress": row.get::<_, i64>(10)?,
                "externalId": row.get::<_, Option<String>>(11)?,
                "externalUrl": row.get::<_, Option<String>>(12)?,
                "error": row.get::<_, Option<String>>(13)?,
                "createdAt": row.get::<_, String>(14)?,
                "updatedAt": row.get::<_, String>(15)?,
                "publishedAt": row.get::<_, Option<String>>(16)?,
                "scheduledAt": row.get::<_, Option<String>>(17)?,
                "viewCount": null,
                "likeCount": null,
                "commentCount": null,
                "metricsUpdatedAt": null,
                "metricsError": null,
                "coverTimestampMs": options.get("coverTimestampMs").cloned(),
                "coverError": options.get("coverError").cloned(),
            }))
        },
    )
    .map_err(ApiError::from)
}

fn image_ext(bytes: &[u8]) -> Option<&'static str> {
    image_mime(bytes).map(|mime| match mime {
        "image/png" => "png",
        "image/webp" => "webp",
        _ => "jpg",
    })
}

fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47]) {
        Some("image/png")
    } else if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}
