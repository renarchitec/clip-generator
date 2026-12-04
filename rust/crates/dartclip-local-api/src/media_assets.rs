use super::*;
use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit, Multipart, Path as Param},
    http::HeaderMap,
};
use dartclip_core::{
    models::{CaptureFrameRequest, FindMomentRequest, GenerateImageRequest, MediaSourceKind},
    tools::probe_media,
};
use rusqlite::{params, Connection, OptionalExtension, Row};
use std::{
    io::{Read, Write},
    net::IpAddr,
};

const MIB: usize = 1024 * 1024;
const UPLOAD_MAX: usize = 100 * MIB;
const IMAGE_MAX: usize = 15 * MIB;
const MEDIA_MAX: i64 = 50;
const DURATION_MAX: f64 = 3600.0;
const MAX_IMAGE_REDIRECTS: usize = 4;
const WIKIMEDIA_USER_AGENT: &str =
    "DartClip/1.0 (https://clipper.rencraft.site; contact@rencraft.site)";
const BROWSER_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/media",
            get(list)
                .post(upload)
                .layer(DefaultBodyLimit::max(UPLOAD_MAX + 64 * 1024)),
        )
        .route("/api/media/search-images", post(search_images))
        .route("/api/media/import-image", post(import_image))
        .route("/api/media/capture-frame", post(capture_frame))
        .route("/api/media/generate-image", post(generate_image))
        .route("/api/media/find-moment", post(find_moment))
        .route("/api/media/{id}/file", get(file))
        .route("/api/media/{id}", axum::routing::delete(remove))
}

#[derive(Clone)]
struct MediaAsset {
    id: String,
    name: String,
    path: String,
    mime: String,
    duration: f64,
    width: u32,
    height: u32,
    size: u64,
    created: String,
}

impl MediaAsset {
    fn read(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get("id")?,
            name: row.get("name")?,
            path: row.get("file_path")?,
            mime: row.get("mime_type")?,
            duration: row.get("duration_sec")?,
            width: row.get("width")?,
            height: row.get("height")?,
            size: row.get("size_bytes")?,
            created: row.get("created_at")?,
        })
    }

    fn view(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "mimeType": self.mime,
            "mediaType": if self.mime.starts_with("image/") { "image" } else { "video" },
            "durationSec": self.duration,
            "width": self.width,
            "height": self.height,
            "sizeBytes": self.size,
            "createdAt": self.created,
        })
    }
}

fn lookup(db: &Connection, id: &str) -> ApiResult<MediaAsset> {
    db.query_row(
        "SELECT * FROM media_assets WHERE id=?1",
        [id],
        MediaAsset::read,
    )
    .optional()?
    .ok_or_else(ApiError::missing)
}

async fn list(State(state): State<AppState>) -> ApiResult<Json<Vec<Value>>> {
    let db = state.db();
    let mut stmt = db.prepare("SELECT * FROM media_assets ORDER BY created_at DESC, rowid DESC")?;
    let rows = stmt
        .query_map([], MediaAsset::read)?
        .map(|row| row.map(|asset| asset.view()))
        .collect::<rusqlite::Result<_>>()?;
    Ok(Json(rows))
}

fn safe_name(raw: Option<&str>, fallback: &str) -> String {
    raw.map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(120)
        .collect()
}

fn image_info(path: &Path) -> ApiResult<Option<(&'static str, &'static str, u32, u32)>> {
    use image::ImageFormat::*;
    let mut prefix = [0; 32];
    let read = std::fs::File::open(path)?.read(&mut prefix)?;
    let (mime, ext, format) = match image::guess_format(&prefix[..read]) {
        Ok(Png) => ("image/png", "png", Png),
        Ok(Jpeg) => ("image/jpeg", "jpg", Jpeg),
        Ok(WebP) => ("image/webp", "webp", WebP),
        _ => return Ok(None),
    };
    let (width, height) = image::ImageReader::with_format(
        std::io::BufReader::new(std::fs::File::open(path)?),
        format,
    )
    .into_dimensions()
    .map_err(|_| ApiError::bad("Invalid image"))?;
    Ok(Some((mime, ext, width, height)))
}

