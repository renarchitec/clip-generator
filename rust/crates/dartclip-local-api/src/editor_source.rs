use super::*;
use dartclip_core::models::EditorSourceRequest;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::watch;
use uuid::Uuid;

const EDITOR_SOURCE_BUCKET: &str = ".editor-source";
const CACHE_DIR: &str = "cache";
const STAGING_DIR: &str = "staging";
const CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const CACHE_CAP: usize = 64;
const STATE_TTL: Duration = Duration::from_secs(60 * 60);
const STATE_CAP: usize = 200;
const WORK_WAIT: Duration = Duration::from_secs(8 * 60);
const SETTLE_AFTER_CANCEL: Duration = Duration::from_secs(120);
const GENERIC_PREP_FAIL: &str = "Video sumber asli tidak dapat disiapkan. Coba lagi.";
const CONCURRENCY_FAIL: &str = "Terlalu banyak unduhan sumber. Coba lagi sebentar.";
static FLIGHT_GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub(crate) struct Store {
    states: HashMap<String, PrepState>,
    flights: HashMap<String, SharedFlight>,
    cancel_by_fingerprint: HashMap<String, CancelSlot>,
}

#[derive(Clone)]
struct CancelSlot {
    token: CancellationToken,
    generation: u64,
}

#[derive(Clone)]
struct PrepState {
    clip_id: String,
    fingerprint: String,
    range_key: String,
    status: &'static str,
    error: Option<String>,
    file_path: Option<String>,
    prep_generation: Option<u64>,
    updated_at: Instant,
}

