use super::*;
use axum::{
    extract::{rejection::JsonRejection, Path as Param},
    http::{HeaderMap, HeaderName},
};
use dartclip_core::{
    editor_source_cache::{self, keyed_sha256_hex},
    models::{
        valid_editor_id, EditorCaptionSource, EditorCompositionAnalysis, EditorCompositionPrepJob,
        EditorSourceSegmentMap, JobProgress, MediaCutSegment, MediaSourceKind,
        EDITOR_MAX_PREP_RANGES, EDITOR_MAX_PREP_SPAN_SEC,
    },
    tools::{self, ToolPaths},
};
use rusqlite::params;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const FILMSTRIP_BUCKET: &str = ".editor-filmstrip";
const FILMSTRIP_VERSION: &str = "v1";
const FILMSTRIP_CELLS_PER_PAGE: u32 = 24;
const FILMSTRIP_SHEET_W: u32 = 768;
const FILMSTRIP_SHEET_H: u32 = 162;
const FILMSTRIP_MAX_PAGE_BYTES: u64 = 512 * 1024;
const FILMSTRIP_MAX_PAGES: usize = 512;
const FILMSTRIP_MAX_BYTES: u64 = 128 * 1024 * 1024;
const FILMSTRIP_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const FILMSTRIP_FFMPEG_TIMEOUT: Duration = Duration::from_secs(12);
const FILMSTRIP_FAILURE_TTL: Duration = Duration::from_secs(15);
const FILMSTRIP_BINDING_CAP: usize = 1024;
const FILMSTRIP_PENDING_CAP: usize = 16;

const COMPOSITION_BUCKET: &str = ".editor-composition";
const COMPOSITION_TTL: Duration = Duration::from_secs(60 * 60);
const COMPOSITION_CAP: usize = 64;

#[derive(Clone)]
pub(crate) struct FileGen {
    pub relative_path: String,
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub mtime_ms: u128,
}

#[derive(Clone)]
struct FilmstripBinding {
    source_key: String,
    workspace_id: Option<String>,
    clip_id: String,
    secondary_clip_id: Option<String>,
    source_identity: String,
    origin_sec: f64,
    duration_sec: f64,
    segment_map: Option<Vec<EditorSourceSegmentMap>>,
    file_gen: FileGen,
    updated_at: Instant,
}

#[derive(Clone)]
struct QueuedFilmstripTask {
    page_key: String,
    binding: FilmstripBinding,
    tier: u32,
    page: u32,
    valid_count: u32,
}

#[derive(Clone)]
struct CaptionPrepState {
    revision: i64,
    status: &'static str,
}

#[derive(Clone)]
pub(crate) struct CompositionEntry {
    pub key: String,
    pub clip_id: String,
    pub revision: i64,
    pub settings_signature: String,
    pub relative_path: String,
    pub frame_count: u64,
    pub status: &'static str,
    pub code: Option<String>,
    pub analysis: Option<EditorCompositionAnalysis>,
    pub secondary_trim_shifts: HashMap<String, f64>,
    pub generations: Vec<FileGen>,
    pub cancel: Option<CancellationToken>,
    pub updated_at: Instant,
}

pub(crate) struct NleStore {
    secret: [u8; 32],
    filmstrip_bindings: HashMap<String, FilmstripBinding>,
    slot_bindings: HashMap<String, String>,
    filmstrip_in_flight: HashSet<String>,
    filmstrip_pending: VecDeque<QueuedFilmstripTask>,
    filmstrip_failures: HashMap<String, Instant>,
    last_filmstrip_prune: Option<Instant>,
    caption_flights: HashMap<String, i64>,
    caption_states: HashMap<String, CaptionPrepState>,
    compositions: HashMap<String, CompositionEntry>,
}

