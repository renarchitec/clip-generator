use super::*;
pub(crate) use dartclip_core::editor_source_cache::format_range_key;
use dartclip_core::{
    editor_source_cache::{fingerprint, CACHE_CAP, CACHE_DIRECTORY, CACHE_TTL},
    models::EditorSourceRequest,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime},
};
use uuid::Uuid;

const EDITOR_SOURCE_BUCKET: &str = ".editor-source";
const CACHE_DIR: &str = "cache";
const STAGING_DIR: &str = "staging";
const STATE_TTL: Duration = Duration::from_secs(60 * 60);
const STATE_CAP: usize = 200;
const WORK_WAIT: Duration = Duration::from_secs(8 * 60);
const SETTLE_AFTER_CANCEL: Duration = Duration::from_secs(120);
const GENERIC_PREP_FAIL: &str = "Video sumber asli tidak dapat disiapkan. Coba lagi.";
pub(crate) const MAX_SECONDARY_EDITOR_SPAN_SEC: f64 = 900.;

#[derive(Default)]
pub(crate) struct Store {
    states: HashMap<String, PrepState>,
    flights: HashMap<String, SharedFlight>,
    slot_flights: HashMap<String, String>,
    cache_index: Option<HashMap<String, CacheMeta>>,
    cache_modified_at: Option<SystemTime>,
}

struct PrepState {
    file_path: Option<String>,
    updated_at: Instant,
}