struct SharedFlight {
    result: watch::Receiver<Option<FlightResult>>,
    generation: u64,
    binders: Arc<AtomicUsize>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum FlightResult {
    Ok { relative: String },
    Err,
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

pub(crate) fn format_range_key(start_sec: f64, end_sec: f64) -> String {
    let start = (start_sec * 1000.).round() / 1000.;
    let end = (end_sec * 1000.).round() / 1000.;
    format!("{start}:{end}")
}

pub fn source_fingerprint(url: &str, start_sec: f64, end_sec: f64) -> String {
    scoped_fingerprint(url, start_sec, end_sec, None)
}

fn scoped_fingerprint(
    url: &str,
    start_sec: f64,
    end_sec: f64,
    secondary_clip_id: Option<&str>,
) -> String {
    let digest = Sha256::new()
        .chain_update(b"exact-cut\0")
        .chain_update(url.as_bytes())
        .chain_update([0u8])
        .chain_update(format_range_key(start_sec, end_sec).as_bytes())
        .chain_update([0u8])
        .chain_update(secondary_clip_id.unwrap_or_default().as_bytes())
        .finalize();
    let hex = format!("{digest:x}");
    hex[..32].to_string()
}

fn prep_state_key(clip_id: &str, fingerprint: &str) -> String {
    format!("{clip_id}:{fingerprint}")
}

pub(crate) fn stream_path(clip_id: &str, fingerprint: &str) -> String {
    format!("/api/clips/{clip_id}/editor/source/{fingerprint}")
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
        self.prune_cache(&state.0.config.clips_dir);
        let range_key = format_range_key(start_sec, end_sec);
        let fingerprint = scoped_fingerprint(url, start_sec, end_sec, secondary_clip_id);
        let state_key = prep_state_key(clip_id, &fingerprint);
        if let Some(rel) = self.read_cached_file(&state.0.config.clips_dir, &fingerprint) {
            self.states.insert(
                state_key,
                PrepState {
                    clip_id: clip_id.into(),
                    fingerprint: fingerprint.clone(),
                    range_key: range_key.clone(),
                    status: "ready",
                    error: None,
                    file_path: Some(rel),
                    prep_generation: None,
                    updated_at: Instant::now(),
                },
            );
            return self.ready(clip_id, &range_key, start_sec, &fingerprint);
        }
        let current = self.states.get(&state_key).cloned();
        if let Some(ref current) = current {
            if current.range_key == range_key && current.status == "ready" {
                if let Some(ref path) = current.file_path {
                    if self
                        .verify_cache_file(&state.0.config.clips_dir, path)
                        .is_some()
                    {
                        return self.ready(clip_id, &range_key, start_sec, &fingerprint);
                    }
                }
                self.states.remove(&state_key);
            } else if current.range_key == range_key && current.status == "preparing" {
                return self.preparing(start_sec, &range_key);
            } else if current.range_key == range_key && current.status == "failed" {
                return self.failed(start_sec, &range_key, current.error.clone());
            }
        }
        self.ensure_prepare(
            state,
            clip_id,
            url,
            start_sec,
            end_sec,
            &range_key,
            &fingerprint,
            false,
        )
        .await;
        self.preparing(start_sec, &range_key)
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
        let range_key = format_range_key(start_sec, end_sec);
        let fingerprint = scoped_fingerprint(url, start_sec, end_sec, secondary_clip_id);
        let state_key = prep_state_key(clip_id, &fingerprint);
        if let Some(rel) = self.read_cached_file(&state.0.config.clips_dir, &fingerprint) {
            self.finish_flight_record(&fingerprint, None);
            self.states.insert(
                state_key,
                PrepState {
                    clip_id: clip_id.into(),
                    fingerprint: fingerprint.clone(),
                    range_key: range_key.clone(),
                    status: "ready",
                    error: None,
                    file_path: Some(rel),
                    prep_generation: None,
                    updated_at: Instant::now(),
                },
            );
            return json!({"status":"ready","rangeKey":range_key});
        }
        if let Some(current) = self.states.get(&state_key) {
            if current.status == "preparing" && current.range_key == range_key {
                if self
                    .flights
                    .get(&fingerprint)
                    .is_some_and(|flight| flight.result.borrow().is_none())
                {
                    return json!({"status":"preparing","rangeKey":range_key});
                }
            }
        }
        self.ensure_prepare(
            state,
            clip_id,
            url,
            start_sec,
            end_sec,
            &range_key,
            &fingerprint,
            true,
        )
        .await;
        json!({"status":"preparing","rangeKey":range_key})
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
        let state_key = prep_state_key(clip_id, fingerprint);
        let state = self.states.get(&state_key).ok_or_else(ApiError::missing)?;
        if state.fingerprint != fingerprint || state.status != "ready" {
            return Err(ApiError::missing());
        }
        let rel = state.file_path.as_deref().ok_or_else(ApiError::missing)?;
        self.verify_cache_file(clips_dir, rel)
            .ok_or_else(ApiError::missing)?;
        Ok(rel.to_owned())
    }

    fn ready(
        &self,
        clip_id: &str,
        range_key: &str,
        start_sec: f64,
        fingerprint: &str,
    ) -> ResolvedSource {
        ResolvedSource {
            source_url: Some(stream_path(clip_id, fingerprint)),
            source_timeline_offset: Some(start_sec),
            source_prep: Some(json!({"status":"ready","rangeKey":range_key})),
        }
    }

    fn preparing(&self, start_sec: f64, range_key: &str) -> ResolvedSource {
        ResolvedSource {
            source_url: None,
            source_timeline_offset: Some(start_sec),
            source_prep: Some(json!({"status":"preparing","rangeKey":range_key})),
        }
    }

    fn failed(&self, start_sec: f64, range_key: &str, error: Option<String>) -> ResolvedSource {
        ResolvedSource {
            source_url: None,
            source_timeline_offset: Some(start_sec),
            source_prep: Some(json!({
                "status":"failed",
                "rangeKey":range_key,
                "error":error.unwrap_or_else(|| GENERIC_PREP_FAIL.into())
            })),
        }
    }

    fn finish_flight_record(&mut self, fingerprint: &str, generation: Option<u64>) {
        let remove = match generation {
            Some(generation) => self
                .flights
                .get(fingerprint)
                .is_some_and(|flight| flight.generation == generation),
            None => self.flights.contains_key(fingerprint),
        };
        if remove {
            self.flights.remove(fingerprint);
        }
    }

    fn release_cancel_token(&mut self, fingerprint: &str, generation: u64) {
        if self
            .cancel_by_fingerprint
            .get(fingerprint)
            .is_some_and(|slot| slot.generation == generation)
        {
            self.cancel_by_fingerprint.remove(fingerprint);
        }
    }

    fn apply_flight_result(
        &mut self,
        clips_dir: &Path,
        clip_id: &str,
        fingerprint: &str,
        range_key: &str,
        generation: u64,
        flight_result: Option<&FlightResult>,
    ) {
        let state_key = prep_state_key(clip_id, fingerprint);
        let latest = self.states.get(&state_key).cloned();
        let Some(latest) = latest else {
            return;
        };
        if latest.clip_id != clip_id || latest.prep_generation != Some(generation) {
            return;
        }
        if let Some(FlightResult::Ok { relative }) = flight_result {
            self.states.insert(
                state_key,
                PrepState {
                    clip_id: clip_id.into(),
                    fingerprint: fingerprint.into(),
                    range_key: range_key.into(),
                    status: "ready",
                    error: None,
                    file_path: Some(relative.clone()),
                    prep_generation: None,
                    updated_at: Instant::now(),
                },
            );
            return;
        }
        if let Some(cached) = self.read_cached_file(clips_dir, fingerprint) {
            self.states.insert(
                state_key,
                PrepState {
                    clip_id: clip_id.into(),
                    fingerprint: fingerprint.into(),
                    range_key: range_key.into(),
                    status: "ready",
                    error: None,
                    file_path: Some(cached),
                    prep_generation: None,
                    updated_at: Instant::now(),
                },
            );
            return;
        }
        if latest.status == "preparing" && latest.range_key == range_key {
            self.states.insert(
                state_key,
                PrepState {
                    clip_id: clip_id.into(),
                    fingerprint: fingerprint.into(),
                    range_key: range_key.into(),
                    status: "failed",
                    error: Some(GENERIC_PREP_FAIL.into()),
                    file_path: None,
                    prep_generation: None,
                    updated_at: Instant::now(),
                },
            );
        }
    }

    fn release_flight_binder(
        &mut self,
        fingerprint: &str,
        generation: u64,
        binders: &Arc<AtomicUsize>,
    ) {
        if binders.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.finish_flight_record(fingerprint, Some(generation));
        }
    }