impl NleStore {
    pub(crate) fn new() -> Self {
        let mut secret = [0u8; 32];
        secret[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        secret[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        Self {
            secret,
            filmstrip_bindings: HashMap::new(),
            slot_bindings: HashMap::new(),
            filmstrip_in_flight: HashSet::new(),
            filmstrip_pending: VecDeque::new(),
            filmstrip_failures: HashMap::new(),
            last_filmstrip_prune: None,
            caption_flights: HashMap::new(),
            caption_states: HashMap::new(),
            compositions: HashMap::new(),
        }
    }

    fn prune_bindings(&mut self) {
        self.filmstrip_bindings
            .retain(|_, b| b.updated_at.elapsed() <= FILMSTRIP_TTL);
        while self.filmstrip_bindings.len() > FILMSTRIP_BINDING_CAP {
            let Some(oldest) = self
                .filmstrip_bindings
                .iter()
                .min_by_key(|(_, b)| b.updated_at)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.filmstrip_bindings.remove(&oldest);
        }
    }

    fn prune_compositions(&mut self, clips_dir: &Path) {
        let mut expired = Vec::new();
        for (k, e) in &self.compositions {
            if e.status != "preparing" && e.updated_at.elapsed() > COMPOSITION_TTL {
                expired.push((k.clone(), e.relative_path.clone()));
            }
        }
        for (k, rel) in expired {
            self.compositions.remove(&k);
            let _ = media::remove_file(clips_dir, &rel);
        }
        while self.compositions.len() > COMPOSITION_CAP {
            let Some((oldest_key, rel)) = self
                .compositions
                .iter()
                .filter(|(_, e)| e.status != "preparing")
                .min_by_key(|(_, e)| e.updated_at)
                .map(|(k, e)| (k.clone(), e.relative_path.clone()))
            else {
                break;
            };
            self.compositions.remove(&oldest_key);
            let _ = media::remove_file(clips_dir, &rel);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn register_filmstrip_binding(
        &mut self,
        clip_id: &str,
        workspace_id: Option<String>,
        slot: &str,
        secondary_clip_id: Option<String>,
        source_identity: &str,
        origin_sec: f64,
        duration_sec: f64,
        segment_map: Option<Vec<EditorSourceSegmentMap>>,
        file_gen: FileGen,
    ) -> Value {
        self.prune_bindings();
        let gen_tag = format!(
            "{}:{}:{}:{}",
            file_gen.dev, file_gen.ino, file_gen.size, file_gen.mtime_ms
        );
        let ws = workspace_id.as_deref().unwrap_or("");
        let source_key = keyed_sha256_hex(
            &self.secret,
            &[
                b"local-filmstrip-v1",
                ws.as_bytes(),
                clip_id.as_bytes(),
                slot.as_bytes(),
                source_identity.as_bytes(),
                file_gen.relative_path.as_bytes(),
                gen_tag.as_bytes(),
            ],
        );
        let binding = FilmstripBinding {
            source_key: source_key.clone(),
            workspace_id,
            clip_id: clip_id.to_owned(),
            secondary_clip_id,
            source_identity: source_identity.to_owned(),
            origin_sec,
            duration_sec,
            segment_map,
            file_gen,
            updated_at: Instant::now(),
        };
        let descriptor = binding_descriptor(&binding);
        self.slot_bindings
            .insert(format!("{clip_id}:{slot}"), source_key.clone());
        self.filmstrip_bindings.insert(source_key, binding);
        descriptor
    }

    fn retain_previous_slot(
        &mut self,
        clips_dir: &Path,
        clip_id: &str,
        workspace_id: &Option<String>,
        slot: &str,
        source_identity: &str,
    ) -> Option<Value> {
        let prev_key = self
            .slot_bindings
            .get(&format!("{clip_id}:{slot}"))?
            .clone();
        let binding = self.filmstrip_bindings.get_mut(&prev_key)?;
        if binding.clip_id != clip_id
            || &binding.workspace_id != workspace_id
            || binding.source_identity != source_identity
        {
            return None;
        }
        if verify_file_gen(clips_dir, &binding.file_gen).is_none() {
            self.filmstrip_bindings.remove(&prev_key);
            return None;
        }
        binding.updated_at = Instant::now();
        Some(binding_descriptor(binding))
    }
}

fn binding_descriptor(b: &FilmstripBinding) -> Value {
    let mut desc = json!({
        "sourceKey": b.source_key,
        "originSec": b.origin_sec,
        "durationSec": b.duration_sec,
        "url": format!("/api/clips/{}/editor/filmstrip/{}", b.clip_id, b.source_key),
    });
    if let Some(seg_map) = &b.segment_map {
        desc["segmentMap"] = json!(seg_map);
    }
    desc
}

pub(crate) fn inspect_file_gen(
    clips_dir: &Path,
    relative_path: &str,
) -> Option<(PathBuf, FileGen)> {
    let abs = media::checked_path(clips_dir, relative_path).ok()?;
    let sym = abs.symlink_metadata().ok()?;
    if !sym.is_file() || sym.file_type().is_symlink() || sym.len() == 0 {
        return None;
    }
    let mtime_ms = sym
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis());
    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        (sym.dev(), sym.ino())
    };
    #[cfg(not(unix))]
    let (dev, ino) = (0, 0);
    Some((
        abs,
        FileGen {
            relative_path: relative_path.replace('\\', "/"),
            dev,
            ino,
            size: sym.len(),
            mtime_ms,
        },
    ))
}

fn verify_file_gen(clips_dir: &Path, expected: &FileGen) -> Option<PathBuf> {
    let (abs, current) = inspect_file_gen(clips_dir, &expected.relative_path)?;
    if current.dev != expected.dev
        || current.ino != expected.ino
        || current.size != expected.size
        || current.mtime_ms != expected.mtime_ms
    {
        return None;
    }
    Some(abs)
}

async fn probe_video_duration(state: &AppState, abs_path: &Path, hint: Option<f64>) -> Option<f64> {
    if let Some(d) = hint.filter(|d| d.is_finite() && *d > 0.) {
        return Some(d);
    }
    let tools = ToolPaths::resolve(&state.0.config.data_dir).ok()?;
    let info = tools::probe_media(&tools.ffprobe, abs_path).await.ok()?;
    (info.duration.is_finite() && info.duration > 0.).then_some(info.duration)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn resolve_filmstrip_for_view(
    state: &AppState,
    clip_id: &str,
    ctx: &editor::Context,
    local_primary_rel: Option<&str>,
    prep_target: &editor_source::PrepTarget,
    primary_prep_status: Option<&str>,
    secondary_sources: &serde_json::Map<String, Value>,
    secondary_query: Option<(&str, (f64, f64))>,
) -> Option<Value> {
    let clips_dir = &state.0.config.clips_dir;
    let workspace_id = ctx.clip["workspaceId"]
        .as_str()
        .or_else(|| ctx.job["workspaceId"].as_str())
        .map(str::to_owned);
    let mut out = serde_json::Map::new();

    if let Some(rel) = local_primary_rel {
        if ctx.job["primarySource"]["clipId"].as_str() != Some(clip_id) {
            if let Some((abs, gen)) = inspect_file_gen(clips_dir, rel) {
                let hint = ctx.job["primarySource"]["durationSec"].as_f64();
                if let Some(dur) = probe_video_duration(state, &abs, hint).await {
                    let desc = state
                        .0
                        .editor_nle
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .register_filmstrip_binding(
                            clip_id,
                            workspace_id.clone(),
                            "primary",
                            None,
                            &format!("local:{rel}"),
                            0.,
                            dur,
                            None,
                            gen,
                        );
                    out.insert("primary".into(), desc);
                }
            }
        }
    } else if editor_source::needs_prepared_primary(&ctx.job["primarySource"]) {
        let url = ctx.job["url"].as_str().unwrap_or_default();
        let primary_identity = format!("url:{url}");
        let covering = state
            .0
            .editor_source
            .write()
            .await
            .find_covering_for_target(clips_dir, url, prep_target);
        if let Some(cov) = covering {
            if let Some((_, gen)) = inspect_file_gen(clips_dir, &cov.relative_path) {
                let desc = state
                    .0
                    .editor_nle
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .register_filmstrip_binding(
                        clip_id,
                        workspace_id.clone(),
                        "primary",
                        None,
                        &primary_identity,
                        cov.origin_sec,
                        cov.duration_sec,
                        cov.segment_map,
                        gen,
                    );
                out.insert("primary".into(), desc);
            }
        } else if primary_prep_status == Some("preparing") {
            let retained = state
                .0
                .editor_nle
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .retain_previous_slot(
                    clips_dir,
                    clip_id,
                    &workspace_id,
                    "primary",
                    &primary_identity,
                );
            if let Some(desc) = retained {
                out.insert("primary".into(), desc);
            }
        }
    }

    let mut sec_map = serde_json::Map::new();
    let effective_timeline = editor::effective_secondary_timeline(&ctx.range, &ctx.settings);
    let sec_clips: Vec<Value> = editor::secondary_videos(&ctx.settings).cloned().collect();
    for sec in sec_clips {
        let Some(sec_id) = sec["id"].as_str() else {
            continue;
        };
        let slot = format!("secondary:{sec_id}");
        if sec["kind"] != "url" {
            if sec["clipId"].as_str() == Some(clip_id) {
                continue;
            }
            let local_rel = {
                let db = state.db();
                jobs::resolve_primary(&db, &Value::Null, &sec)
                    .ok()
                    .and_then(|(_, resolved)| {
                        editor::local_source(state, &db, &resolved).ok().flatten()
                    })
            };
            if let Some(rel) = local_rel {
                if let Some((abs, gen)) = inspect_file_gen(clips_dir, &rel) {
                    let hint = sec["durationSec"].as_f64();
                    if let Some(dur) = probe_video_duration(state, &abs, hint).await {
                        let sec_identity = format!("local:{rel}");
                        let desc = state
                            .0
                            .editor_nle
                            .write()
                            .unwrap_or_else(|e| e.into_inner())
                            .register_filmstrip_binding(
                                clip_id,
                                workspace_id.clone(),
                                &slot,
                                Some(sec_id.to_owned()),
                                &sec_identity,
                                0.,
                                dur,
                                None,
                                gen,
                            );
                        sec_map.insert(sec_id.to_owned(), desc);
                    }
                }
            }
        } else if let Some(url) = sec["url"].as_str() {
            let sec_identity = format!("url:{url}");
            let bounds = match secondary_query.filter(|(q_id, _)| *q_id == sec_id) {
                Some((_, b)) => Ok(b),
                None => editor::secondary_prep_range(&ctx.settings, effective_timeline, &sec),
            };
            let Ok(bounds) = bounds else {
                continue;
            };
            let covering = state.0.editor_source.write().await.find_covering(
                clips_dir,
                url,
                bounds,
                Some(sec_id),
            );
            if let Some((_, rel, origin, dur)) = covering {
                if let Some((_, gen)) = inspect_file_gen(clips_dir, &rel) {
                    let desc = state
                        .0
                        .editor_nle
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .register_filmstrip_binding(
                            clip_id,
                            workspace_id.clone(),
                            &slot,
                            Some(sec_id.to_owned()),
                            &sec_identity,
                            origin,
                            dur,
                            None,
                            gen,
                        );
                    sec_map.insert(sec_id.to_owned(), desc);
                }
            } else {
                let prep_status = secondary_sources
                    .get(sec_id)
                    .and_then(|s| s["prep"]["status"].as_str());
                if prep_status == Some("preparing") {
                    let retained = state
                        .0
                        .editor_nle
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .retain_previous_slot(
                            clips_dir,
                            clip_id,
                            &workspace_id,
                            &slot,
                            &sec_identity,
                        );
                    if let Some(desc) = retained {
                        sec_map.insert(sec_id.to_owned(), desc);
                    }
                }
            }
        }
    }

    if !sec_map.is_empty() {
        out.insert("secondary".into(), Value::Object(sec_map));
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

pub(crate) async fn serve_filmstrip(
    State(state): State<AppState>,
    Param((clip_id, source_key, raw_tier, raw_page)): Param<(String, String, String, String)>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    if source_key.len() != 64
        || !source_key
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(ApiError::missing());
    }
    let tier: u32 = match raw_tier.as_str() {
        "1" => 1,
        "2" => 2,
        "4" => 4,
        _ => return Err(ApiError::missing()),
    };
    if raw_page.is_empty()
        || (raw_page.len() > 1 && raw_page.starts_with('0'))
        || !raw_page.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(ApiError::missing());
    }
    let page: u32 = raw_page.parse().map_err(|_| ApiError::missing())?;

    let binding = {
        let store = state.0.editor_nle.read().unwrap_or_else(|e| e.into_inner());
        store
            .filmstrip_bindings
            .get(&source_key)
            .filter(|b| b.clip_id == clip_id && b.updated_at.elapsed() <= FILMSTRIP_TTL)
            .cloned()
    }
    .ok_or_else(ApiError::missing)?;

    {
        let db = state.db();
        let ctx = editor::load(&state, &db, &clip_id).map_err(|_| ApiError::missing())?;
        let current_ws = ctx.clip["workspaceId"]
            .as_str()
            .or_else(|| ctx.job["workspaceId"].as_str())
            .map(str::to_owned);
        if current_ws != binding.workspace_id {
            return Err(ApiError::missing());
        }
        if let Some(sec_id) = &binding.secondary_clip_id {
            let in_saved = editor::secondary_videos(&ctx.settings)
                .any(|c| c["id"].as_str() == Some(sec_id.as_str()));
            let in_pending = state
                .0
                .editor_renders
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .active_pending_has_secondary(&clip_id, sec_id);
            if !in_saved && !in_pending {
                return Err(ApiError::missing());
            }
        }
    }

    let clips_dir = &state.0.config.clips_dir;
    let abs_input = verify_file_gen(clips_dir, &binding.file_gen).ok_or_else(|| {
        state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .filmstrip_bindings
            .remove(&source_key);
        ApiError::missing()
    })?;

    let total_cells = ((binding.duration_sec * f64::from(tier) - 1e-6)
        .ceil()
        .max(1.)) as u32;
    let page_count = total_cells.div_ceil(FILMSTRIP_CELLS_PER_PAGE).max(1);
    if page >= page_count {
        return Err(ApiError::missing());
    }
    let valid_count = FILMSTRIP_CELLS_PER_PAGE.min(total_cells - page * FILMSTRIP_CELLS_PER_PAGE);
    let etag = format!("\"{}-{tier}-{page}\"", &source_key[..24]);
    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());

    if let Some(bytes) = read_cached_filmstrip_page(clips_dir, &source_key, tier, page) {
        if let Some(b) = state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .filmstrip_bindings
            .get_mut(&source_key)
        {
            b.updated_at = Instant::now();
        }
        return Ok(filmstrip_jpeg_response(bytes, &etag, if_none_match));
    }

    let page_key = format!("{source_key}:{tier}:{page}");
    {
        let mut store = state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(&failed_at) = store.filmstrip_failures.get(&page_key) {
            if failed_at.elapsed() < FILMSTRIP_FAILURE_TTL {
                return Err(ApiError::coded(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "filmstrip_failed",
                    "Filmstrip sprite extraction failed.",
                ));
            }
            store.filmstrip_failures.remove(&page_key);
        }
        if store.filmstrip_in_flight.contains(&page_key) {
            return Ok(filmstrip_busy_response());
        }
    }

    let Ok(permit) = state.0.filmstrip_slots.clone().try_acquire_owned() else {
        let mut store = state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let already_queued = store
            .filmstrip_pending
            .iter()
            .any(|item| item.page_key == page_key);
        if !already_queued && store.filmstrip_pending.len() < FILMSTRIP_PENDING_CAP {
            store.filmstrip_pending.push_back(QueuedFilmstripTask {
                page_key,
                binding,
                tier,
                page,
                valid_count,
            });
        }
        return Ok(filmstrip_busy_response());
    };

    {
        let mut store = state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if !store.filmstrip_in_flight.insert(page_key.clone()) {
            drop(permit);
            return Ok(filmstrip_busy_response());
        }
    }

    let extracted = extract_filmstrip_page(
        &state,
        &binding.source_key,
        &abs_input,
        tier,
        page,
        valid_count,
    )
    .await;

    {
        let mut store = state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner());
        store.filmstrip_in_flight.remove(&page_key);
        if extracted.is_ok() {
            store.filmstrip_failures.remove(&page_key);
            if let Some(b) = store.filmstrip_bindings.get_mut(&source_key) {
                b.updated_at = Instant::now();
            }
        } else {
            store
                .filmstrip_failures
                .insert(page_key.clone(), Instant::now());
        }
    }
    drop(permit);
    spawn_next_pending_filmstrip(state.clone());

    match extracted {
        Ok(bytes) => Ok(filmstrip_jpeg_response(bytes, &etag, if_none_match)),
        Err(_) => Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            "filmstrip_failed",
            "Filmstrip sprite extraction failed.",
        )),
    }
}