fn video_format(path: &Path) -> ApiResult<(&'static str, &'static str)> {
    let mut bytes = [0; 4096];
    let read = std::fs::File::open(path)?.read(&mut bytes)?;
    let bytes = &bytes[..read];
    if bytes.starts_with(b"\x1a\x45\xdf\xa3") && bytes.windows(4).any(|window| window == b"webm") {
        return Ok(("video/webm", "webm"));
    }
    if bytes.get(4..8) == Some(b"ftyp") {
        return match bytes.get(8..12) {
            Some(b"qt  ") => Ok(("video/quicktime", "mov")),
            Some(
                b"isom" | b"iso2" | b"iso4" | b"iso5" | b"iso6" | b"mp41" | b"mp42" | b"avc1"
                | b"M4V " | b"dash" | b"MSNV",
            ) => Ok(("video/mp4", "mp4")),
            _ => Err(ApiError::bad("Unsupported video format")),
        };
    }
    Err(ApiError::bad(
        "Use a valid MP4, MOV, WebM, PNG, JPEG, or WebP file",
    ))
}

fn media_directory(root: &Path) -> ApiResult<PathBuf> {
    let directory = root.join("media");
    std::fs::create_dir_all(&directory)?;
    let canonical = directory.canonicalize()?;
    if canonical != directory || !canonical.starts_with(root) {
        return Err(ApiError::bad("Invalid media directory"));
    }
    Ok(directory)
}

fn insert_asset(
    state: &AppState,
    source: &Path,
    name: &str,
    mime: &str,
    ext: &str,
    duration: f64,
    width: u32,
    height: u32,
    size: u64,
) -> ApiResult<MediaAsset> {
    if size == 0 {
        return Err(ApiError::bad("Media file is empty"));
    }
    let root = &state.0.config.clips_dir;
    let directory = media_directory(root)?;
    let asset = MediaAsset {
        id: id(),
        name: safe_name(
            Some(name),
            if mime.starts_with("image/") {
                "Image"
            } else {
                "Video"
            },
        ),
        path: String::new(),
        mime: mime.into(),
        duration,
        width,
        height,
        size,
        created: now(),
    };
    let relative = format!("media/{}.{}", asset.id, ext);
    let destination = directory.join(format!("{}.{}", asset.id, ext));
    {
        let db = state.db();
        let count: i64 = db.query_row("SELECT count(*) FROM media_assets", [], |row| row.get(0))?;
        if count >= MEDIA_MAX {
            return Err(ApiError::bad("The media library is limited to 50 items"));
        }
    }
    if let Err(error) = std::fs::copy(source, &destination) {
        let _ = std::fs::remove_file(&destination);
        return Err(error.into());
    }
    let mut asset = asset;
    asset.path = relative;
    let db = state.db();
    let count: i64 = db.query_row("SELECT count(*) FROM media_assets", [], |row| row.get(0))?;
    if count >= MEDIA_MAX {
        let _ = std::fs::remove_file(&destination);
        return Err(ApiError::bad("The media library is limited to 50 items"));
    }
    if let Err(error) = db.execute(
        "INSERT INTO media_assets (id,name,file_path,mime_type,duration_sec,width,height,size_bytes,created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![asset.id, asset.name, asset.path, asset.mime, asset.duration, asset.width, asset.height, asset.size, asset.created],
    ) {
        let _ = std::fs::remove_file(destination);
        return Err(error.into());
    }
    Ok(asset)
}