    fn attach_inflight(
        &mut self,
        state: &AppState,
        clip_id: &str,
        range_key: &str,
        fingerprint: &str,
        generation: u64,
        rx: watch::Receiver<Option<FlightResult>>,
        binders: Arc<AtomicUsize>,
    ) {
        let state_key = prep_state_key(clip_id, fingerprint);
        binders.fetch_add(1, Ordering::Relaxed);
        self.states.insert(
            state_key,
            PrepState {
                clip_id: clip_id.into(),
                fingerprint: fingerprint.into(),
                range_key: range_key.into(),
                status: "preparing",
                error: None,
                file_path: None,
                prep_generation: Some(generation),
                updated_at: Instant::now(),
            },
        );
        tokio::spawn(bind_flight(
            state.clone(),
            clip_id.to_owned(),
            range_key.to_owned(),
            fingerprint.to_owned(),
            rx,
            generation,
            binders,
        ));
    }

    async fn ensure_prepare(
        &mut self,
        state: &AppState,
        clip_id: &str,
        url: &str,
        start_sec: f64,
        end_sec: f64,
        range_key: &str,
        fingerprint: &str,
        retry: bool,
    ) {
        self.prune_states();
        let state_key = prep_state_key(clip_id, fingerprint);

        if let Some(flight) = self.flights.get(fingerprint) {
            let terminal = flight.result.borrow().clone();
            let generation = flight.generation;
            let binders = flight.binders.clone();
            let rx = flight.result.clone();
            if terminal.is_none() {
                if retry {
                    if let Some(slot) = self.cancel_by_fingerprint.remove(fingerprint) {
                        slot.token.cancel();
                    }
                    self.flights.remove(fingerprint);
                } else {
                    self.attach_inflight(
                        state,
                        clip_id,
                        range_key,
                        fingerprint,
                        generation,
                        rx,
                        binders,
                    );
                    return;
                }
            } else if !retry {
                self.apply_flight_result(
                    &state.0.config.clips_dir,
                    clip_id,
                    fingerprint,
                    range_key,
                    generation,
                    terminal.as_ref(),
                );
                return;
            } else {
                if let Some(slot) = self.cancel_by_fingerprint.remove(fingerprint) {
                    slot.token.cancel();
                }
                self.flights.remove(fingerprint);
            }
        } else if retry {
            if let Some(slot) = self.cancel_by_fingerprint.remove(fingerprint) {
                slot.token.cancel();
            }
        }

        if !retry {
            if let Some(current) = self.states.get(&state_key) {
                if current.status == "preparing" && current.range_key == range_key {
                    return;
                }
            }
        }

        let permit = match state.0.editor_source_slots.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                self.states.insert(
                    state_key,
                    PrepState {
                        clip_id: clip_id.into(),
                        fingerprint: fingerprint.into(),
                        range_key: range_key.into(),
                        status: "failed",
                        error: Some(CONCURRENCY_FAIL.into()),
                        file_path: None,
                        prep_generation: None,
                        updated_at: Instant::now(),
                    },
                );
                return;
            }
        };

        let run_id = Uuid::new_v4().to_string();
        let generation = FLIGHT_GENERATION.fetch_add(1, Ordering::Relaxed);
        let cancel = CancellationToken::new();
        self.cancel_by_fingerprint.insert(
            fingerprint.into(),
            CancelSlot {
                token: cancel.clone(),
                generation,
            },
        );
        let binders = Arc::new(AtomicUsize::new(0));
        let (tx, done_rx) = watch::channel(None);
        let fp = fingerprint.to_owned();
        let clips_dir = state.0.config.clips_dir.clone();
        let app = state.clone();
        let url = url.to_owned();
        tokio::spawn(async move {
            let result = run_prepare(
                &app, &clips_dir, &url, start_sec, end_sec, &run_id, generation, &fp, &cancel,
            )
            .await;
            drop(permit);
            let _ = tx.send(Some(result));
            let mut store = app.0.editor_source.write().await;
            store.release_cancel_token(&fp, generation);
        });
        self.flights.insert(
            fingerprint.into(),
            SharedFlight {
                result: done_rx.clone(),
                generation,
                binders: binders.clone(),
            },
        );
        self.attach_inflight(
            state,
            clip_id,
            range_key,
            fingerprint,
            generation,
            done_rx,
            binders,
        );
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

    fn prune_cache(&self, clips_dir: &Path) {
        let cache_root = clips_dir.join(EDITOR_SOURCE_BUCKET).join(CACHE_DIR);
        let Ok(entries) = std::fs::read_dir(&cache_root) else {
            return;
        };
        let mut ranked = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path().join("source.mp4");
            let Ok(meta) = std::fs::metadata(&path) else {
                let _ = std::fs::remove_dir_all(entry.path());
                continue;
            };
            if SystemTime::now()
                .duration_since(meta.modified().unwrap_or(SystemTime::UNIX_EPOCH))
                .is_ok_and(|age| age > CACHE_TTL)
            {
                let _ = std::fs::remove_dir_all(entry.path());
                continue;
            }
            ranked.push((entry.file_name(), meta.modified().ok()));
        }
        ranked.sort_by_key(|(_, mtime)| *mtime);
        while ranked.len() > CACHE_CAP {
            if let Some((name, _)) = ranked.first() {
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
        self.states.retain(|_, state| {
            state.status == "preparing" || now.duration_since(state.updated_at) <= STATE_TTL
        });
        while self.states.len() > STATE_CAP {
            if let Some(key) = self
                .states
                .iter()
                .find(|(_, s)| s.status != "preparing")
                .map(|(k, _)| k.clone())
            {
                self.states.remove(&key);
            } else {
                break;
            }
        }
    }
}