fn spawn_next_pending_filmstrip(state: AppState) {
    let Ok(permit) = state.0.filmstrip_slots.clone().try_acquire_owned() else {
        return;
    };
    let task = {
        let mut store = state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let mut picked = None;
        while let Some(candidate) = store.filmstrip_pending.pop_front() {
            if !store.filmstrip_in_flight.contains(&candidate.page_key) {
                store.filmstrip_in_flight.insert(candidate.page_key.clone());
                picked = Some(candidate);
                break;
            }
        }
        picked
    };
    let Some(task) = task else {
        drop(permit);
        return;
    };
    tokio::spawn(async move {
        let clips_dir = &state.0.config.clips_dir;
        if let Some(abs) = verify_file_gen(clips_dir, &task.binding.file_gen) {
            let res = extract_filmstrip_page(
                &state,
                &task.binding.source_key,
                &abs,
                task.tier,
                task.page,
                task.valid_count,
            )
            .await;
            let mut store = state
                .0
                .editor_nle
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if res.is_ok() {
                store.filmstrip_failures.remove(&task.page_key);
            } else {
                store
                    .filmstrip_failures
                    .insert(task.page_key.clone(), Instant::now());
            }
        }
        state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .filmstrip_in_flight
            .remove(&task.page_key);
        drop(permit);
        spawn_next_pending_filmstrip(state);
    });
}