async fn upload(
    State(state): State<AppState>,
    body: Result<Multipart, axum::extract::multipart::MultipartRejection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let directory = media_directory(&state.0.config.clips_dir)?;
    let mut multipart = body.map_err(ApiError::bad)?;
    let mut name = None;
    let mut original = String::new();
    let mut file = None;
    while let Some(mut field) = multipart.next_field().await.map_err(ApiError::bad)? {
        match field.name() {
            Some("name") if name.is_none() => {
                let value = field.text().await.map_err(ApiError::bad)?;
                if value.chars().count() > 120 {
                    return Err(ApiError::bad("Name is too long"));
                }
                name = Some(value);
            }
            Some("file") if file.is_none() => {
                original = field
                    .file_name()
                    .unwrap_or_default()
                    .rsplit(['/', '\\'])
                    .next()
                    .unwrap_or_default()
                    .to_owned();
                let mut temp = tempfile::NamedTempFile::new_in(&directory)?;
                let mut size = 0usize;
                while let Some(chunk) = field.chunk().await.map_err(ApiError::bad)? {
                    size = size.saturating_add(chunk.len());
                    if size > UPLOAD_MAX {
                        return Err(ApiError::bad("Media file exceeds the 100 MiB upload limit"));
                    }
                    temp.write_all(&chunk)?;
                }
                temp.flush()?;
                file = Some(temp);
            }
            _ => return Err(ApiError::bad("Expected one file and an optional name")),
        }
    }
    let temp = file.ok_or_else(|| ApiError::bad("Missing multipart file"))?;
    let size = temp.as_file().metadata()?.len();
    let fallback = Path::new(&original)
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("Media");
    let display_name = safe_name(name.as_deref(), fallback);
    let asset = if let Some((mime, ext, width, height)) = image_info(temp.path())? {
        if size > IMAGE_MAX as u64 {
            return Err(ApiError::bad("Image files are limited to 15 MiB"));
        }
        insert_asset(
            &state,
            temp.path(),
            &display_name,
            mime,
            ext,
            0.0,
            width,
            height,
            size,
        )?
    } else {
        let (mime, ext) = video_format(temp.path())?;
        let ffprobe = tools_api::find_tool(&state.0.config.data_dir, "ffprobe")
            .ok_or_else(|| ApiError::unavailable("Install FFmpeg and FFprobe to upload videos"))?;
        let info = probe_media(ffprobe, temp.path())
            .await
            .map_err(|_| ApiError::bad("Invalid video or unreadable media information"))?;
        if info.duration > DURATION_MAX {
            return Err(ApiError::bad("Video duration is limited to 60 minutes"));
        }
        insert_asset(
            &state,
            temp.path(),
            &display_name,
            mime,
            ext,
            info.duration,
            info.width,
            info.height,
            size,
        )?
    };
    Ok((StatusCode::CREATED, Json(asset.view())))
}

async fn file(
    State(state): State<AppState>,
    Param(id): Param<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let asset = lookup(&state.db(), &id)?;
    let mut response = media::serve(
        &state.0.config.clips_dir,
        &asset.path,
        &asset.mime,
        &headers,
        None,
    )
    .await?;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    Ok(response)
}

async fn remove(State(state): State<AppState>, Param(id): Param<String>) -> ApiResult<StatusCode> {
    let db = state.db();
    let asset = lookup(&db, &id)?;
    db.execute("DELETE FROM media_assets WHERE id=?1", [&id])?;
    media::remove_file(&state.0.config.clips_dir, &asset.path)?;
    Ok(StatusCode::NO_CONTENT)
}

fn body_text<'a>(raw: &'a Value, key: &str, max: usize) -> ApiResult<&'a str> {
    raw[key]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.chars().count() <= max)
        .ok_or_else(|| ApiError::bad(format!("{key} must be 1 to {max} characters")))
}

fn valid_aspect(raw: &Value) -> ApiResult<Option<String>> {
    match raw["aspectRatio"].as_str() {
        None if raw["aspectRatio"].is_null() => Ok(None),
        Some(value @ ("1:1" | "16:9" | "4:3")) => Ok(Some(value.into())),
        _ => Err(ApiError::bad("aspectRatio must be 1:1, 16:9, or 4:3")),
    }
}