async fn wait_flight_result(
    done: &mut watch::Receiver<Option<FlightResult>>,
) -> Option<FlightResult> {
    if let Some(value) = done.borrow().clone() {
        return Some(value);
    }
    tokio::time::timeout(WORK_WAIT, async {
        loop {
            if done.changed().await.is_err() {
                return None;
            }
            if let Some(value) = done.borrow().clone() {
                return Some(value);
            }
        }
    })
    .await
    .ok()
    .flatten()
}

async fn bind_flight(
    state: AppState,
    clip_id: String,
    range_key: String,
    fingerprint: String,
    mut done: watch::Receiver<Option<FlightResult>>,
    expected_generation: u64,
    binders: Arc<AtomicUsize>,
) {
    let flight_result = wait_flight_result(&mut done).await;
    let mut store = state.0.editor_source.write().await;
    store.apply_flight_result(
        &state.0.config.clips_dir,
        &clip_id,
        &fingerprint,
        &range_key,
        expected_generation,
        flight_result.as_ref(),
    );
    store.release_flight_binder(&fingerprint, expected_generation, &binders);
}

async fn run_prepare(
    state: &AppState,
    clips_dir: &Path,
    url: &str,
    start_sec: f64,
    end_sec: f64,
    run_id: &str,
    generation: u64,
    fingerprint: &str,
    cancel: &CancellationToken,
) -> FlightResult {
    if let Some(rel) = state
        .0
        .editor_source
        .read()
        .await
        .read_cached_file(clips_dir, fingerprint)
    {
        return FlightResult::Ok { relative: rel };
    }
    let staged_rel = staging_relative(run_id);
    let staging_dir = clips_dir
        .join(EDITOR_SOURCE_BUCKET)
        .join(STAGING_DIR)
        .join(run_id);
    if std::fs::create_dir_all(&staging_dir).is_err() {
        return FlightResult::Err;
    }
    let request = EditorSourceRequest {
        url: url.into(),
        start_sec,
        end_sec,
        out_path: staged_rel.clone(),
    };
    let pipeline = match state.pipeline().await {
        Ok((pipeline, _)) => pipeline,
        Err(_) => {
            let _ = std::fs::remove_dir_all(&staging_dir);
            return FlightResult::Err;
        }
    };
    let mut work = Box::pin(pipeline.run_editor_source(&request, cancel));
    let editor_result = match tokio::time::timeout(WORK_WAIT, work.as_mut()).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => {
            let _ = std::fs::remove_dir_all(&staging_dir);
            return FlightResult::Err;
        }
        Err(_) => {
            cancel.cancel();
            let _ = tokio::time::timeout(SETTLE_AFTER_CANCEL, work).await;
            let _ = std::fs::remove_dir_all(&staging_dir);
            return FlightResult::Err;
        }
    };
    if editor_result.file != staged_rel
        || editor_result.width == 0
        || editor_result.height == 0
        || editor_result.width > 1280
        || editor_result.height > 720
        || editor_result.width % 2 != 0
        || editor_result.height % 2 != 0
    {
        let _ = std::fs::remove_dir_all(&staging_dir);
        return FlightResult::Err;
    }
    let staged_abs = match media::checked_path(clips_dir, &staged_rel) {
        Ok(path) => path,
        Err(_) => {
            let _ = std::fs::remove_dir_all(&staging_dir);
            return FlightResult::Err;
        }
    };
    let cache_dir = clips_dir
        .join(EDITOR_SOURCE_BUCKET)
        .join(CACHE_DIR)
        .join(fingerprint);
    if std::fs::create_dir_all(&cache_dir).is_err() {
        let _ = std::fs::remove_dir_all(&staging_dir);
        return FlightResult::Err;
    }
    let cache_abs = cache_dir.join("source.mp4");
    let flight_active = state
        .0
        .editor_source
        .read()
        .await
        .flights
        .get(fingerprint)
        .is_some_and(|f| f.generation == generation);
    if !flight_active {
        let _ = std::fs::remove_dir_all(&staging_dir);
        return FlightResult::Err;
    }
    if !cache_abs.is_file() {
        if std::fs::copy(&staged_abs, &cache_abs).is_err() {
            let _ = std::fs::remove_dir_all(&staging_dir);
            return FlightResult::Err;
        }
    }
    let _ = std::fs::remove_dir_all(&staging_dir);
    let rel = cache_relative(fingerprint);
    if state
        .0
        .editor_source
        .read()
        .await
        .verify_cache_file(clips_dir, &rel)
        .is_none()
    {
        return FlightResult::Err;
    }
    FlightResult::Ok { relative: rel }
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

    #[tokio::test]
    async fn wait_flight_reads_completed_value_without_changed() {
        let (_tx, rx) = watch::channel(Some(FlightResult::Err));
        assert_eq!(
            wait_flight_result(&mut rx.clone()).await,
            Some(FlightResult::Err)
        );
    }

    #[tokio::test]
    async fn stale_terminal_flight_does_not_block_retry() {
        let fp = "a".repeat(32);
        let mut store = Store::default();
        let (_tx, rx) = watch::channel(Some(FlightResult::Err));
        store.flights.insert(
            fp.clone(),
            SharedFlight {
                result: rx,
                generation: 1,
                binders: Arc::new(AtomicUsize::new(0)),
            },
        );
        store.cancel_by_fingerprint.insert(
            fp.clone(),
            CancelSlot {
                token: CancellationToken::new(),
                generation: 1,
            },
        );

        let root = tempfile::tempdir().unwrap();
        let state = AppState::new(LocalApiConfig {
            data_dir: root.path().join("data"),
            clips_dir: root.path().join("clips"),
            ..Default::default()
        })
        .unwrap();

        store
            .ensure_prepare(
                &state,
                "clip-a",
                "https://example.test/v",
                1.0,
                5.0,
                "1:5",
                &fp,
                true,
            )
            .await;

        let flight = store
            .flights
            .get(&fp)
            .expect("retry must register a fresh in-flight prepare");
        assert!(
            flight.result.borrow().is_none(),
            "stale terminal flight must not be reused"
        );
        let _root = root;
    }

    #[tokio::test]
    async fn concurrent_prepare_dedupes_inflight_flight() {
        let fp = "b".repeat(32);
        let mut store = Store::default();
        let (_tx, rx) = watch::channel(None);
        store.flights.insert(
            fp.clone(),
            SharedFlight {
                result: rx.clone(),
                generation: 9,
                binders: Arc::new(AtomicUsize::new(0)),
            },
        );
        let root = tempfile::tempdir().unwrap();
        let state = AppState::new(LocalApiConfig {
            data_dir: root.path().join("data"),
            clips_dir: root.path().join("clips"),
            ..Default::default()
        })
        .unwrap();
        let before = store.flights.len();
        store
            .ensure_prepare(
                &state,
                "clip-b",
                "https://example.test/v",
                0.0,
                5.0,
                "0:5",
                &fp,
                false,
            )
            .await;
        assert_eq!(store.flights.len(), before);
        assert!(store.states.contains_key(&prep_state_key("clip-b", &fp)));
        let _root = root;
    }

    #[tokio::test]
    async fn two_clips_receive_failed_flight_and_retry_isolation() {
        let fp = "c".repeat(32);
        let root = tempfile::tempdir().unwrap();
        let state = AppState::new(LocalApiConfig {
            data_dir: root.path().join("data"),
            clips_dir: root.path().join("clips"),
            ..Default::default()
        })
        .unwrap();
        let (tx, rx) = watch::channel(None);
        let binders = Arc::new(AtomicUsize::new(0));
        {
            let mut store = state.0.editor_source.write().await;
            store.flights.insert(
                fp.clone(),
                SharedFlight {
                    result: rx.clone(),
                    generation: 42,
                    binders: binders.clone(),
                },
            );
            store
                .ensure_prepare(
                    &state,
                    "clip-a",
                    "https://example.test/v",
                    1.0,
                    5.0,
                    "1:5",
                    &fp,
                    false,
                )
                .await;
            store
                .ensure_prepare(
                    &state,
                    "clip-b",
                    "https://example.test/v",
                    1.0,
                    5.0,
                    "1:5",
                    &fp,
                    false,
                )
                .await;
        }
        let _ = tx.send(Some(FlightResult::Err));
        let key_a = prep_state_key("clip-a", &fp);
        let key_b = prep_state_key("clip-b", &fp);
        for _ in 0..50 {
            let store = state.0.editor_source.read().await;
            if store.states[&key_a].status == "failed" && store.states[&key_b].status == "failed" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let store = state.0.editor_source.read().await;
        assert_eq!(store.states[&key_a].status, "failed");
        assert_eq!(store.states[&key_b].status, "failed");
        drop(store);

        {
            let mut store = state.0.editor_source.write().await;
            store
                .ensure_prepare(
                    &state,
                    "clip-a",
                    "https://example.test/v",
                    1.0,
                    5.0,
                    "1:5",
                    &fp,
                    true,
                )
                .await;
            assert!(
                store
                    .flights
                    .get(&fp)
                    .is_some_and(|flight| flight.generation != 42),
                "retry must start a new generation"
            );
        }
        let _root = root;
    }
}