fn filmstrip_busy_response() -> Response {
    let mut res = (StatusCode::ACCEPTED, Json(json!({ "status": "preparing" }))).into_response();
    let headers = res.headers_mut();
    headers.insert(
        HeaderName::from_static("retry-after"),
        HeaderValue::from_static("1"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

fn filmstrip_jpeg_response(bytes: Vec<u8>, etag: &str, if_none_match: Option<&str>) -> Response {
    let matched = if_none_match.is_some_and(|raw| {
        let t = raw.trim();
        t == "*"
            || t.split(',')
                .map(|p| p.trim().trim_start_matches("W/").trim_start_matches("w/"))
                .any(|p| p == etag)
    });
    let mut res = if matched {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let len = bytes.len();
        let mut r = (StatusCode::OK, bytes).into_response();
        r.headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/jpeg"));
        if let Ok(v) = HeaderValue::from_str(&len.to_string()) {
            r.headers_mut().insert(header::CONTENT_LENGTH, v);
        }
        r
    };
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    if let Ok(v) = HeaderValue::from_str(etag) {
        res.headers_mut().insert(header::ETAG, v);
    }
    res
}

fn read_cached_filmstrip_page(
    clips_dir: &Path,
    source_key: &str,
    tier: u32,
    page: u32,
) -> Option<Vec<u8>> {
    let root = clips_dir.join(FILMSTRIP_BUCKET).join(FILMSTRIP_VERSION);
    let root_meta = root.symlink_metadata().ok()?;
    if !root_meta.is_dir() || root_meta.file_type().is_symlink() {
        return None;
    }
    let dir = root.join(source_key);
    let dir_meta = dir.symlink_metadata().ok()?;
    if !dir_meta.is_dir() || dir_meta.file_type().is_symlink() {
        return None;
    }
    let file = dir.join(format!("{tier}-{page}.jpg"));
    let meta = file.symlink_metadata().ok()?;
    if !meta.is_file()
        || meta.file_type().is_symlink()
        || meta.len() == 0
        || meta.len() > FILMSTRIP_MAX_PAGE_BYTES
    {
        return None;
    }
    if meta
        .modified()
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .is_some_and(|age| age > FILMSTRIP_TTL)
    {
        return None;
    }
    let bytes = fs::read(&file).ok()?;
    if bytes.len() as u64 > FILMSTRIP_MAX_PAGE_BYTES || !is_valid_filmstrip_jpeg(&bytes) {
        return None;
    }
    Some(bytes)
}

fn is_valid_filmstrip_jpeg(bytes: &[u8]) -> bool {
    image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Jpeg)
        .into_dimensions()
        .is_ok_and(|dims| dims == (FILMSTRIP_SHEET_W, FILMSTRIP_SHEET_H))
}

async fn extract_filmstrip_page(
    state: &AppState,
    source_key: &str,
    abs_input: &Path,
    tier: u32,
    page: u32,
    valid_count: u32,
) -> anyhow::Result<Vec<u8>> {
    let clips_dir = &state.0.config.clips_dir;
    if let Some(existing) = read_cached_filmstrip_page(clips_dir, source_key, tier, page) {
        return Ok(existing);
    }
    let tools = ToolPaths::resolve(&state.0.config.data_dir)?;
    let source_dir = ensure_private_dir(
        clips_dir,
        &[FILMSTRIP_BUCKET, FILMSTRIP_VERSION, source_key],
    )?;
    let tmp = tempfile::Builder::new()
        .prefix(&format!(".tmp-{tier}-{page}-"))
        .suffix(".jpg")
        .tempfile_in(&source_dir)?;
    let seek_sec = f64::from(page * FILMSTRIP_CELLS_PER_PAGE) / f64::from(tier);
    let span_sec =
        (f64::from(valid_count) / f64::from(tier)).max(1. / f64::from(tier)) + 1. / 30. + 0.25;
    let vf = format!(
        "setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=1,fps={tier}:start_time=0:round=near,trim=end_frame={valid_count},scale=96:54:force_original_aspect_ratio=decrease,pad=96:54:(ow-iw)/2:(oh-ih)/2:black,setsar=1,tile=8x3:nb_frames=24:color=black"
    );
    let mut cmd = tokio::process::Command::new(&tools.ffmpeg);
    cmd.args([
        "-nostdin",
        "-v",
        "error",
        "-xerror",
        "-y",
        "-threads",
        "1",
        "-protocol_whitelist",
        "file,fd,pipe",
        "-format_whitelist",
        "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm",
        "-ss",
        &format!("{seek_sec:.6}"),
        "-t",
        &format!("{span_sec:.6}"),
        "-i",
    ])
    .arg(abs_input)
    .args([
        "-an",
        "-sn",
        "-dn",
        "-vf",
        &vf,
        "-frames:v",
        "1",
        "-q:v",
        "5",
        "-f",
        "image2",
    ])
    .arg(tmp.path());

    cmd.kill_on_drop(true);
    let output = tokio::time::timeout(FILMSTRIP_FFMPEG_TIMEOUT, cmd.output())
        .await
        .map_err(|_| anyhow::anyhow!("filmstrip ffmpeg timed out"))??;
    if !output.status.success() {
        anyhow::bail!(
            "filmstrip ffmpeg failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let bytes = fs::read(tmp.path())?;
    if bytes.is_empty()
        || bytes.len() as u64 > FILMSTRIP_MAX_PAGE_BYTES
        || !is_valid_filmstrip_jpeg(&bytes)
    {
        anyhow::bail!("invalid filmstrip sprite output");
    }
    let final_path = source_dir.join(format!("{tier}-{page}.jpg"));
    tmp.persist(&final_path)?;
    maybe_prune_filmstrip_disk_cache(state, clips_dir);
    Ok(bytes)
}

fn ensure_private_dir(root: &Path, parts: &[&str]) -> anyhow::Result<PathBuf> {
    let mut cur = root.canonicalize()?;
    for part in parts {
        fs::create_dir_all(cur.join(part))?;
        let next = cur.join(part);
        let meta = next.symlink_metadata()?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            anyhow::bail!("invalid filmstrip cache directory");
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&next, fs::Permissions::from_mode(0o700));
        }
        cur = next;
    }
    Ok(cur)
}

fn maybe_prune_filmstrip_disk_cache(state: &AppState, clips_dir: &Path) {
    let should_prune = {
        let mut store = state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let due = store
            .last_filmstrip_prune
            .is_none_or(|t| t.elapsed() >= Duration::from_secs(60));
        if due {
            store.last_filmstrip_prune = Some(Instant::now());
        }
        due
    };
    if !should_prune {
        return;
    }
    let root = clips_dir.join(FILMSTRIP_BUCKET).join(FILMSTRIP_VERSION);
    let Ok(dirs) = fs::read_dir(&root) else {
        return;
    };
    let mut files: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
    let mut total_bytes = 0_u64;
    let now = SystemTime::now();
    for dir in dirs.flatten() {
        let name = dir.file_name();
        let name_s = name.to_string_lossy();
        if name_s.len() != 64 || !name_s.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let dir_path = dir.path();
        if !dir_path
            .symlink_metadata()
            .is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
        {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir_path) else {
            continue;
        };
        let mut kept = 0_usize;
        for entry in entries.flatten() {
            let entry_path = entry.path();
            let Ok(st) = entry_path.symlink_metadata() else {
                continue;
            };
            if !st.is_file() || st.file_type().is_symlink() {
                continue;
            }
            let fname = entry.file_name();
            let fname = fname.to_string_lossy();
            let mtime = st.modified().unwrap_or(UNIX_EPOCH);
            if fname.starts_with(".tmp-") {
                if now
                    .duration_since(mtime)
                    .is_ok_and(|age| age > Duration::from_secs(60))
                {
                    let _ = fs::remove_file(&entry_path);
                }
                continue;
            }
            let is_jpg = fname.ends_with(".jpg")
                && matches!(fname.as_bytes().first(), Some(b'1' | b'2' | b'4'))
                && fname.as_bytes().get(1) == Some(&b'-');
            if !is_jpg {
                continue;
            }
            if st.len() > FILMSTRIP_MAX_PAGE_BYTES
                || now
                    .duration_since(mtime)
                    .is_ok_and(|age| age > FILMSTRIP_TTL)
            {
                let _ = fs::remove_file(&entry_path);
                continue;
            }
            kept += 1;
            total_bytes += st.len();
            files.push((mtime, st.len(), entry_path));
        }
        if kept == 0 {
            let _ = fs::remove_dir(&dir_path);
        }
    }
    if files.len() <= FILMSTRIP_MAX_PAGES && total_bytes <= FILMSTRIP_MAX_BYTES {
        return;
    }
    files.sort_by_key(|(mtime, _, _)| *mtime);
    let mut idx = 0;
    while idx < files.len()
        && (files.len() - idx > FILMSTRIP_MAX_PAGES || total_bytes > FILMSTRIP_MAX_BYTES)
    {
        total_bytes = total_bytes.saturating_sub(files[idx].1);
        let _ = fs::remove_file(&files[idx].2);
        idx += 1;
    }
}

pub(crate) fn resolve_caption_state_for_view(
    state: &AppState,
    clip_id: &str,
    ctx: &editor::Context,
    local_primary_rel: Option<&str>,
) -> (Option<Value>, &'static str) {
    let revision = ctx.clip["editorRevision"].as_i64().unwrap_or(0);
    let stored = ctx
        .caption_source
        .as_ref()
        .and_then(|s| serde_json::to_value(s).ok());
    let empty = || json!({ "version": 1, "coveredRanges": [], "cues": [] });
    {
        let store = state.0.editor_nle.read().unwrap_or_else(|e| e.into_inner());
        if store.caption_flights.contains_key(clip_id) {
            return (Some(stored.unwrap_or_else(empty)), "preparing");
        }
        if let Some(last) = store.caption_states.get(clip_id) {
            if last.revision == revision {
                if last.status == "failed" {
                    return (Some(stored.unwrap_or_else(empty)), "failed");
                }
                return (stored, "unavailable");
            }
        }
    }

    if !ctx.job["liveStreamId"].is_null() && stored.is_none() {
        return (None, "unavailable");
    }
    let needs_remote = editor_source::needs_prepared_primary(&ctx.job["primarySource"]);
    if local_primary_rel.is_none() && !needs_remote && stored.is_none() {
        return (None, "unavailable");
    }
    let has_stt = state.settings().stt_config().is_some();
    if local_primary_rel.is_some() && !has_stt && stored.is_none() {
        return (None, "unavailable");
    }
    if needs_remote
        && ctx.settings["transcriptSource"].as_str() == Some("live_chat_stt")
        && !has_stt
        && stored.is_none()
    {
        return (None, "unavailable");
    }
    (Some(stored.unwrap_or_else(empty)), "ready")
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CaptionPrepBody {
    pub ranges: Option<Vec<MediaCutSegment>>,
}

pub(crate) async fn prepare_caption_cues(
    State(state): State<AppState>,
    Param(clip_id): Param<String>,
    raw_body: axum::body::Bytes,
) -> ApiResult<Response> {
    let parsed: CaptionPrepBody =
        if raw_body.is_empty() || raw_body.iter().all(u8::is_ascii_whitespace) {
            CaptionPrepBody::default()
        } else {
            serde_json::from_slice(&raw_body).map_err(ApiError::bad)?
        };
    if let Some(ranges) = &parsed.ranges {
        if ranges.is_empty() || ranges.len() > EDITOR_MAX_PREP_RANGES {
            return Err(ApiError::bad("Invalid caption prepare ranges"));
        }
        let mut span = 0.0;
        for r in ranges {
            if !r.start_sec.is_finite()
                || !r.end_sec.is_finite()
                || r.start_sec < 0.
                || r.end_sec <= r.start_sec
            {
                return Err(ApiError::bad("Invalid caption prepare range bounds"));
            }
            span += r.end_sec - r.start_sec;
        }
        if span > EDITOR_MAX_PREP_SPAN_SEC + 1e-6 {
            return Err(ApiError::bad("Caption prepare span exceeds 1800 seconds"));
        }
    }

    let (ctx, local_rel) = {
        let db = state.db();
        let ctx = editor::load(&state, &db, &clip_id)?;
        let local_rel = editor::primary_local_source(&state, &db, &ctx.job)?;
        (ctx, local_rel)
    };
    let revision = ctx.clip["editorRevision"].as_i64().unwrap_or(0);
    let target_ranges = match parsed.ranges {
        Some(r) => EditorCaptionSource::merge_ranges(&r, None),
        None => editor::effective_cuts_from_settings(&ctx.settings),
    };
    let uncovered = match &ctx.caption_source {
        Some(src) => src.uncovered_ranges(&target_ranges),
        None => EditorCaptionSource::merge_ranges(&target_ranges, None),
    };
    if uncovered.is_empty() {
        let cues = ctx
            .caption_source
            .as_ref()
            .and_then(|s| serde_json::to_value(s).ok())
            .unwrap_or_else(|| json!({ "version": 1, "coveredRanges": [], "cues": [] }));
        return Ok((
            StatusCode::OK,
            Json(json!({ "status": "ready", "captionCues": cues })),
        )
            .into_response());
    }
    if !ctx.job["liveStreamId"].is_null() {
        return Ok((
            StatusCode::OK,
            Json(json!({ "status": "unavailable", "code": "live_dvr_unsupported" })),
        )
            .into_response());
    }

    {
        let store = state.0.editor_nle.read().unwrap_or_else(|e| e.into_inner());
        if store.caption_flights.contains_key(&clip_id) {
            return Ok(
                (StatusCode::ACCEPTED, Json(json!({ "status": "preparing" }))).into_response(),
            );
        }
    }

    let has_stt = state.settings().stt_config().is_some();
    let needs_remote = editor_source::needs_prepared_primary(&ctx.job["primarySource"]);
    let mut raw_primary = Value::Null;
    let url: String;
    let known_duration = ctx.job["primarySource"]["durationSec"].as_f64();

    if let Some(rel) = &local_rel {
        if !has_stt {
            return Ok((
                StatusCode::OK,
                Json(json!({ "status": "unavailable", "code": "caption_provider_unavailable" })),
            )
                .into_response());
        }
        url = ctx.job["url"].as_str().unwrap_or_default().to_owned();
        raw_primary = ctx.job["primarySource"].clone();
        raw_primary["filePath"] = json!(rel);
    } else if needs_remote {
        url = source_url(&ctx.job["url"])?;
        let transcript_src = ctx.settings["transcriptSource"]
            .as_str()
            .unwrap_or("youtube");
        if transcript_src == "live_chat_stt" {
            if !has_stt {
                return Ok((
                    StatusCode::OK,
                    Json(
                        json!({ "status": "unavailable", "code": "caption_provider_unavailable" }),
                    ),
                )
                    .into_response());
            }
            let cached = editor_source_cache::find_verified_entries(
                &state.0.config.clips_dir,
                &url,
                None,
                None,
            );
            let overlaps = uncovered.iter().any(|req| {
                cached
                    .iter()
                    .any(|e| e.start_sec < req.end_sec - 0.05 && e.end_sec > req.start_sec + 0.05)
            });
            if !overlaps {
                return Ok((
                    StatusCode::OK,
                    Json(json!({ "status": "unavailable", "code": "source_cache_required" })),
                )
                    .into_response());
            }
        }
    } else {
        return Ok((
            StatusCode::OK,
            Json(json!({ "status": "unavailable", "code": "source_unavailable" })),
        )
            .into_response());
    }

    let Ok(permit) = state.0.caption_prep_slots.clone().try_acquire_owned() else {
        return Ok((StatusCode::ACCEPTED, Json(json!({ "status": "preparing" }))).into_response());
    };

    let prep_job_raw = json!({
        "jobId": format!("local-cap-{}", id()),
        "url": url,
        "primarySource": raw_primary,
        "mode": "manual",
        "captions": true,
        "captionLanguage": ctx.settings["captionLanguage"].as_str().unwrap_or("auto"),
        "transcriptSource": ctx.settings["transcriptSource"].as_str().unwrap_or("youtube"),
        "params": { "clipCount": 1, "targetDurationSec": 10 },
        "ranges": [{
            "start": uncovered[0].start_sec,
            "end": uncovered.last().unwrap().end_sec,
        }],
        "editorCaptionPrep": { "ranges": uncovered },
    });
    let mut prep_job = JobData::from_json(prep_job_raw).map_err(ApiError::bad)?;
    prep_job.editor_caption_source = ctx.caption_source.clone();

    {
        let mut store = state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if store.caption_flights.contains_key(&clip_id) {
            drop(permit);
            return Ok(
                (StatusCode::ACCEPTED, Json(json!({ "status": "preparing" }))).into_response(),
            );
        }
        store.caption_states.remove(&clip_id);
        store.caption_flights.insert(clip_id.clone(), revision);
    }

    let bg_state = state.clone();
    let bg_clip_id = clip_id.clone();
    let cancel = state.0.stop.child_token();
    tokio::spawn(async move {
        let outcome = async {
            let pipeline = bg_state.base_pipeline()?;
            let res = pipeline
                .run_job(&prep_job, &cancel, |_: JobProgress| std::future::ready(()))
                .await?;
            let incoming = res
                .editor_caption_source
                .ok_or_else(|| anyhow::anyhow!("caption_prep_empty"))?;
            incoming.validate(known_duration)?;
            Ok::<EditorCaptionSource, anyhow::Error>(incoming)
        }
        .await;

        match outcome {
            Ok(incoming) => {
                let mut db = bg_state.db();
                if let Ok(tx) = db.transaction() {
                    if let Ok(current) = editor::load(&bg_state, &tx, &bg_clip_id) {
                        if current.clip["editorRevision"].as_i64() == Some(revision) {
                            let merged = match &current.caption_source {
                                Some(existing) => existing.merge(&incoming, known_duration),
                                None => incoming,
                            };
                            if let Ok(raw_json) = serde_json::to_string(&merged) {
                                let _ = tx.execute(
                                    "UPDATE clips SET editor_caption_source_json=?2 WHERE id=?1 AND editor_revision=?3",
                                    params![bg_clip_id, raw_json, revision],
                                );
                                let _ = tx.commit();
                            }
                        }
                    }
                }
                bg_state
                    .0
                    .editor_nle
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .caption_states
                    .remove(&bg_clip_id);
            }
            Err(err) => {
                let msg = err.to_string();
                let unavail = if msg.contains("caption_provider_unavailable") {
                    Some("caption_provider_unavailable")
                } else if msg.contains("caption_subtitles_unavailable") {
                    Some("caption_subtitles_unavailable")
                } else if msg.contains("caption_no_audio") {
                    Some("caption_no_audio")
                } else if msg.contains("caption_media_uncached") {
                    Some("source_cache_required")
                } else {
                    None
                };
                bg_state
                    .0
                    .editor_nle
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .caption_states
                    .insert(
                        bg_clip_id.clone(),
                        CaptionPrepState {
                            revision,
                            status: if unavail.is_some() {
                                "unavailable"
                            } else {
                                "failed"
                            },
                        },
                    );
            }
        }

        bg_state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .caption_flights
            .remove(&bg_clip_id);
        drop(permit);
    });

    Ok((StatusCode::ACCEPTED, Json(json!({ "status": "preparing" }))).into_response())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CompositionPreviewBody {
    pub settings: Value,
    pub base_revision: i64,
}

pub(crate) async fn prepare_composition_preview(
    State(state): State<AppState>,
    Param(clip_id): Param<String>,
    body: Result<Json<CompositionPreviewBody>, JsonRejection>,
) -> ApiResult<Response> {
    let Json(req) = body.map_err(ApiError::bad)?;
    if req.base_revision < 0 {
        return Err(ApiError::bad("Invalid baseRevision"));
    }
    let (ctx, mut merged_settings, revision) = {
        let db = state.db();
        let ctx = editor::load(&state, &db, &clip_id)?;
        let revision = ctx.clip["editorRevision"].as_i64().unwrap_or(0);
        if req.base_revision != revision {
            return Err(ApiError::coded(
                StatusCode::CONFLICT,
                "composition_stale",
                "Clip revision changed; reload editor.",
            ));
        }
        let merged = editor::validate_and_merge_settings_patch(&ctx, &req.settings)?;
        (ctx, merged, revision)
    };

    let clips_dir = &state.0.config.clips_dir;
    state
        .0
        .editor_nle
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .prune_compositions(clips_dir);

    let plan =
        build_composition_plan(&state, &clip_id, &ctx, &mut merged_settings, revision).await?;
    let plan = match plan {
        CompositionPlanOutcome::Unavailable(code) => {
            return Ok((
                StatusCode::OK,
                Json(json!({ "status": "unavailable", "code": code })),
            )
                .into_response());
        }
        CompositionPlanOutcome::Ready(p) => p,
    };

    {
        let mut store = state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = store.compositions.get_mut(&plan.key) {
            if existing.clip_id == clip_id && existing.revision == revision {
                if existing.status == "ready" {
                    if verify_composition_entry(clips_dir, existing).is_some() {
                        existing.updated_at = Instant::now();
                        return Ok((
                            StatusCode::OK,
                            Json(json!({
                                "status": "ready",
                                "key": existing.key,
                                "url": format!("/api/clips/{clip_id}/editor/composition-preview/{}/video", existing.key),
                                "frameCount": existing.frame_count,
                            })),
                        )
                            .into_response());
                    }
                    store.compositions.remove(&plan.key);
                } else if existing.status == "preparing" {
                    return Ok((
                        StatusCode::ACCEPTED,
                        Json(json!({ "status": "preparing", "key": plan.key })),
                    )
                        .into_response());
                }
            }
        }

        let superseded: Vec<String> = store
            .compositions
            .iter()
            .filter(|(k, e)| e.clip_id == clip_id && e.status == "preparing" && *k != &plan.key)
            .map(|(k, _)| k.clone())
            .collect();
        for old_key in superseded {
            if let Some(old) = store.compositions.remove(&old_key) {
                if let Some(c) = old.cancel {
                    c.cancel();
                }
            }
        }
    }

    let Ok(permit) = state.0.composition_slots.clone().try_acquire_owned() else {
        return Ok((
            StatusCode::ACCEPTED,
            Json(json!({ "status": "preparing", "key": plan.key })),
        )
            .into_response());
    };

    fs::create_dir_all(clips_dir.join(COMPOSITION_BUCKET))?;
    let relative_path = format!("{COMPOSITION_BUCKET}/{}.mp4", plan.key);
    let mut prep_job = plan.job;
    prep_job.editor_composition_prep = Some(EditorCompositionPrepJob {
        out_path: relative_path.clone(),
        max_width: Some(540),
        max_height: None,
        primary_timeline_offset: (plan.primary_segment_map.is_none() && plan.primary_offset > 0.)
            .then_some(plan.primary_offset),
        primary_segment_map: plan.primary_segment_map,
    });

    let cancel = state.0.stop.child_token();
    let entry = CompositionEntry {
        key: plan.key.clone(),
        clip_id: clip_id.clone(),
        revision,
        settings_signature: plan.settings_signature,
        relative_path: relative_path.clone(),
        frame_count: plan.expected_frames,
        status: "preparing",
        code: None,
        analysis: None,
        secondary_trim_shifts: plan.secondary_trim_shifts,
        generations: plan.generations,
        cancel: Some(cancel.clone()),
        updated_at: Instant::now(),
    };
    state
        .0
        .editor_nle
        .write()
        .unwrap_or_else(|e| e.into_inner())
        .compositions
        .insert(plan.key.clone(), entry);

    let key = plan.key.clone();
    let bg_state = state.clone();
    tokio::spawn(async move {
        let res = async {
            let pipeline = bg_state.base_pipeline()?;
            let out = pipeline
                .run_job(&prep_job, &cancel, |_: JobProgress| std::future::ready(()))
                .await?;
            let comp = out
                .editor_composition
                .ok_or_else(|| anyhow::anyhow!("missing editor_composition"))?;
            if comp.file != relative_path || comp.frame_count == 0 {
                anyhow::bail!("invalid composition output");
            }
            Ok::<_, anyhow::Error>(comp)
        }
        .await;

        let mut store = bg_state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(current) = store.compositions.get_mut(&key) {
            match res {
                Ok(comp) => {
                    current.frame_count = comp.frame_count;
                    current.analysis = normalize_composition_analysis_origins(
                        comp.analysis,
                        &current.secondary_trim_shifts,
                    );
                    if verify_composition_entry(&bg_state.0.config.clips_dir, current).is_some() {
                        current.status = "ready";
                    } else {
                        current.status = "failed";
                        current.code = Some("composition_file_missing".into());
                    }
                }
                Err(_) => {
                    current.status = "failed";
                    current.code = Some("composition_failed".into());
                }
            }
            current.cancel = None;
            current.updated_at = Instant::now();
        }
        drop(permit);
    });

    Ok((
        StatusCode::ACCEPTED,
        Json(json!({ "status": "preparing", "key": plan.key })),
    )
        .into_response())
}

pub(crate) async fn get_composition_preview(
    State(state): State<AppState>,
    Param((clip_id, key)): Param<(String, String)>,
) -> ApiResult<Json<Value>> {
    if !valid_editor_id(&key) {
        return Err(ApiError::missing());
    }
    let clips_dir = &state.0.config.clips_dir;
    let revision = {
        let db = state.db();
        let ctx = editor::load(&state, &db, &clip_id).map_err(|_| ApiError::missing())?;
        ctx.clip["editorRevision"].as_i64().unwrap_or(0)
    };
    let mut store = state
        .0
        .editor_nle
        .write()
        .unwrap_or_else(|e| e.into_inner());
    store.prune_compositions(clips_dir);
    let Some(entry) = store.compositions.get_mut(&key) else {
        return Err(ApiError::missing());
    };
    if entry.clip_id != clip_id || entry.revision != revision {
        return Err(ApiError::missing());
    }
    if entry.status == "preparing" {
        return Ok(Json(json!({ "status": "preparing", "key": entry.key })));
    }
    if entry.status == "failed" {
        return Ok(Json(json!({
            "status": "failed",
            "key": entry.key,
            "code": entry.code.as_deref().unwrap_or("composition_failed"),
        })));
    }
    if verify_composition_entry(clips_dir, entry).is_none() {
        store.compositions.remove(&key);
        return Err(ApiError::missing());
    }
    entry.updated_at = Instant::now();
    Ok(Json(json!({
        "status": "ready",
        "key": entry.key,
        "url": format!("/api/clips/{clip_id}/editor/composition-preview/{}/video", entry.key),
        "frameCount": entry.frame_count,
    })))
}

pub(crate) async fn stream_composition_preview(
    State(state): State<AppState>,
    Param((clip_id, key)): Param<(String, String)>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    if !valid_editor_id(&key) {
        return Err(ApiError::missing());
    }
    let clips_dir = &state.0.config.clips_dir;
    let revision = {
        let db = state.db();
        let ctx = editor::load(&state, &db, &clip_id).map_err(|_| ApiError::missing())?;
        ctx.clip["editorRevision"].as_i64().unwrap_or(0)
    };
    let rel = {
        let mut store = state
            .0
            .editor_nle
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let Some(entry) = store.compositions.get_mut(&key) else {
            return Err(ApiError::missing());
        };
        if entry.clip_id != clip_id || entry.revision != revision || entry.status != "ready" {
            return Err(ApiError::missing());
        }
        if verify_composition_entry(clips_dir, entry).is_none() {
            store.compositions.remove(&key);
            return Err(ApiError::missing());
        }
        entry.updated_at = Instant::now();
        entry.relative_path.clone()
    };
    let mut res = media::serve(clips_dir, &rel, "video/mp4", &headers, None).await?;
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    Ok(res)
}

pub(crate) fn verify_composition_key_for_save(
    state: &AppState,
    clip_id: &str,
    revision: i64,
    expected_signature: &str,
    key: &str,
) -> ApiResult<Option<EditorCompositionAnalysis>> {
    if !valid_editor_id(key) {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            "composition_stale",
            "Composition preview is stale; refresh preview before saving.",
        ));
    }
    let clips_dir = &state.0.config.clips_dir;
    let store = state.0.editor_nle.read().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = store.compositions.get(key) else {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            "composition_stale",
            "Composition preview is stale; refresh preview before saving.",
        ));
    };
    if entry.status != "ready"
        || entry.clip_id != clip_id
        || entry.revision != revision
        || entry.settings_signature != expected_signature
        || verify_composition_entry(clips_dir, entry).is_none()
    {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            "composition_stale",
            "Composition preview is stale; refresh preview before saving.",
        ));
    }
    Ok(entry.analysis.clone())
}