fn action_source(db: &Connection, raw: &Value) -> ApiResult<(MediaSourceKind, String, f64)> {
    let kind = raw["kind"].as_str().unwrap_or("url");
    let source = json!({
        "kind": kind,
        "url": raw["url"],
        "mediaId": raw["mediaId"],
        "clipId": raw["clipId"],
    });
    let (url, resolved) = jobs::resolve_primary(db, &raw["url"], &source)?;
    match kind {
        "url" => Ok((MediaSourceKind::Url, url, f64::INFINITY)),
        "upload" => Ok((
            MediaSourceKind::Upload,
            resolved["filePath"]
                .as_str()
                .ok_or_else(ApiError::missing)?
                .into(),
            resolved["durationSec"].as_f64().unwrap_or_default(),
        )),
        "clip" => Ok((
            MediaSourceKind::Clip,
            resolved["filePath"]
                .as_str()
                .ok_or_else(ApiError::missing)?
                .into(),
            resolved["durationSec"].as_f64().unwrap_or_default(),
        )),
        _ => Err(ApiError::bad("Invalid media source type")),
    }
}

fn action_output(
    state: &AppState,
    extension: &str,
) -> ApiResult<(tempfile::TempDir, String, PathBuf)> {
    let parent = state.0.config.clips_dir.join(".tmp-media");
    std::fs::create_dir_all(&parent)?;
    if parent.canonicalize()? != parent {
        return Err(ApiError::bad("Invalid temporary media directory"));
    }
    let directory = tempfile::Builder::new()
        .prefix("action-")
        .tempdir_in(&parent)?;
    let request_id = directory
        .path()
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| ApiError::bad("Invalid temporary media directory"))?
        .to_owned();
    let filename = format!("output.{extension}");
    let output = directory.path().join(&filename);
    Ok((
        directory,
        format!(".tmp-media/{request_id}/{filename}"),
        output,
    ))
}

async fn generate_image(
    State(state): State<AppState>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    let prompt = body_text(&raw, "prompt", 2000)?.to_owned();
    let aspect_ratio = valid_aspect(&raw)?;
    let image_model = match &raw["imageModel"] {
        Value::Null => None,
        Value::String(value) => settings::image_gen_model(value)?.map(str::to_owned),
        _ => return Err(ApiError::bad("imageModel must be a string")),
    };
    let (_directory, out_path, output) = action_output(&state, "tmp")?;
    async {
        let (pipeline, llm) = state.pipeline().await?;
        if let Some(llm) = &llm {
            state.settings().tracker = Some(llm.client.status_tracker());
        }
        let generated = pipeline
            .run_generate_image(
                &GenerateImageRequest {
                    prompt: prompt.clone(),
                    aspect_ratio,
                    image_model,
                    out_path,
                },
                &state.0.stop,
            )
            .await?;
        let ext = match generated.mime_type.as_str() {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/webp" => "webp",
            _ => return Err(ApiError::unavailable("Generated image format is invalid")),
        };
        let asset = insert_asset(
            &state,
            &output,
            &prompt,
            &generated.mime_type,
            ext,
            0.0,
            generated.width,
            generated.height,
            generated.size_bytes,
        )?;
        Ok((StatusCode::CREATED, Json(asset.view())))
    }
    .await
}