struct SharedFlight {
    url: String,
    start_sec: f64,
    end_sec: f64,
    cancel: CancellationToken,
    waiters: HashMap<String, String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheMeta {
    url: String,
    start_sec: f64,
    end_sec: f64,
    duration_sec: f64,
    reached_eof: bool,
}

impl CacheMeta {
    fn valid(&self) -> bool {
        self.start_sec.is_finite()
            && self.start_sec >= 0.
            && self.end_sec.is_finite()
            && self.end_sec > self.start_sec
            && self.duration_sec.is_finite()
            && self.duration_sec > 0.
    }
}

pub(crate) struct ResolvedSource {
    pub source_url: Option<String>,
    pub source_timeline_offset: Option<f64>,
    pub source_prep: Option<Value>,
}

pub(crate) fn needs_prepared_primary(primary: &Value) -> bool {
    primary
        .get("kind")
        .and_then(|k| k.as_str())
        .unwrap_or("url")
        == "url"
}

pub fn source_fingerprint(url: &str, start_sec: f64, end_sec: f64) -> String {
    fingerprint(url, start_sec, end_sec, None, None)
}

fn prep_state_key(clip_id: &str, fingerprint: &str) -> String {
    format!("{clip_id}:{fingerprint}")
}

pub(crate) const WORKSPACE_SCOPE: &str = "workspace";

pub(crate) fn stream_path(clip_id: &str, fingerprint: &str) -> String {
    if clip_id == WORKSPACE_SCOPE {
        format!("/api/editor/preview-source/{fingerprint}")
    } else {
        format!("/api/clips/{clip_id}/editor/source/{fingerprint}")
    }
}

fn cache_relative(fingerprint: &str) -> String {
    format!("{EDITOR_SOURCE_BUCKET}/{CACHE_DIR}/{fingerprint}/source.mp4")
}

fn staging_relative(run_id: &str) -> String {
    format!("{EDITOR_SOURCE_BUCKET}/{STAGING_DIR}/{run_id}/source.mp4")
}

fn valid_fingerprint(fingerprint: &str) -> bool {
    fingerprint.len() == 32 && fingerprint.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn resolve_prep_range(
    settings: &Value,
    source_start: Option<f64>,
    source_end: Option<f64>,
) -> ApiResult<(f64, f64)> {
    match (source_start, source_end) {
        (None, None) => {
            let (Some(start), Some(end)) = (settings["start"].as_f64(), settings["end"].as_f64())
            else {
                return Err(ApiError::bad("Missing trim range"));
            };
            Ok((start, end))
        }
        (Some(start), Some(end)) => {
            if !start.is_finite() || !end.is_finite() || start < 0. || end <= start {
                return Err(ApiError::bad("Rentang pratinjau sumber tidak valid."));
            }
            Ok((start, end))
        }
        _ => Err(ApiError::bad(
            "sourceStart dan sourceEnd harus diisi bersamaan.",
        )),
    }
}

pub(crate) fn parse_range_query(
    source_start: Option<&str>,
    source_end: Option<&str>,
) -> ApiResult<Option<(f64, f64)>> {
    match (source_start, source_end) {
        (None, None) => Ok(None),
        (Some(start), Some(end)) => {
            let start = start
                .parse::<f64>()
                .map_err(|_| ApiError::bad("Rentang pratinjau sumber tidak valid."))?;
            let end = end
                .parse::<f64>()
                .map_err(|_| ApiError::bad("Rentang pratinjau sumber tidak valid."))?;
            if !start.is_finite() || !end.is_finite() || start < 0. || end <= start {
                return Err(ApiError::bad("Rentang pratinjau sumber tidak valid."));
            }
            Ok(Some((start, end)))
        }
        _ => Err(ApiError::bad(
            "sourceStart dan sourceEnd harus diisi bersamaan.",
        )),
    }
}

pub(crate) fn parse_range_body(body: &Value) -> ApiResult<(f64, f64)> {
    let (Some(start), Some(end)) = (body.get("start"), body.get("end")) else {
        return Err(ApiError::bad("Rentang pratinjau sumber tidak valid."));
    };
    let start = start
        .as_f64()
        .or_else(|| start.as_str().and_then(|s| s.parse().ok()))
        .ok_or_else(|| ApiError::bad("Rentang pratinjau sumber tidak valid."))?;
    let end = end
        .as_f64()
        .or_else(|| end.as_str().and_then(|s| s.parse().ok()))
        .ok_or_else(|| ApiError::bad("Rentang pratinjau sumber tidak valid."))?;
    if !start.is_finite() || !end.is_finite() || start < 0. || end <= start {
        return Err(ApiError::bad("Rentang pratinjau sumber tidak valid."));
    }
    Ok((start, end))
}

fn round_sec(sec: f64) -> f64 {
    (sec * 1000.).round() / 1000.
}

/// Nudge headroom around the requested range; each extra second is downloaded and encoded.
const PRIMARY_PREVIEW_PAD_SEC: f64 = 15.;

fn padded_download_range(start: f64, end: f64, pad: f64, max_span: f64) -> (f64, f64) {
    if end - start >= max_span {
        return (round_sec(start), round_sec(end.min(start + 1800.)));
    }
    let dl_start = 0_f64.max(start - pad);
    (
        round_sec(dl_start),
        round_sec((dl_start + max_span).min(end + pad)),
    )
}

fn covers(start: f64, end: f64, req_start: f64, req_end: f64, reached_eof: bool) -> bool {
    start <= req_start + 0.05 && (end >= req_end - 0.05 || reached_eof)
}

impl Store {
    pub(crate) async fn resolve_for_get(
        &mut self,
        state: &AppState,
        clip_id: &str,
        url: &str,
        start_sec: f64,
        end_sec: f64,
        secondary_clip_id: Option<&str>,
    ) -> ResolvedSource {
        self.resolve(
            state,
            clip_id,
            url,
            (start_sec, end_sec),
            secondary_clip_id,
            false,
        )
    }

    pub(crate) async fn retry_prepare(
        &mut self,
        state: &AppState,
        clip_id: &str,
        url: &str,
        start_sec: f64,
        end_sec: f64,
        secondary_clip_id: Option<&str>,
    ) -> Value {
        self.resolve(
            state,
            clip_id,
            url,
            (start_sec, end_sec),
            secondary_clip_id,
            true,
        )
        .source_prep
        .unwrap_or_default()
    }

    pub(crate) fn resolve(
        &mut self,
        state: &AppState,
        clip_id: &str,
        url: &str,
        (start, end): (f64, f64),
        secondary_clip_id: Option<&str>,
        retry: bool,
    ) -> ResolvedSource {
        let workspace = clip_id == WORKSPACE_SCOPE;
        let end = if workspace || secondary_clip_id.is_some() {
            end.min(start + MAX_SECONDARY_EDITOR_SPAN_SEC)
        } else {
            end
        };
        let root = &state.0.config.clips_dir;
        self.prune_cache(root);
        self.prune_states();
        let exact = fingerprint(url, start, end, secondary_clip_id, None);
        let range_key = format_range_key(start, end);
        let slot = match secondary_clip_id {
            Some(id) => format!("{clip_id}:secondary:{id}"),
            None => format!("{clip_id}:primary"),
        };
        let pad = if secondary_clip_id.is_some() {
            0.
        } else {
            PRIMARY_PREVIEW_PAD_SEC.min((900. - (end - start)).max(0.))
        };
        let (dl_start, dl_end) = padded_download_range(start, end, pad, 900.);
        let download_fp = fingerprint(url, dl_start, dl_end, secondary_clip_id, None);
        if let Some((fingerprint, relative, meta)) =
            self.find_cache(root, &exact, &download_fp, url, (start, end), workspace)
        {
            self.detach_slot(&slot);
            self.states.insert(
                prep_state_key(clip_id, &fingerprint),
                PrepState {
                    file_path: Some(relative),
                    updated_at: Instant::now(),
                },
            );
            let offset = meta.as_ref().map_or(start, |meta| meta.start_sec);
            let mut prep = json!({
                "status": "ready", "rangeKey": range_key,
                "coveredStartSec": offset,
                "coveredEndSec": meta.as_ref().map_or(end, |meta| meta.end_sec),
            });
            if meta.is_some_and(|meta| meta.reached_eof) {
                prep["reachedEof"] = json!(true);
            }
            return ResolvedSource {
                source_url: Some(stream_path(clip_id, &fingerprint)),
                source_timeline_offset: Some(offset),
                source_prep: Some(prep),
            };
        }

        let response = |error: Option<&str>| ResolvedSource {
            source_url: None,
            source_timeline_offset: Some(start),
            source_prep: Some(match error {
                Some(error) => json!({"status":"failed","rangeKey":range_key,"error":error}),
                None => json!({"status":"preparing","rangeKey":range_key}),
            }),
        };
        let state_key = prep_state_key(clip_id, &exact);
        let covering = self.flights.iter().find_map(|(fp, flight)| {
            (!flight.cancel.is_cancelled()
                && flight.url == url
                && (!workspace
                    || flight.end_sec - flight.start_sec <= MAX_SECONDARY_EDITOR_SPAN_SEC)
                && (fp == &download_fp
                    || covers(flight.start_sec, flight.end_sec, start, end, false)))
            .then(|| fp.clone())
        });
        if let Some(fp) = covering {
            if self.slot_flights.get(&slot) != Some(&fp) {
                self.detach_slot(&slot);
            }
            self.slot_flights.insert(slot.clone(), fp.clone());
            self.flights
                .get_mut(&fp)
                .unwrap()
                .waiters
                .insert(slot, state_key);
            return response(None);
        }
        self.detach_slot(&slot);
        if self
            .states
            .get(&state_key)
            .is_some_and(|state| state.file_path.is_none())
        {
            if !retry {
                return response(Some(GENERIC_PREP_FAIL));
            }
            self.states.remove(&state_key);
        }
        if self.flights.contains_key(&download_fp) {
            return response(None);
        }
        let permit = match state.0.editor_source_slots.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => return response(None),
        };
        self.states.remove(&state_key);
        let cancel = CancellationToken::new();
        self.slot_flights.insert(slot.clone(), download_fp.clone());
        self.flights.insert(
            download_fp.clone(),
            SharedFlight {
                url: url.to_owned(),
                start_sec: dl_start,
                end_sec: dl_end,
                cancel: cancel.clone(),
                waiters: HashMap::from([(slot, state_key)]),
            },
        );
        let app = state.clone();
        let request = EditorSourceRequest {
            url: url.to_owned(),
            start_sec: dl_start,
            end_sec: dl_end,
            out_path: staging_relative(&Uuid::new_v4().to_string()),
        };
        tokio::spawn(async move {
            let result = run_prepare(&app, &request, &cancel).await;
            let mut store = app.0.editor_source.write().await;
            let meta = result.and_then(|staged| {
                if cancel.is_cancelled() {
                    return None;
                }
                store
                    .promote(&app.0.config.clips_dir, &download_fp, &request, staged)
                    .ok()
            });
            drop(permit);
            store.finish_flight(&download_fp, meta);
        });
        response(None)
    }

    fn detach_slot(&mut self, slot: &str) {
        let Some(fp) = self.slot_flights.remove(slot) else {
            return;
        };
        let Some(flight) = self.flights.get_mut(&fp) else {
            return;
        };
        flight.waiters.remove(slot);
        if flight.waiters.is_empty() {
            flight.cancel.cancel();
        }
    }

    fn finish_flight(&mut self, fingerprint: &str, meta: Option<CacheMeta>) {
        if let Some(flight) = self.flights.remove(fingerprint) {
            for (slot, state_key) in flight.waiters {
                self.slot_flights.remove(&slot);
                if meta.is_none() {
                    self.states.insert(
                        state_key,
                        PrepState {
                            file_path: None,
                            updated_at: Instant::now(),
                        },
                    );
                }
            }
        }
        if let Some(meta) = meta {
            self.cache_index
                .get_or_insert_with(HashMap::new)
                .insert(fingerprint.to_owned(), meta);
        }
    }

    pub(crate) fn find_covering(
        &mut self,
        clips_dir: &Path,
        url: &str,
        (start, end): (f64, f64),
        secondary_clip_id: Option<&str>,
    ) -> Option<(String, String, f64, f64)> {
        let clamped_end = if secondary_clip_id.is_some() {
            end.min(start + MAX_SECONDARY_EDITOR_SPAN_SEC)
        } else {
            end
        };
        let exact = fingerprint(url, start, clamped_end, secondary_clip_id, None);
        let pad = if secondary_clip_id.is_some() {
            0.
        } else {
            PRIMARY_PREVIEW_PAD_SEC.min((900. - (clamped_end - start)).max(0.))
        };
        let (dl_start, dl_end) = padded_download_range(start, clamped_end, pad, 900.);
        let download_fp = fingerprint(url, dl_start, dl_end, secondary_clip_id, None);
        let (fp, rel, meta) = self.find_cache(
            clips_dir,
            &exact,
            &download_fp,
            url,
            (start, clamped_end),
            secondary_clip_id.is_some(),
        )?;
        let origin = meta.as_ref().map_or(start, |m| m.start_sec);
        let dur = meta
            .as_ref()
            .map_or((clamped_end - start).max(0.1), |m| m.duration_sec);
        Some((fp, rel, origin, dur))
    }

    fn find_cache(
        &mut self,
        root: &Path,
        exact: &str,
        download_fp: &str,
        url: &str,
        (start, end): (f64, f64),
        workspace: bool,
    ) -> Option<(String, String, Option<CacheMeta>)> {
        let modified_at = std::fs::metadata(root.join(CACHE_DIRECTORY))
            .and_then(|meta| meta.modified())
            .ok();
        if self.cache_modified_at == modified_at {
            if let Some(found) =
                self.find_indexed_cache(root, exact, download_fp, url, (start, end), workspace)
            {
                return Some(found);
            }
        }
        self.cache_modified_at = modified_at;
        self.cache_index = Some(hydrate_cache_index(root));
        self.find_indexed_cache(root, exact, download_fp, url, (start, end), workspace)
    }

    fn find_indexed_cache(
        &self,
        root: &Path,
        exact: &str,
        download_fp: &str,
        url: &str,
        (start, end): (f64, f64),
        workspace: bool,
    ) -> Option<(String, String, Option<CacheMeta>)> {
        let index = self.cache_index.as_ref()?;
        if let Some(relative) = self.read_cached_file(root, exact) {
            return Some((exact.to_owned(), relative, index.get(exact).cloned()));
        }
        let mut candidates: Vec<_> = index
            .iter()
            .filter(|(_, meta)| {
                meta.url == url
                    && (!workspace
                        || meta.end_sec - meta.start_sec <= MAX_SECONDARY_EDITOR_SPAN_SEC)
                    && covers(meta.start_sec, meta.end_sec, start, end, meta.reached_eof)
            })
            .collect();
        candidates.sort_by(|(_, a), (_, b)| {
            (a.end_sec - a.start_sec).total_cmp(&(b.end_sec - b.start_sec))
        });
        for (fp, meta) in candidates {
            if let Some(relative) = self.read_cached_file(root, fp) {
                return Some((fp.clone(), relative, Some(meta.clone())));
            }
        }
        if end - start > 1800. {
            // The downloader can only serve the first 1800 seconds of wider requests.
            let meta = index.get(download_fp)?.clone();
            return self
                .read_cached_file(root, download_fp)
                .map(|relative| (download_fp.to_owned(), relative, Some(meta)));
        }
        None
    }

    fn promote(
        &self,
        root: &Path,
        fingerprint: &str,
        request: &EditorSourceRequest,
        staged: StagedSource,
    ) -> std::io::Result<CacheMeta> {
        let relative = cache_relative(fingerprint);
        let cache_abs = root.join(relative);
        let cache_dir = cache_abs.parent().unwrap();
        let meta = CacheMeta {
            url: request.url.clone(),
            start_sec: request.start_sec,
            end_sec: round_sec(request.end_sec.min(request.start_sec + staged.duration_sec)),
            duration_sec: staged.duration_sec,
            reached_eof: staged.duration_sec < request.end_sec - request.start_sec - 1.5,
        };
        std::fs::create_dir_all(cache_dir)?;
        std::fs::write(cache_dir.join("meta.json"), serde_json::to_vec(&meta)?)?;
        std::fs::rename(&staged.path, cache_abs)?;
        Ok(meta)
    }

    pub(crate) fn stream_relative(
        &self,
        clips_dir: &Path,
        clip_id: &str,
        fingerprint: &str,
    ) -> ApiResult<String> {
        if !valid_fingerprint(fingerprint) {
            return Err(ApiError::missing());
        }
        let relative = self
            .states
            .get(&prep_state_key(clip_id, fingerprint))
            .filter(|state| state.updated_at.elapsed() <= STATE_TTL)
            .and_then(|state| state.file_path.as_deref())
            .ok_or_else(ApiError::missing)?;
        self.verify_cache_file(clips_dir, relative)
            .ok_or_else(ApiError::missing)?;
        Ok(relative.to_owned())
    }

    fn read_cached_file(&self, clips_dir: &Path, fingerprint: &str) -> Option<String> {
        let rel = cache_relative(fingerprint);
        self.verify_cache_file(clips_dir, &rel).map(|_| rel)
    }

    fn verify_cache_file(&self, clips_dir: &Path, relative: &str) -> Option<PathBuf> {
        let path = media::checked_path(clips_dir, relative).ok()?;
        let meta = std::fs::metadata(&path).ok()?;
        if !meta.is_file() || meta.len() == 0 {
            return None;
        }
        let mtime = meta.modified().ok()?;
        if SystemTime::now()
            .duration_since(mtime)
            .is_ok_and(|age| age > CACHE_TTL)
        {
            let _ = std::fs::remove_dir_all(path.parent()?);
            return None;
        }
        Some(path)
    }

    fn prune_cache(&mut self, clips_dir: &Path) {
        let cache_root = clips_dir.join(EDITOR_SOURCE_BUCKET).join(CACHE_DIR);
        let Ok(entries) = std::fs::read_dir(&cache_root) else {
            return;
        };
        let mut ranked = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with(".seed-") {
                if entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|mtime| mtime.elapsed().ok())
                    .is_some_and(|age| age > CACHE_TTL)
                {
                    let _ = std::fs::remove_dir_all(entry.path());
                }
                continue;
            }
            if !valid_fingerprint(&name_str) {
                continue;
            }
            let path = entry.path().join("source.mp4");
            let Ok(meta) = std::fs::metadata(&path) else {
                if let Some(index) = &mut self.cache_index {
                    index.remove(name_str.as_ref());
                }
                if entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|mtime| mtime.elapsed().ok())
                    .is_some_and(|age| age > CACHE_TTL)
                {
                    let _ = std::fs::remove_dir_all(entry.path());
                }
                continue;
            };
            if SystemTime::now()
                .duration_since(meta.modified().unwrap_or(SystemTime::UNIX_EPOCH))
                .is_ok_and(|age| age > CACHE_TTL)
            {
                if let Some(index) = &mut self.cache_index {
                    index.remove(name_str.as_ref());
                }
                let _ = std::fs::remove_dir_all(entry.path());
                continue;
            }
            ranked.push((name, meta.modified().ok()));
        }
        ranked.sort_by_key(|(_, mtime)| *mtime);
        while ranked.len() > CACHE_CAP {
            if let Some((name, _)) = ranked.first() {
                if let Some(index) = &mut self.cache_index {
                    index.remove(name.to_string_lossy().as_ref());
                }
                let _ = std::fs::remove_dir_all(cache_root.join(name));
            }
            ranked.remove(0);
        }
        let staging_root = clips_dir.join(EDITOR_SOURCE_BUCKET).join(STAGING_DIR);
        if let Ok(staging) = std::fs::read_dir(staging_root) {
            for entry in staging.flatten() {
                if let Ok(meta) = entry.metadata() {
                    if SystemTime::now()
                        .duration_since(meta.modified().unwrap_or(SystemTime::UNIX_EPOCH))
                        .is_ok_and(|age| age > Duration::from_secs(2 * 60 * 60))
                    {
                        let _ = std::fs::remove_dir_all(entry.path());
                    }
                }
            }
        }
    }

    fn prune_states(&mut self) {
        let now = Instant::now();
        self.states
            .retain(|_, state| now.duration_since(state.updated_at) <= STATE_TTL);
        while self.states.len() >= STATE_CAP {
            let Some(key) = self
                .states
                .iter()
                .min_by_key(|(_, state)| state.updated_at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            self.states.remove(&key);
        }
    }
}