fn verify_composition_entry(clips_dir: &Path, entry: &CompositionEntry) -> Option<PathBuf> {
    if entry.updated_at.elapsed() > COMPOSITION_TTL {
        return None;
    }
    for g in &entry.generations {
        verify_file_gen(clips_dir, g)?;
    }
    let (abs, _) = inspect_file_gen(clips_dir, &entry.relative_path)?;
    Some(abs)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_composition_signature(
    clip_id: &str,
    revision: i64,
    edl_cuts: &[MediaCutSegment],
    s: &Value,
    public_split: &Value,
    split_timeline: &Value,
    resolved_split_timeline: &Value,
    split_parts: &Value,
) -> String {
    let payload = json!({
        "clipId": clip_id,
        "revision": revision,
        "edl": edl_cuts,
        "aspectRatio": s["aspectRatio"],
        "reframe": s["reframe"],
        "freeCrop": s["freeCrop"],
        "twoSpeakers": s["twoSpeakers"],
        "facecam": s["facecam"],
        "facecamLayout": s["facecamLayout"],
        "splitScreen": public_split,
        "splitTimeline": split_timeline,
        "resolvedSplitTimeline": resolved_split_timeline,
        "splitParts": split_parts,
    });
    keyed_sha256_hex(b"composition-sig-v1", &[payload.to_string().as_bytes()])
}

struct ReadyCompositionPlan {
    key: String,
    settings_signature: String,
    expected_frames: u64,
    primary_offset: f64,
    primary_segment_map: Option<Vec<EditorSourceSegmentMap>>,
    secondary_trim_shifts: HashMap<String, f64>,
    generations: Vec<FileGen>,
    job: JobData,
}

pub(crate) fn compute_secondary_composition_bounds(
    clip_start_sec: Option<f64>,
    clip_end_sec: Option<f64>,
    cache_origin_sec: f64,
) -> (f64, Option<f64>, f64) {
    let round3 = |v: f64| (v * 1000.).round() / 1000.;
    let clip_origin = clip_start_sec.filter(|v| v.is_finite()).unwrap_or(0.).max(0.);
    let cache_origin = if cache_origin_sec.is_finite() {
        cache_origin_sec.max(0.)
    } else {
        0.
    };
    let local_start = round3((clip_origin - cache_origin).max(0.));
    let local_end = clip_end_sec
        .filter(|v| v.is_finite())
        .map(|e| round3(e - cache_origin).max(local_start + 0.05));
    let trim_shift = round3((cache_origin - clip_origin).max(0.));
    (local_start, local_end, trim_shift)
}

pub(crate) fn normalize_composition_analysis_origins(
    mut analysis: Option<EditorCompositionAnalysis>,
    trim_shifts: &HashMap<String, f64>,
) -> Option<EditorCompositionAnalysis> {
    if trim_shifts.is_empty() {
        return analysis;
    }
    let round3 = |v: f64| (v * 1000.).round() / 1000.;
    if let Some(ref mut a) = analysis {
        if let Some(ref mut timeline) = a.split_timeline {
            for seg in timeline.iter_mut() {
                if let Some(&shift) = trim_shifts.get(&seg.clip_id).filter(|&&s| s > 0.) {
                    seg.source_start_sec =
                        Some(round3(seg.source_start_sec.unwrap_or(0.) + shift));
                    if let Some(end) = seg.source_end_sec {
                        seg.source_end_sec = Some(round3(end + shift));
                    }
                }
            }
        }
    }
    analysis
}

enum CompositionPlanOutcome {
    Unavailable(&'static str),
    Ready(ReadyCompositionPlan),
}

async fn build_composition_plan(
    state: &AppState,
    clip_id: &str,
    ctx: &editor::Context,
    s: &mut Value,
    revision: i64,
) -> ApiResult<CompositionPlanOutcome> {
    let clips_dir = &state.0.config.clips_dir;
    let edl_cuts = editor::effective_cuts_from_settings(s);
    let expected_frames: u64 = edl_cuts
        .iter()
        .map(|c| MediaCutSegment::frames(c.start_sec, c.end_sec))
        .sum();
    let start = edl_cuts[0].start_sec;
    let end = edl_cuts.last().unwrap().end_sec;

    let (
        local_primary_rel,
        mut split,
        three_panel,
        resolved_three_ranges,
        split_timeline,
        split_parts,
    ) = {
        let db = state.db();
        let known_duration = ctx.job["primarySource"]["durationSec"].as_f64();
        if known_duration.is_some_and(|d| end > d + 0.001) {
            return Err(ApiError::bad("Trim range exceeds source duration"));
        }
        let local_rel = editor::primary_local_source(state, &db, &ctx.job)?;
        if local_rel.is_none() && editor_source::needs_prepared_primary(&ctx.job["primarySource"]) {
            source_url(&ctx.job["url"])?;
        }
        let mut split = jobs::resolve_split(
            &db,
            &s["splitScreen"],
            &jobs::SplitOpts {
                aspect_ratio: s["aspectRatio"].as_str().unwrap_or("9:16"),
                facecam: s["facecam"] == true,
                two_speakers: s["twoSpeakers"] == true,
                allow_partial_three_panel: true,
                original_split: Some(&ctx.job["splitScreen"]),
            },
        )?;
        let three_panel = split["layout"] == "three_panel";
        if let Some(clips) = split.get_mut("clips").and_then(Value::as_array_mut) {
            for c in clips.iter_mut() {
                if c["kind"] != "url" {
                    if c["kind"] == "clip" && c["clipId"] == ctx.clip["id"] {
                        return Err(ApiError::bad(
                            "A clip cannot use its own render as a source",
                        ));
                    }
                    c["filePath"] = json!(editor::local_source(state, &db, c)?);
                }
            }
        }
        let split_cfg: Option<dartclip_core::models::SplitScreenConfig> =
            if split["enabled"] == true {
                serde_json::from_value(split.clone()).ok()
            } else {
                None
            };
        let split_parts = if !s["splitParts"].is_null() {
            let parts: Vec<dartclip_core::models::SplitPart> =
                serde_json::from_value(s["splitParts"].clone())
                    .map_err(|_| ApiError::bad("Invalid splitParts"))?;
            let normalized = dartclip_core::models::SplitPart::validate_and_normalize(
                &parts,
                &edl_cuts,
                split_cfg.as_ref(),
                true,
            )
            .map_err(|e| ApiError::bad(format!("Invalid splitParts: {e}")))?;
            json!(normalized)
        } else {
            Value::Null
        };
        let mut base_ranges = json!([{
            "start": start,
            "end": end,
        }]);
        if edl_cuts.len() > 1 {
            base_ranges[0]["primarySegments"] = json!(edl_cuts);
        }
        let resolved_three = if split["enabled"] == true && three_panel {
            if !split_parts.is_null() {
                base_ranges[0]["splitParts"] = split_parts.clone();
            } else if let Some(images) = ctx.range.get("panelImages") {
                base_ranges[0]["panelImages"] = images.clone();
            }
            match jobs::resolve_three_panel_ranges(&db, &base_ranges, &split) {
                Ok(r) => Some(r),
                Err(_) => {
                    return Ok(CompositionPlanOutcome::Unavailable(
                        "three_panel_incomplete",
                    ))
                }
            }
        } else {
            None
        };
        let valid_split = split["enabled"] == true && !three_panel;
        let owns_clip = |cid: &Value| {
            split["clips"]
                .as_array()
                .is_some_and(|cs| cs.iter().any(|c| c["id"] == *cid))
        };
        let split_timeline = if valid_split && split_parts.is_null() && !s["splitTimeline"].is_null()
        {
            let cuts: Vec<dartclip_core::models::SplitScreenSegment> =
                serde_json::from_value(s["splitTimeline"].clone())
                    .map_err(|_| ApiError::bad("Invalid splitTimeline"))?;
            if !dartclip_core::models::SplitScreenSegment::valid_manual_timeline(&cuts)
                || cuts.iter().any(|cut| !owns_clip(&json!(cut.clip_id)))
            {
                return Err(ApiError::bad("Invalid splitTimeline"));
            }
            s["splitTimeline"].clone()
        } else {
            Value::Null
        };
        (
            local_rel,
            split,
            three_panel,
            resolved_three,
            split_timeline,
            split_parts,
        )
    };

    let mut public_split = split.clone();
    editor::public(&mut public_split);
    let same_trim = Some(start) == ctx.settings["start"].as_f64()
        && Some(end) == ctx.settings["end"].as_f64()
        && s.get("primarySegments") == ctx.settings.get("primarySegments");
    let resolved_split_timeline = if split["enabled"] == true
        && !three_panel
        && split_parts.is_null()
        && split_timeline.is_null()
        && same_trim
        && editor::broll_program_inputs_unchanged(&ctx.settings["splitScreen"], &public_split)
    {
        ctx.range
            .get("resolvedSplitTimeline")
            .or_else(|| ctx.settings.get("resolvedSplitTimeline"))
            .and_then(Value::as_array)
            .filter(|cuts| {
                !cuts.is_empty()
                    && cuts.iter().all(|cut| {
                        public_split["clips"]
                            .as_array()
                            .is_some_and(|clips| clips.iter().any(|c| c["id"] == cut["clipId"]))
                    })
            })
            .map(|cuts| json!(cuts))
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let settings_signature = compute_composition_signature(
        clip_id,
        revision,
        &edl_cuts,
        s,
        &public_split,
        &split_timeline,
        &resolved_split_timeline,
        &split_parts,
    );

    let mut generations: Vec<FileGen> = Vec::new();
    let mut primary_offset = 0.0;
    let mut primary_segment_map: Option<Vec<EditorSourceSegmentMap>> = None;
    let primary_source_val: Value;

    if let Some(rel) = local_primary_rel {
        if ctx.job["primarySource"]["clipId"].as_str() == Some(clip_id) {
            return Err(ApiError::bad(
                "A clip cannot use its own render as a source",
            ));
        }
        let Some((_, gen)) = inspect_file_gen(clips_dir, &rel) else {
            return Ok(CompositionPlanOutcome::Unavailable("source_unavailable"));
        };
        generations.push(gen);
        let mut p = ctx.job["primarySource"].clone();
        p["filePath"] = json!(rel);
        primary_source_val = p;
    } else if editor_source::needs_prepared_primary(&ctx.job["primarySource"]) {
        let url = ctx.job["url"].as_str().unwrap_or_default();
        let covering = state
            .0
            .editor_source
            .write()
            .await
            .find_covering_for_cuts(clips_dir, url, &edl_cuts);
        let Some(cov) = covering else {
            return Ok(CompositionPlanOutcome::Unavailable("source_preparing"));
        };
        let Some((_, gen)) = inspect_file_gen(clips_dir, &cov.relative_path) else {
            return Ok(CompositionPlanOutcome::Unavailable("source_preparing"));
        };
        generations.push(gen);
        primary_offset = cov.origin_sec;
        primary_segment_map = cov.segment_map;
        primary_source_val = json!({
            "kind": "upload",
            "filePath": cov.relative_path,
            "durationSec": cov.duration_sec,
        });
    } else {
        return Ok(CompositionPlanOutcome::Unavailable("source_unavailable"));
    }

    let mut ranges = resolved_three_ranges.unwrap_or_else(|| {
        let mut r = json!([{ "start": start, "end": end }]);
        if edl_cuts.len() > 1 {
            r[0]["primarySegments"] = json!(edl_cuts);
        }
        r
    });

    let mut sec_offsets: HashMap<String, f64> = HashMap::new();
    if split["enabled"] == true {
        if three_panel {
            if let Some(clips) = split["clips"].as_array() {
                for c in clips {
                    let Some(fp) = c["filePath"].as_str() else {
                        return Ok(CompositionPlanOutcome::Unavailable(
                            "three_panel_incomplete",
                        ));
                    };
                    let Some((_, gen)) = inspect_file_gen(clips_dir, fp) else {
                        return Ok(CompositionPlanOutcome::Unavailable(
                            "three_panel_incomplete",
                        ));
                    };
                    generations.push(gen);
                }
            }
            for side in ["top", "bottom"] {
                if let Some(fp) = ranges[0]["panelImages"][side]["filePath"].as_str() {
                    let Some((_, gen)) = inspect_file_gen(clips_dir, fp) else {
                        return Ok(CompositionPlanOutcome::Unavailable(
                            "three_panel_incomplete",
                        ));
                    };
                    generations.push(gen);
                }
            }
            if let Some(parts) = ranges[0]["splitParts"].as_array() {
                for part in parts {
                    for side in ["top", "bottom"] {
                        if let Some(fp) = part["panelImages"][side]["filePath"].as_str() {
                            let Some((_, gen)) = inspect_file_gen(clips_dir, fp) else {
                                return Ok(CompositionPlanOutcome::Unavailable(
                                    "three_panel_incomplete",
                                ));
                            };
                            generations.push(gen);
                        }
                    }
                }
            }
        } else {
            if let Some(clips) = split.get_mut("clips").and_then(Value::as_array_mut) {
                for c in clips.iter_mut() {
                    let sec_id = c["id"].as_str().unwrap_or_default().to_owned();
                    if c["kind"] != "url" {
                        let Some(fp) = c["filePath"].as_str() else {
                            return Ok(CompositionPlanOutcome::Unavailable(
                                "secondary_source_unavailable",
                            ));
                        };
                        let Some((_, gen)) = inspect_file_gen(clips_dir, fp) else {
                            return Ok(CompositionPlanOutcome::Unavailable(
                                "secondary_source_unavailable",
                            ));
                        };
                        generations.push(gen);
                    } else {
                        let Some(url) = c["url"].as_str() else {
                            return Ok(CompositionPlanOutcome::Unavailable(
                                "secondary_source_unavailable",
                            ));
                        };
                        let effective_timeline = if !split_timeline.is_null() {
                            &split_timeline
                        } else {
                            &resolved_split_timeline
                        };
                        let bounds = editor::secondary_prep_range(s, effective_timeline, c)?;
                        let covering = state.0.editor_source.write().await.find_covering(
                            clips_dir,
                            url,
                            bounds,
                            Some(&sec_id),
                        );
                        let Some((_, rel, origin, _)) = covering else {
                            return Ok(CompositionPlanOutcome::Unavailable(
                                "secondary_source_preparing",
                            ));
                        };
                        let Some((_, gen)) = inspect_file_gen(clips_dir, &rel) else {
                            return Ok(CompositionPlanOutcome::Unavailable(
                                "secondary_source_preparing",
                            ));
                        };
                        generations.push(gen);
                        let (reb_start, reb_end, trim_shift) =
                            compute_secondary_composition_bounds(
                                c["startSec"].as_f64(),
                                c["endSec"].as_f64(),
                                origin,
                            );
                        if trim_shift > 0. {
                            sec_offsets.insert(sec_id.clone(), trim_shift);
                        }
                        let media_type = c["mediaType"].clone();
                        let description = c["description"].clone();
                        *c = json!({
                            "id": sec_id,
                            "kind": "upload",
                            "label": c["label"],
                            "filePath": rel,
                            "startSec": reb_start,
                        });
                        if !media_type.is_null() {
                            c["mediaType"] = media_type;
                        }
                        if !description.is_null() {
                            c["description"] = description;
                        }
                        if let Some(re) = reb_end {
                            c["endSec"] = json!(re);
                        }
                    }
                }
            }
            if !split_parts.is_null() {
                let mut rebased = split_parts.clone();
                if !sec_offsets.is_empty() {
                    let round3 = |v: f64| (v * 1000.).round() / 1000.;
                    if let Some(parts) = rebased.as_array_mut() {
                        for part in parts.iter_mut() {
                            if part["kind"] != "broll" {
                                continue;
                            }
                            if let Some(arr) = part["splitTimeline"].as_array_mut() {
                                for seg in arr.iter_mut() {
                                    if let Some(cid) = seg["clipId"].as_str() {
                                        if let Some(&shift) =
                                            sec_offsets.get(cid).filter(|&&s| s > 0.)
                                        {
                                            let rs = round3(
                                                (seg["sourceStartSec"].as_f64().unwrap_or(shift)
                                                    - shift)
                                                    .max(0.),
                                            );
                                            seg["sourceStartSec"] = json!(rs);
                                            if let Some(re) = seg["sourceEndSec"].as_f64() {
                                                seg["sourceEndSec"] =
                                                    json!(round3(re - shift).max(rs + 0.05));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                ranges[0]["splitParts"] = rebased;
            } else if !split_timeline.is_null() {
                let mut rebased = split_timeline.clone();
                if !sec_offsets.is_empty() {
                    if let Some(arr) = rebased.as_array_mut() {
                        let round3 = |v: f64| (v * 1000.).round() / 1000.;
                        for seg in arr.iter_mut() {
                            if let Some(cid) = seg["clipId"].as_str() {
                                if let Some(&shift) = sec_offsets.get(cid).filter(|&&s| s > 0.) {
                                    let rs = round3(
                                        (seg["sourceStartSec"].as_f64().unwrap_or(shift) - shift)
                                            .max(0.),
                                    );
                                    seg["sourceStartSec"] = json!(rs);
                                    if let Some(re) = seg["sourceEndSec"].as_f64() {
                                        seg["sourceEndSec"] =
                                            json!(round3(re - shift).max(rs + 0.05));
                                    }
                                }
                            }
                        }
                    }
                }
                ranges[0]["splitTimeline"] = rebased;
            } else if !resolved_split_timeline.is_null() {
                let mut rebased = resolved_split_timeline.clone();
                if !sec_offsets.is_empty() {
                    if let Some(arr) = rebased.as_array_mut() {
                        let round3 = |v: f64| (v * 1000.).round() / 1000.;
                        for seg in arr.iter_mut() {
                            if let Some(cid) = seg["clipId"].as_str() {
                                if let Some(&shift) = sec_offsets.get(cid).filter(|&&s| s > 0.) {
                                    let rs = round3(
                                        (seg["sourceStartSec"].as_f64().unwrap_or(shift) - shift)
                                            .max(0.),
                                    );
                                    seg["sourceStartSec"] = json!(rs);
                                    if let Some(re) = seg["sourceEndSec"].as_f64() {
                                        seg["sourceEndSec"] =
                                            json!(round3(re - shift).max(rs + 0.05));
                                    }
                                }
                            }
                        }
                    }
                }
                ranges[0]["resolvedSplitTimeline"] = rebased;
            }
        }
    }

    let gen_summary: Vec<String> = generations
        .iter()
        .map(|g| {
            format!(
                "{}:{}:{}:{}:{}",
                g.relative_path, g.dev, g.ino, g.size, g.mtime_ms
            )
        })
        .collect();
    let key_hex = keyed_sha256_hex(
        b"local-composition-v1",
        &[
            settings_signature.as_bytes(),
            gen_summary.join("|").as_bytes(),
        ],
    );
    let key = format!("comp_{}", &key_hex[..40]);

    let raw_job = json!({
        "jobId": format!("local-comp-{}", id()),
        "url": ctx.job["url"],
        "primarySource": primary_source_val,
        "splitScreen": if split["enabled"] == true { split } else { Value::Null },
        "mode": "manual",
        "reframe": s["reframe"],
        "freeCrop": s["freeCrop"],
        "captions": false,
        "twoSpeakers": s["twoSpeakers"],
        "facecam": s["facecam"],
        "facecamLayout": s["facecamLayout"],
        "aspectRatio": s["aspectRatio"],
        "params": { "clipCount": 1, "targetDurationSec": (expected_frames as f64 / 30.).max(0.2) },
        "ranges": ranges,
        "editorTimelineVersion": 1,
    });
    let mut job = JobData::from_json(raw_job).map_err(ApiError::bad)?;
    if job
        .primary_source
        .as_ref()
        .is_some_and(|p| p.kind == MediaSourceKind::Url)
    {
        return Ok(CompositionPlanOutcome::Unavailable("source_preparing"));
    }
    job.editor_caption_source = ctx.caption_source.clone();

    Ok(CompositionPlanOutcome::Ready(ReadyCompositionPlan {
        key,
        settings_signature,
        expected_frames,
        primary_offset,
        primary_segment_map,
        secondary_trim_shifts: sec_offsets,
        generations,
        job,
    }))
}

#[cfg(test)]
mod composition_origin_tests {
    use super::normalize_composition_analysis_origins;
    use dartclip_core::models::{EditorCompositionAnalysis, SplitScreenSegment};
    use std::collections::HashMap;

    #[test]
    fn published_analysis_shifts_proxy_offsets_back_to_source_coordinates() {
        let mut shifts = HashMap::new();
        shifts.insert("b1".into(), 12.);
        let analysis = EditorCompositionAnalysis {
            split_timeline: Some(vec![SplitScreenSegment {
                at_start: 0.,
                at_end: 2.,
                clip_id: "b1".into(),
                source_start_sec: Some(3.),
                source_end_sec: Some(4.),
                reason: None,
            }]),
            ..EditorCompositionAnalysis::default()
        };
        let normalized = normalize_composition_analysis_origins(Some(analysis), &shifts).unwrap();
        let seg = &normalized.split_timeline.unwrap()[0];
        assert_eq!(seg.source_start_sec, Some(15.));
        assert_eq!(seg.source_end_sec, Some(16.));

        let unchanged = EditorCompositionAnalysis {
            split_timeline: Some(vec![SplitScreenSegment {
                at_start: 0.,
                at_end: 1.,
                clip_id: "b1".into(),
                source_start_sec: Some(1.),
                source_end_sec: None,
                reason: None,
            }]),
            ..EditorCompositionAnalysis::default()
        };
        let same = normalize_composition_analysis_origins(Some(unchanged), &HashMap::new()).unwrap();
        assert_eq!(same.split_timeline.unwrap()[0].source_start_sec, Some(1.));
    }
}