async fn capture_frame(
    State(state): State<AppState>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    let at_sec = raw["atSec"]
        .as_f64()
        .filter(|value| value.is_finite() && *value >= 0.0 && *value <= DURATION_MAX)
        .ok_or_else(|| ApiError::bad("atSec must be between 0 and 3600"))?;
    let (kind, source, duration) = action_source(&state.db(), &raw)?;
    if at_sec >= duration {
        return Err(ApiError::bad(
            "Timestamp must be inside the source duration",
        ));
    }
    let (_directory, out_path, output) = action_output(&state, "jpg")?;
    async {
        let (pipeline, _) = state.pipeline().await?;
        let captured = pipeline
            .run_capture_frame(
                &CaptureFrameRequest {
                    kind,
                    url: (kind == MediaSourceKind::Url).then_some(source.clone()),
                    file_path: (kind != MediaSourceKind::Url).then_some(source),
                    at_sec,
                    out_path,
                },
                &state.0.stop,
            )
            .await?;
        let asset = insert_asset(
            &state,
            &output,
            &format!("Frame {at_sec}s"),
            &captured.mime_type,
            "jpg",
            0.0,
            captured.width,
            captured.height,
            captured.size_bytes,
        )?;
        Ok((StatusCode::CREATED, Json(asset.view())))
    }
    .await
}

async fn find_moment(
    State(state): State<AppState>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    let prompt = body_text(&raw, "prompt", 2000)?.to_owned();
    let target_duration_sec = match raw["targetDurationSec"].as_f64() {
        None if raw["targetDurationSec"].is_null() => None,
        Some(value) if value.is_finite() && (2.0..=DURATION_MAX).contains(&value) => Some(value),
        _ => {
            return Err(ApiError::bad(
                "targetDurationSec must be between 2 and 3600",
            ))
        }
    };
    let (kind, source, _) = action_source(&state.db(), &raw)?;
    let (pipeline, llm) = state.pipeline().await?;
    if let Some(llm) = &llm {
        state.settings().tracker = Some(llm.client.status_tracker());
    }
    let result = pipeline
        .run_find_moment(
            &FindMomentRequest {
                kind,
                url: (kind == MediaSourceKind::Url).then_some(source.clone()),
                file_path: (kind != MediaSourceKind::Url).then_some(source),
                prompt,
                target_duration_sec,
            },
            &state.0.stop,
        )
        .await?;
    Ok(Json(
        serde_json::to_value(result).map_err(anyhow::Error::from)?,
    ))
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            !(matches!(
                ip.octets(),
                [0 | 224..=255, ..]
                    | [100, 64..=127, ..]
                    | [192, 0, 0 | 2, _]
                    | [198, 18 | 19, ..]
                    | [198, 51, 100, _]
                    | [203, 0, 113, _]
            ) || ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local())
        }
        IpAddr::V6(ip) => {
            if let Some(ipv4) = ip.to_ipv4_mapped() {
                return public_ip(IpAddr::V4(ipv4));
            }
            matches!(ip.segments()[0], 0x2000..=0x3fff)
                && !matches!(ip.segments(), [0x2002, ..] | [0x2001, 0 | 0xdb8, ..])
        }
    }
}

async fn public_url(raw: &str) -> ApiResult<(reqwest::Url, String, Vec<SocketAddr>)> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| ApiError::bad("Invalid image URL"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(ApiError::bad("Image URL must be a public HTTP(S) URL"));
    }
    let host = url
        .host_str()
        .map(|host| host.trim_matches(['[', ']']))
        .filter(|host| {
            let name = host.trim_end_matches('.');
            name != "localhost"
                && ![".localhost", ".local", ".internal"]
                    .iter()
                    .any(|suffix| name.ends_with(suffix))
        })
        .ok_or_else(|| ApiError::bad("Image URL must have a public host"))?
        .to_owned();
    let port = url.port_or_known_default().unwrap_or(443);
    let addresses = tokio::net::lookup_host((host.as_str(), port))
        .await
        .map_err(|_| ApiError::bad("Image host could not be resolved"))?
        .collect::<Vec<_>>();
    if addresses.is_empty() || addresses.iter().any(|address| !public_ip(address.ip())) {
        return Err(ApiError::bad("Image URL must have a public host"));
    }
    Ok((url, host, addresses))
}