fn hydrate_cache_index(root: &Path) -> HashMap<String, CacheMeta> {
    let Ok(entries) = std::fs::read_dir(root.join(EDITOR_SOURCE_BUCKET).join(CACHE_DIR)) else {
        return HashMap::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let fingerprint = entry.file_name().into_string().ok()?;
            if !valid_fingerprint(&fingerprint) || !entry.path().join("source.mp4").is_file() {
                return None;
            }
            let meta: CacheMeta =
                serde_json::from_slice(&std::fs::read(entry.path().join("meta.json")).ok()?)
                    .ok()?;
            meta.valid().then_some((fingerprint, meta))
        })
        .collect()
}

struct StagedSource {
    path: PathBuf,
    duration_sec: f64,
    _dir: StagingDir,
}

struct StagingDir(PathBuf);

impl Drop for StagingDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn run_prepare(
    state: &AppState,
    request: &EditorSourceRequest,
    cancel: &CancellationToken,
) -> Option<StagedSource> {
    let root = &state.0.config.clips_dir;
    let staging_dir = root.join(&request.out_path).parent()?.to_owned();
    std::fs::create_dir_all(&staging_dir).ok()?;
    let dir = StagingDir(staging_dir);
    let (pipeline, _) = tokio::select! {
        _ = cancel.cancelled() => return None,
        result = state.pipeline() => result.ok()?,
    };
    let mut work = Box::pin(pipeline.run_editor_source(request, cancel));
    let result = match tokio::time::timeout(WORK_WAIT, work.as_mut()).await {
        Ok(result) => result.ok()?,
        Err(_) => {
            cancel.cancel();
            let _ = tokio::time::timeout(SETTLE_AFTER_CANCEL, work).await;
            return None;
        }
    };
    if result.file != request.out_path
        || !result.duration_sec.is_finite()
        || result.duration_sec <= 0.
        || result.width == 0
        || result.height == 0
        || result.width > 1280
        || result.height > 720
        || result.width % 2 != 0
        || result.height % 2 != 0
    {
        return None;
    }
    let path = media::checked_path(root, &request.out_path).ok()?;
    if path.metadata().ok()?.len() == 0 {
        return None;
    }
    Some(StagedSource {
        path,
        duration_sec: result.duration_sec,
        _dir: dir,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_matches_cloud_contract() {
        assert_eq!(
            source_fingerprint("https://youtube.test/v", 1.0, 9.0),
            "e0fb479fbe85d727c043d4ac5aadf7be"
        );
    }

    fn app(root: &Path) -> AppState {
        AppState::new(LocalApiConfig {
            data_dir: root.join("data"),
            clips_dir: root.join("clips"),
            ..Default::default()
        })
        .unwrap()
    }

    #[test]
    fn desktop_padding_respects_section_limits() {
        assert_eq!(
            padded_download_range(7330., 7390., PRIMARY_PREVIEW_PAD_SEC, 900.),
            (7315., 7405.)
        );
        assert_eq!(
            padded_download_range(5., 65., PRIMARY_PREVIEW_PAD_SEC, 900.),
            (0., 80.)
        );
        assert_eq!(padded_download_range(200., 220., 120., 900.), (80., 340.));
        assert_eq!(padded_download_range(20., 40., 120., 900.), (0., 160.));
        assert_eq!(padded_download_range(200., 1090., 120., 900.), (80., 980.));
        assert_eq!(
            padded_download_range(200., 3000., 120., 900.),
            (200., 2000.)
        );
    }

    #[tokio::test]
    async fn disk_superset_chooses_narrowest_section_and_uses_actual_offset() {
        let root = tempfile::tempdir().unwrap();
        let state = app(root.path());
        let url = "https://example.test/video";
        let mut store = Store::default();
        for (start, end) in [(50., 240.), (90., 170.)] {
            let fp = source_fingerprint(url, start, end);
            let file = state.0.config.clips_dir.join(cache_relative(&fp));
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, b"mp4").unwrap();
            std::fs::write(
                file.with_file_name("meta.json"),
                serde_json::to_vec(&CacheMeta {
                    url: url.to_owned(),
                    start_sec: start,
                    end_sec: end,
                    duration_sec: end - start,
                    reached_eof: false,
                })
                .unwrap(),
            )
            .unwrap();
        }
        let ready = store
            .resolve_for_get(&state, "clip-a", url, 110., 140., Some("secondary"))
            .await;
        assert_eq!(
            ready.source_url,
            Some(stream_path("clip-a", &source_fingerprint(url, 90., 170.)))
        );
        assert_eq!(ready.source_timeline_offset, Some(90.));
        assert_eq!(
            ready.source_prep.unwrap(),
            json!({
                "status":"ready","rangeKey":"110:140","coveredStartSec":90.,"coveredEndSec":170.,
            })
        );
        assert!(store.flights.is_empty());
        assert!(store
            .stream_relative(
                &state.0.config.clips_dir,
                "other",
                &source_fingerprint(url, 90., 170.)
            )
            .is_err());
    }

    #[tokio::test]
    async fn superseding_keeps_shared_waiters_and_concurrency_failure_is_transient() {
        let root = tempfile::tempdir().unwrap();
        let state = app(root.path());
        let mut store = Store::default();
        let url = "https://example.test/video";
        let token = CancellationToken::new();
        let permit = state
            .0
            .editor_source_slots
            .clone()
            .try_acquire_many_owned(4)
            .unwrap();
        let fp = source_fingerprint(url, 0., 200.);
        store.flights.insert(
            fp.clone(),
            SharedFlight {
                url: url.to_owned(),
                start_sec: 0.,
                end_sec: 200.,
                cancel: token.clone(),
                waiters: HashMap::new(),
            },
        );
        for clip in ["a", "b"] {
            let prep = store
                .resolve_for_get(&state, clip, url, 10., 20., None)
                .await
                .source_prep
                .unwrap();
            assert_eq!(prep["status"], "preparing");
        }
        let prep = store
            .resolve_for_get(&state, "a", url, 300., 310., None)
            .await
            .source_prep
            .unwrap();
        assert_eq!(prep, json!({"status":"preparing","rangeKey":"300:310"}));
        assert!(!token.is_cancelled());
        let prep = store
            .resolve_for_get(&state, "b", url, 300., 310., None)
            .await
            .source_prep
            .unwrap();
        assert_eq!(prep["status"], "preparing");
        assert!(token.is_cancelled());
        assert!(store.states.is_empty());
        store.finish_flight(&fp, None);
        drop(permit);
        let prep = store
            .resolve_for_get(&state, "a", url, 300., 310., None)
            .await
            .source_prep
            .unwrap();
        assert_eq!(prep["status"], "preparing");
        assert_eq!(state.0.editor_source_slots.available_permits(), 3);
    }

    #[test]
    fn prune_cache_skips_active_seed_tempdirs_and_prunes_expired_ones() {
        let root = tempfile::tempdir().unwrap();
        let cache_root = root.path().join(EDITOR_SOURCE_BUCKET).join(CACHE_DIR);
        std::fs::create_dir_all(&cache_root).unwrap();
        for i in 0..CACHE_CAP {
            let dir = cache_root.join(format!("{i:032x}"));
            std::fs::create_dir(&dir).unwrap();
            std::fs::write(dir.join("source.mp4"), b"mp4").unwrap();
        }
        let fresh_seed = cache_root.join(".seed-inflight");
        std::fs::create_dir(&fresh_seed).unwrap();
        std::fs::write(fresh_seed.join("source.mp4"), b"partial").unwrap();

        let mut store = Store::default();
        store.prune_cache(root.path());

        assert!(fresh_seed.is_dir(), "in-flight .seed-* must not be deleted");
        let valid_count = std::fs::read_dir(&cache_root)
            .unwrap()
            .flatten()
            .filter(|e| valid_fingerprint(&e.file_name().to_string_lossy()))
            .count();
        assert_eq!(
            valid_count, CACHE_CAP,
            ".seed-* must not count toward CACHE_CAP"
        );
    }

    #[test]
    fn locks_dir_is_preserved_and_ignored_by_hydration_and_prune() {
        let root = tempfile::tempdir().unwrap();
        let cache_root = root.path().join(EDITOR_SOURCE_BUCKET).join(CACHE_DIR);
        let locks_dir = cache_root.join(".locks");
        std::fs::create_dir_all(&locks_dir).unwrap();
        let lock_file = locks_dir.join("1d.lock");
        let file = std::fs::File::create(&lock_file).unwrap();
        file.set_modified(SystemTime::now() - CACHE_TTL - Duration::from_secs(60))
            .unwrap();

        for i in 0..CACHE_CAP + 2 {
            let dir = cache_root.join(format!("{i:032x}"));
            std::fs::create_dir(&dir).unwrap();
            std::fs::write(dir.join("source.mp4"), b"mp4").unwrap();
            std::fs::write(
                dir.join("meta.json"),
                serde_json::to_vec(&CacheMeta {
                    url: "https://youtube.test/v".to_owned(),
                    start_sec: 1.0,
                    end_sec: 9.0,
                    duration_sec: 8.0,
                    reached_eof: false,
                })
                .unwrap(),
            )
            .unwrap();
        }

        let hydrated = hydrate_cache_index(root.path());
        assert!(!hydrated.contains_key(".locks"));
        assert_eq!(hydrated.len(), CACHE_CAP + 2);

        let mut store = Store::default();
        store.prune_cache(root.path());
        assert!(
            lock_file.is_file(),
            ".locks stripe file must survive prune_cache"
        );
        let valid_count = std::fs::read_dir(&cache_root)
            .unwrap()
            .flatten()
            .filter(|e| valid_fingerprint(&e.file_name().to_string_lossy()))
            .count();
        assert_eq!(valid_count, CACHE_CAP);
    }
}