async fn download_image(raw: &str, directory: &Path) -> ApiResult<tempfile::NamedTempFile> {
    let mut current = raw.to_owned();
    let mut redirects = 0;
    let mut response = loop {
        let (url, host, addresses) = public_url(&current).await?;
        let domain = host.trim_end_matches('.');
        let user_agent = if ["wikimedia.org", "wikipedia.org"].iter().any(|root| {
            domain == *root
                || domain
                    .strip_suffix(root)
                    .is_some_and(|prefix| prefix.ends_with('.'))
        }) {
            WIKIMEDIA_USER_AGENT
        } else {
            BROWSER_USER_AGENT
        };
        // Connect to the address we checked even if DNS changes before the request.
        let response = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .resolve_to_addrs(&host, &addresses)
            .build()
            .map_err(anyhow::Error::from)?
            .get(url.clone())
            .header(header::USER_AGENT, user_agent)
            .header(
                header::ACCEPT,
                "image/webp,image/png,image/jpeg,image/*;q=0.8",
            )
            .send()
            .await
            .map_err(|_| ApiError::unavailable("Image download failed"))?;
        if !response.status().is_redirection() {
            break response;
        }
        if redirects == MAX_IMAGE_REDIRECTS {
            return Err(ApiError::bad("Image URL has too many redirects"));
        }
        let target = response
            .headers()
            .get(header::LOCATION)
            .and_then(|location| location.to_str().ok())
            .and_then(|location| url.join(location).ok())
            .ok_or_else(|| ApiError::bad("Invalid image redirect URL"))?;
        current = target.into();
        redirects += 1;
    };
    if !response.status().is_success() {
        return Err(ApiError::bad(format!(
            "Image download returned HTTP {}",
            response.status()
        )));
    }
    if response
        .content_length()
        .is_some_and(|length| length == 0 || length > IMAGE_MAX as u64)
    {
        return Err(ApiError::bad("Image file is empty or exceeds 15 MiB"));
    }
    let mut temp = tempfile::NamedTempFile::new_in(directory)?;
    let mut size = 0usize;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| ApiError::unavailable("Image download failed"))?
    {
        size = size.saturating_add(chunk.len());
        if size > IMAGE_MAX {
            return Err(ApiError::bad("Image files are limited to 15 MiB"));
        }
        temp.write_all(&chunk)?;
    }
    temp.flush()?;
    if size == 0 {
        return Err(ApiError::bad("Image file is empty"));
    }
    Ok(temp)
}

async fn import_image(
    State(state): State<AppState>,
    body: Result<Json<Value>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    let url = body_text(&raw, "url", 2048)?;
    let fallback = raw["fallbackUrl"]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.chars().count() <= 2048);
    let directory = media_directory(&state.0.config.clips_dir)?;
    let temp = match download_image(url, &directory).await {
        Ok(temp) => temp,
        Err(first) => match fallback {
            Some(fallback) => download_image(fallback, &directory).await?,
            None => return Err(first),
        },
    };
    let size = temp.as_file().metadata()?.len();
    let (mime, ext, width, height) = image_info(temp.path())?
        .ok_or_else(|| ApiError::bad("Downloaded file is not a valid image"))?;
    let name = safe_name(
        raw["name"].as_str(),
        reqwest::Url::parse(url)
            .ok()
            .and_then(|url| {
                Path::new(url.path())
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .map(str::to_owned)
            })
            .as_deref()
            .unwrap_or("Web image"),
    );
    let asset = insert_asset(
        &state,
        temp.path(),
        &name,
        mime,
        ext,
        0.0,
        width,
        height,
        size,
    )?;
    Ok((StatusCode::CREATED, Json(asset.view())))
}

async fn search_images(body: Result<Json<Value>, JsonRejection>) -> ApiResult<Json<Value>> {
    let Json(raw) = body.map_err(ApiError::bad)?;
    let query = body_text(&raw, "query", 200)?.to_owned();
    let orientation = raw["orientation"].as_str().unwrap_or("landscape");
    if !matches!(orientation, "landscape" | "portrait" | "any") {
        return Err(ApiError::bad(
            "orientation must be landscape, portrait, or any",
        ));
    }
    if !matches!(
        raw["source"].as_str(),
        None | Some("auto" | "web" | "wikimedia")
    ) {
        return Err(ApiError::bad("source must be auto, web, or wikimedia"));
    }
    let limit = raw["limit"].as_u64().unwrap_or(12).clamp(1, 20) as usize;
    let url = reqwest::Url::parse_with_params(
        "https://commons.wikimedia.org/w/api.php",
        [
            ("action", "query".to_owned()),
            ("generator", "search".to_owned()),
            ("gsrsearch", query.clone()),
            ("gsrnamespace", "6".to_owned()),
            ("gsrlimit", (limit * 2).min(24).to_string()),
            ("prop", "imageinfo".to_owned()),
            ("iiprop", "url|size|mime".to_owned()),
            ("iiurlwidth", "640".to_owned()),
            ("format", "json".to_owned()),
            ("formatversion", "2".to_owned()),
        ],
    )
    .map_err(anyhow::Error::from)?;
    let payload: Value = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(7))
        .build()
        .map_err(anyhow::Error::from)?
        .get(url)
        .header(header::USER_AGENT, WIKIMEDIA_USER_AGENT)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| ApiError::unavailable("Image search is unavailable"))?
        .error_for_status()
        .map_err(|_| ApiError::unavailable("Image search is unavailable"))?
        .json()
        .await
        .map_err(|_| ApiError::unavailable("Image search returned invalid data"))?;
    let mut results = Vec::new();
    for page in payload["query"]["pages"].as_array().into_iter().flatten() {
        let Some(info) = page["imageinfo"].as_array().and_then(|items| items.first()) else {
            continue;
        };
        if !matches!(
            info["mime"].as_str(),
            Some("image/jpeg" | "image/png" | "image/webp")
        ) {
            continue;
        }
        let (width, height) = (
            info["width"].as_u64().unwrap_or_default(),
            info["height"].as_u64().unwrap_or_default(),
        );
        if (width > 0 && width < 280) || (height > 0 && height < 180) {
            continue;
        }
        let original = info["url"].as_str();
        let thumbnail = info["thumburl"].as_str();
        let oversized = info["size"]
            .as_u64()
            .is_some_and(|size| size > (12 * MIB) as u64);
        let Some(image_url) = (if oversized {
            thumbnail.or(original)
        } else {
            original.or(thumbnail)
        }) else {
            continue;
        };
        let mut score = 0;
        if width > 0 && height > 0 {
            let ratio = width as f64 / height as f64;
            score += if width < 320 || height < 200 {
                -25
            } else if width >= 800 {
                8
            } else {
                0
            };
            score += match orientation {
                "landscape" if (1.15..=2.4).contains(&ratio) => 18,
                "landscape" if ratio < 0.85 => -10,
                "portrait" if ratio <= 0.9 => 18,
                "portrait" if ratio > 1.3 => -10,
                _ => 0,
            };
        }
        results.push((
            score,
            page["index"].as_u64().unwrap_or(u64::MAX),
            json!({
                "id": format!("wikimedia-{}", page["pageid"].as_i64().unwrap_or_default()),
                "title": page["title"].as_str().unwrap_or("Image").trim_start_matches("File:"),
                "imageUrl": image_url,
                "thumbnailUrl": thumbnail.unwrap_or(image_url),
                "sourceUrl": info["descriptionurl"],
                "sourceDomain": "commons.wikimedia.org",
                "width": width,
                "height": height,
                "provider": "wikimedia",
            }),
        ));
    }
    results.sort_by_key(|(score, index, _)| (std::cmp::Reverse(*score), *index));
    let results: Vec<_> = results
        .into_iter()
        .take(limit)
        .map(|(_, _, item)| item)
        .collect();
    Ok(Json(json!({
        "query": query,
        "provider": "wikimedia",
        "providersUsed": if results.is_empty() { Vec::new() } else { vec!["wikimedia"] },
        "results": results,
    })))
}
