use super::*;
pub(crate) use dartclip_core::editor_source_cache::{format_range_key, format_segments_range_key};
use dartclip_core::{
    editor_source_cache::{
        fingerprint, fingerprint_segments, CACHE_CAP, CACHE_DIRECTORY, CACHE_TTL,
        EOF_TOLERANCE_SEC,
    },
    models::{
        editor_source_work_budget, EditorSourceError, EditorSourceErrorKind, EditorSourceRequest,
        EditorSourceSegmentMap, MediaCutSegment, EDITOR_MAX_PREP_SPAN_SEC,
        EDITOR_MIN_SEGMENT_FRAMES,
    },
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::Write as _,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, SystemTime},
};
use uuid::Uuid;

const EDITOR_SOURCE_BUCKET: &str = ".editor-source";
const CACHE_DIR: &str = "cache";
const STAGING_DIR: &str = "staging";
const FAILURE_LOG_DIR: &str = "logs";
const FAILURE_LOG_FILE: &str = "editor-source.log";
const FAILURE_LOG_BACKUP: &str = "editor-source.log.1";
const MAX_FAILURE_LOG_BYTES: u64 = 256 * 1024;
const STATE_TTL: Duration = Duration::from_secs(60 * 60);
const STATE_CAP: usize = 200;
const SETTLE_AFTER_CANCEL: Duration = Duration::from_secs(120);
const GENERIC_PREP_FAIL: &str = "Video sumber asli tidak dapat disiapkan. Coba lagi.";
pub(crate) const MAX_SECONDARY_EDITOR_SPAN_SEC: f64 = 900.;

static FAILURE_LOG_LOCK: Mutex<()> = Mutex::new(());

fn work_wait(span_sec: f64) -> Duration {
    editor_source_work_budget(span_sec) + Duration::from_secs(60)
}

fn safe_error_message(kind: EditorSourceErrorKind) -> &'static str {
    match kind {
        EditorSourceErrorKind::Timeout => {
            "Waktu unduh pratinjau sumber habis untuk rentang ini. Coba rentang lebih pendek atau coba lagi."
        }
        EditorSourceErrorKind::Truncated => {
            "Unduhan pratinjau terhenti sebelum mencakup rentang yang dipilih. Coba lagi untuk mengunduh ulang."
        }
        EditorSourceErrorKind::LiveUnsupported => {
            "Siaran langsung atau rekaman yang belum selesai belum dapat dipratinjau di sini."
        }
        EditorSourceErrorKind::InvalidRange => {
            "Rentang yang dipilih berada di luar durasi video sumber."
        }
        EditorSourceErrorKind::DownloadFailed | EditorSourceErrorKind::Cancelled => {
            GENERIC_PREP_FAIL
        }
    }
}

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
    error_code: Option<&'static str>,
    error: Option<&'static str>,
    updated_at: Instant,
}

#[derive(Clone, Copy)]
struct TerminalFailure {
    kind: EditorSourceErrorKind,
    stage: &'static str,
    actual_sec: Option<f64>,
    elapsed_sec: f64,
    note: &'static str,
}

struct SharedFlight {
    url: String,
    start_sec: f64,
    end_sec: f64,
    segments: Option<Vec<MediaCutSegment>>,
    cancel: CancellationToken,
    waiters: HashMap<String, String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheMeta {
    url: String,
    start_sec: f64,
    end_sec: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_start_sec: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_end_sec: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_segments: Option<Vec<MediaCutSegment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proxy_segments: Option<Vec<EditorSourceSegmentMap>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_display_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_display_height: Option<u32>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    source_display_pre_encode: bool,
    duration_sec: f64,
    reached_eof: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    eof_verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secondary_clip_id: Option<String>,
}

impl CacheMeta {
    fn is_stitched(&self) -> bool {
        self.key_segments.is_some() || self.proxy_segments.is_some()
    }

    fn valid(&self) -> bool {
        self.start_sec.is_finite()
            && self.start_sec >= 0.
            && self.end_sec.is_finite()
            && self.end_sec > self.start_sec
            && self.duration_sec.is_finite()
            && self.duration_sec > 0.
            && self.key_start_sec.is_some() == self.key_end_sec.is_some()
            && self.key_segments.is_some() == self.proxy_segments.is_some()
            && !(self.key_start_sec.is_some() && self.key_segments.is_some())
    }

    fn normalized(mut self, dir_fingerprint: &str) -> Option<Self> {
        if !self.valid() {
            return None;
        }
        if self.is_stitched() {
            if self
                .secondary_clip_id
                .as_deref()
                .is_some_and(|s| !s.is_empty())
            {
                return None;
            }
            let key_segs = self.key_segments.as_ref()?;
            let proxy_segs = self.proxy_segments.as_ref()?;
            if key_segs.len() < 2
                || MediaCutSegment::canonicalize_list(key_segs, None).is_none()
                || !EditorSourceSegmentMap::valid_list(proxy_segs)
            {
                return None;
            }
            let expected_fp = fingerprint_segments(&self.url, key_segs, None, None);
            if !expected_fp.eq_ignore_ascii_case(dir_fingerprint) {
                return None;
            }
            let last_proxy_end = proxy_segs.last()?.proxy_end_sec;
            if !self.reached_eof && self.duration_sec + EOF_TOLERANCE_SEC < last_proxy_end {
                return None;
            }
            return Some(self);
        }
        let key_start = self.key_start_sec.unwrap_or(self.start_sec);
        let key_end = self.key_end_sec.unwrap_or(self.end_sec);
        if !key_start.is_finite()
            || !key_end.is_finite()
            || key_start < 0.
            || key_end <= key_start
            || round_sec(self.start_sec) != round_sec(key_start)
            || self.end_sec > round_sec(key_end) + 0.002
        {
            return None;
        }
        let expected_fp = fingerprint(
            &self.url,
            key_start,
            key_end,
            self.secondary_clip_id.as_deref().filter(|s| !s.is_empty()),
            None,
        );
        let fp_matches = expected_fp.eq_ignore_ascii_case(dir_fingerprint);
        if (self.key_start_sec.is_some() || self.key_end_sec.is_some()) && !fp_matches {
            return None;
        }
        let short_unverified = !self.eof_verified
            && ((self.reached_eof && !fp_matches)
                || self.duration_sec + EOF_TOLERANCE_SEC < key_end - key_start
                || self.duration_sec + EOF_TOLERANCE_SEC < self.end_sec - self.start_sec);
        let effective_end = round_sec(self.end_sec.min(self.start_sec + self.duration_sec));
        if effective_end <= self.start_sec {
            return None;
        }
        self.end_sec = effective_end;
        if short_unverified {
            self.reached_eof = false;
        }
        Some(self)
    }
}

pub(crate) struct ResolvedSource {
    pub source_url: Option<String>,
    pub source_timeline_offset: Option<f64>,
    pub source_segment_map: Option<Vec<EditorSourceSegmentMap>>,
    pub source_display_width: Option<u32>,
    pub source_display_height: Option<u32>,
    pub source_prep: Option<Value>,
}

#[derive(Debug, Clone)]
pub(crate) enum PrepTarget {
    Window(f64, f64),
    Segments(Vec<MediaCutSegment>),
}

impl PrepTarget {
    pub fn range_key(&self) -> String {
        match self {
            Self::Window(start, end) => format_range_key(*start, *end),
            Self::Segments(segs) => format_segments_range_key(segs),
        }
    }
}

pub(crate) struct CoveringPrimarySource {
    pub relative_path: String,
    pub origin_sec: f64,
    pub duration_sec: f64,
    pub segment_map: Option<Vec<EditorSourceSegmentMap>>,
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

const EDITOR_MAX_SEGMENTS: usize = 30;
const EDITOR_MIN_SEGMENT_SEC: f64 = 0.2;

fn validate_requested_segments(raw: &[MediaCutSegment]) -> ApiResult<Vec<MediaCutSegment>> {
    if !(2..=EDITOR_MAX_SEGMENTS).contains(&raw.len()) {
        return Err(ApiError::bad("Rentang segmen pratinjau sumber tidak valid."));
    }
    let Some(canonical) = MediaCutSegment::canonicalize_list(raw, None) else {
        return Err(ApiError::bad("Rentang segmen pratinjau sumber tidak valid."));
    };
    let mut total = 0.;
    for seg in &canonical {
        if seg.end_sec - seg.start_sec < EDITOR_MIN_SEGMENT_SEC - 1e-9
            || MediaCutSegment::frames(seg.start_sec, seg.end_sec) < EDITOR_MIN_SEGMENT_FRAMES
        {
            return Err(ApiError::bad("Rentang segmen pratinjau sumber tidak valid."));
        }
        total += seg.end_sec - seg.start_sec;
    }
    if !total.is_finite() || total <= 0. || total > EDITOR_MAX_PREP_SPAN_SEC + 1e-6 {
        return Err(ApiError::bad("Rentang segmen pratinjau sumber tidak valid."));
    }
    Ok(canonical
        .into_iter()
        .map(|seg| MediaCutSegment {
            start_sec: round_sec(seg.start_sec),
            end_sec: round_sec(seg.end_sec),
        })
        .collect())
}

pub(crate) fn parse_segments_query(raw: Option<&str>) -> ApiResult<Option<Vec<MediaCutSegment>>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad("Rentang segmen pratinjau sumber tidak valid."));
    }
    let parts: Vec<&str> = trimmed.split(',').collect();
    if !(2..=EDITOR_MAX_SEGMENTS).contains(&parts.len()) {
        return Err(ApiError::bad("Rentang segmen pratinjau sumber tidak valid."));
    }
    let mut parsed = Vec::with_capacity(parts.len());
    for part in parts {
        let token = part.trim();
        let Some((s_raw, e_raw)) = token.split_once(':') else {
            return Err(ApiError::bad("Rentang segmen pratinjau sumber tidak valid."));
        };
        if s_raw.is_empty()
            || e_raw.is_empty()
            || !s_raw.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            || !e_raw.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        {
            return Err(ApiError::bad("Rentang segmen pratinjau sumber tidak valid."));
        }
        let start_sec = s_raw
            .parse::<f64>()
            .map_err(|_| ApiError::bad("Rentang segmen pratinjau sumber tidak valid."))?;
        let end_sec = e_raw
            .parse::<f64>()
            .map_err(|_| ApiError::bad("Rentang segmen pratinjau sumber tidak valid."))?;
        parsed.push(MediaCutSegment { start_sec, end_sec });
    }
    validate_requested_segments(&parsed).map(Some)
}

pub(crate) fn parse_segments_body(body: &Value) -> ApiResult<Option<Vec<MediaCutSegment>>> {
    let Some(val) = body.get("segments").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let raw: Vec<MediaCutSegment> = serde_json::from_value(val.clone())
        .map_err(|_| ApiError::bad("Rentang segmen pratinjau sumber tidak valid."))?;
    validate_requested_segments(&raw).map(Some)
}

pub(crate) fn resolve_primary_prep_target(
    settings: &Value,
    range_query: Option<(f64, f64)>,
    segments_query: Option<Vec<MediaCutSegment>>,
) -> ApiResult<PrepTarget> {
    if range_query.is_some() && segments_query.is_some() {
        return Err(ApiError::bad(
            "sourceSegments tidak dapat digabung dengan sourceStart/sourceEnd.",
        ));
    }
    if let Some(segs) = segments_query {
        return Ok(PrepTarget::Segments(segs));
    }
    if let Some((start, end)) = range_query {
        return Ok(PrepTarget::Window(start, end));
    }
    let cuts = editor::effective_cuts_from_settings(settings);
    let clusters = MediaCutSegment::cluster_editor_source_segments(&cuts);
    if clusters.len() >= 2 {
        if let Ok(validated) = validate_requested_segments(&clusters) {
            return Ok(PrepTarget::Segments(validated));
        }
    }
    let (start, end) = resolve_prep_range(settings, None, None)?;
    Ok(PrepTarget::Window(start, end))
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
    pub(crate) async fn resolve_target_for_get(
        &mut self,
        state: &AppState,
        clip_id: &str,
        url: &str,
        target: &PrepTarget,
    ) -> ResolvedSource {
        match target {
            PrepTarget::Window(start, end) => self.resolve(state, clip_id, url, (*start, *end), None, false),
            PrepTarget::Segments(segs) => self.resolve_segments(state, clip_id, url, segs.clone(), false),
        }
    }

    pub(crate) async fn retry_prepare_target(
        &mut self,
        state: &AppState,
        clip_id: &str,
        url: &str,
        target: &PrepTarget,
    ) -> Value {
        match target {
            PrepTarget::Window(start, end) => self
                .resolve(state, clip_id, url, (*start, *end), None, true)
                .source_prep
                .unwrap_or_default(),
            PrepTarget::Segments(segs) => self
                .resolve_segments(state, clip_id, url, segs.clone(), true)
                .source_prep
                .unwrap_or_default(),
        }
    }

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
                    error_code: None,
                    error: None,
                    updated_at: Instant::now(),
                },
            );
            let offset = meta.as_ref().map_or(start, |m| m.start_sec);
            let covered_end = meta.as_ref().map_or(end, |m| m.end_sec);
            let mut prep = json!({
                "status": "ready", "rangeKey": range_key,
                "coveredStartSec": offset,
                "coveredEndSec": covered_end,
            });
            if meta.as_ref().is_some_and(|m| m.reached_eof) {
                prep["reachedEof"] = json!(true);
            }
            return ResolvedSource {
                source_url: Some(stream_path(clip_id, &fingerprint)),
                source_timeline_offset: Some(offset),
                source_segment_map: None,
                source_display_width: meta
                    .as_ref()
                    .filter(|m| m.source_display_pre_encode)
                    .and_then(|m| m.source_display_width),
                source_display_height: meta
                    .as_ref()
                    .filter(|m| m.source_display_pre_encode)
                    .and_then(|m| m.source_display_height),
                source_prep: Some(prep),
            };
        }

        let response = |failure: Option<(&str, &str)>| ResolvedSource {
            source_url: None,
            source_timeline_offset: Some(start),
            source_segment_map: None,
            source_display_width: None,
            source_display_height: None,
            source_prep: Some(match failure {
                Some((code, error)) => {
                    json!({"status":"failed","rangeKey":range_key,"errorCode":code,"error":error})
                }
                None => json!({"status":"preparing","rangeKey":range_key}),
            }),
        };
        let state_key = prep_state_key(clip_id, &exact);
        let covering = self.flights.iter().find_map(|(fp, flight)| {
            (!flight.cancel.is_cancelled()
                && flight.segments.is_none()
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
        if let Some(failed) = self
            .states
            .get(&state_key)
            .filter(|state| state.file_path.is_none())
        {
            if !retry {
                return response(Some((
                    failed.error_code.unwrap_or("download_failed"),
                    failed.error.unwrap_or(GENERIC_PREP_FAIL),
                )));
            }
            self.states.remove(&state_key);
        }
        if self.flights.contains_key(&download_fp) || state.0.stop.is_cancelled() {
            return response(None);
        }
        let permit = match state.0.editor_source_slots.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => return response(None),
        };
        self.states.remove(&state_key);
        let cancel = state.0.stop.child_token();
        let secondary_owned = secondary_clip_id.map(str::to_owned);
        self.slot_flights.insert(slot.clone(), download_fp.clone());
        self.flights.insert(
            download_fp.clone(),
            SharedFlight {
                url: url.to_owned(),
                start_sec: dl_start,
                end_sec: dl_end,
                segments: None,
                cancel: cancel.clone(),
                waiters: HashMap::from([(slot, state_key)]),
            },
        );
        let app = state.clone();
        let run_id = Uuid::new_v4().to_string();
        let request = EditorSourceRequest {
            url: url.to_owned(),
            start_sec: dl_start,
            end_sec: dl_end,
            segments: None,
            editor_source_cache_scope: None,
            out_path: staging_relative(&run_id),
        };
        tokio::spawn(async move {
            let started = Instant::now();
            let outcome = run_prepare(&app, &request, &cancel, started).await;
            let mut store = app.0.editor_source.write().await;
            let result = match outcome {
                Ok(staged) => {
                    if cancel.is_cancelled() {
                        Err(None)
                    } else {
                        match store.promote(
                            &app.0.config.clips_dir,
                            &download_fp,
                            &request,
                            secondary_owned.as_deref(),
                            staged,
                        ) {
                            Ok(meta) => Ok(meta),
                            Err(_) => Err(Some(TerminalFailure {
                                kind: EditorSourceErrorKind::DownloadFailed,
                                stage: "promote",
                                actual_sec: None,
                                elapsed_sec: started.elapsed().as_secs_f64(),
                                note: "promote_failed",
                            })),
                        }
                    }
                }
                Err(failure) => Err(failure),
            };
            if let Err(Some(failure)) = result {
                append_failure_log(
                    &app.0.config.data_dir,
                    &run_id,
                    &download_fp,
                    &request,
                    failure,
                );
            }
            drop(permit);
            store.finish_flight(&download_fp, result);
        });
        response(None)
    }

    pub(crate) fn resolve_segments(
        &mut self,
        state: &AppState,
        clip_id: &str,
        url: &str,
        segments: Vec<MediaCutSegment>,
        retry: bool,
    ) -> ResolvedSource {
        let root = &state.0.config.clips_dir;
        self.prune_cache(root);
        self.prune_states();
        let exact = fingerprint_segments(url, &segments, None, None);
        let range_key = format_segments_range_key(&segments);
        let slot = format!("{clip_id}:primary");
        let first_start = segments.first().map_or(0., |s| s.start_sec);
        let last_end = segments.last().map_or(0., |s| s.end_sec);

        if let Some((fingerprint, relative, meta)) =
            self.find_segments_cache(root, &exact, url, &segments)
        {
            self.detach_slot(&slot);
            self.states.insert(
                prep_state_key(clip_id, &fingerprint),
                PrepState {
                    file_path: Some(relative),
                    error_code: None,
                    error: None,
                    updated_at: Instant::now(),
                },
            );
            if let Some(proxy_segs) = meta.proxy_segments.clone() {
                let mut prep = json!({
                    "status": "ready",
                    "rangeKey": range_key,
                    "coveredSegments": proxy_segs,
                });
                if meta.reached_eof {
                    prep["reachedEof"] = json!(true);
                }
                return ResolvedSource {
                    source_url: Some(stream_path(clip_id, &fingerprint)),
                    source_timeline_offset: None,
                    source_segment_map: Some(proxy_segs),
                    source_display_width: meta
                        .source_display_pre_encode
                        .then_some(meta.source_display_width)
                        .flatten(),
                    source_display_height: meta
                        .source_display_pre_encode
                        .then_some(meta.source_display_height)
                        .flatten(),
                    source_prep: Some(prep),
                };
            }
            let mut prep = json!({
                "status": "ready",
                "rangeKey": range_key,
                "coveredStartSec": meta.start_sec,
                "coveredEndSec": meta.end_sec,
            });
            if meta.reached_eof {
                prep["reachedEof"] = json!(true);
            }
            return ResolvedSource {
                source_url: Some(stream_path(clip_id, &fingerprint)),
                source_timeline_offset: Some(meta.start_sec),
                source_segment_map: None,
                source_display_width: meta
                    .source_display_pre_encode
                    .then_some(meta.source_display_width)
                    .flatten(),
                source_display_height: meta
                    .source_display_pre_encode
                    .then_some(meta.source_display_height)
                    .flatten(),
                source_prep: Some(prep),
            };
        }

        let response = |failure: Option<(&str, &str)>| ResolvedSource {
            source_url: None,
            source_timeline_offset: None,
            source_segment_map: None,
            source_display_width: None,
            source_display_height: None,
            source_prep: Some(match failure {
                Some((code, error)) => {
                    json!({"status":"failed","rangeKey":range_key,"errorCode":code,"error":error})
                }
                None => json!({"status":"preparing","rangeKey":range_key}),
            }),
        };
        let state_key = prep_state_key(clip_id, &exact);
        let covering = self.flights.iter().find_map(|(fp, flight)| {
            if flight.cancel.is_cancelled() || flight.url != url {
                return None;
            }
            let matches = fp == &exact
                || flight.segments.as_ref().is_some_and(|f_segs| {
                    segments.iter().all(|req| {
                        f_segs.iter().any(|cov| {
                            cov.start_sec <= req.start_sec + 0.05
                                && cov.end_sec >= req.end_sec - 0.05
                        })
                    })
                })
                || (flight.segments.is_none()
                    && covers(flight.start_sec, flight.end_sec, first_start, last_end, false));
            matches.then(|| fp.clone())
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
        if let Some(failed) = self
            .states
            .get(&state_key)
            .filter(|state| state.file_path.is_none())
        {
            if !retry {
                return response(Some((
                    failed.error_code.unwrap_or("download_failed"),
                    failed.error.unwrap_or(GENERIC_PREP_FAIL),
                )));
            }
            self.states.remove(&state_key);
        }
        if self.flights.contains_key(&exact) || state.0.stop.is_cancelled() {
            return response(None);
        }
        let permit = match state.0.editor_source_slots.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => return response(None),
        };
        self.states.remove(&state_key);
        let cancel = state.0.stop.child_token();
        self.slot_flights.insert(slot.clone(), exact.clone());
        self.flights.insert(
            exact.clone(),
            SharedFlight {
                url: url.to_owned(),
                start_sec: first_start,
                end_sec: last_end,
                segments: Some(segments.clone()),
                cancel: cancel.clone(),
                waiters: HashMap::from([(slot, state_key)]),
            },
        );
        let app = state.clone();
        let run_id = Uuid::new_v4().to_string();
        let request = EditorSourceRequest {
            url: url.to_owned(),
            start_sec: first_start,
            end_sec: last_end,
            segments: Some(segments),
            editor_source_cache_scope: None,
            out_path: staging_relative(&run_id),
        };
        let flight_fp = exact;
        tokio::spawn(async move {
            let started = Instant::now();
            let outcome = run_prepare(&app, &request, &cancel, started).await;
            let mut store = app.0.editor_source.write().await;
            let result = match outcome {
                Ok(staged) => {
                    if cancel.is_cancelled() {
                        Err(None)
                    } else {
                        match store.promote(
                            &app.0.config.clips_dir,
                            &flight_fp,
                            &request,
                            None,
                            staged,
                        ) {
                            Ok(meta) => Ok(meta),
                            Err(_) => Err(Some(TerminalFailure {
                                kind: EditorSourceErrorKind::DownloadFailed,
                                stage: "promote",
                                actual_sec: None,
                                elapsed_sec: started.elapsed().as_secs_f64(),
                                note: "promote_failed",
                            })),
                        }
                    }
                }
                Err(failure) => Err(failure),
            };
            if let Err(Some(failure)) = result {
                append_failure_log(
                    &app.0.config.data_dir,
                    &run_id,
                    &flight_fp,
                    &request,
                    failure,
                );
            }
            drop(permit);
            store.finish_flight(&flight_fp, result);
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

    fn finish_flight(
        &mut self,
        fingerprint: &str,
        result: Result<CacheMeta, Option<TerminalFailure>>,
    ) {
        let (meta, failure) = match result {
            Ok(meta) => (Some(meta), None),
            Err(failure) => (None, failure),
        };
        if let Some(flight) = self.flights.remove(fingerprint) {
            for (slot, state_key) in flight.waiters {
                self.slot_flights.remove(&slot);
                if let Some(failure) = failure {
                    self.states.insert(
                        state_key,
                        PrepState {
                            file_path: None,
                            error_code: Some(failure.kind.as_code()),
                            error: Some(safe_error_message(failure.kind)),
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

    pub(crate) fn find_covering_for_target(
        &mut self,
        clips_dir: &Path,
        url: &str,
        target: &PrepTarget,
    ) -> Option<CoveringPrimarySource> {
        match target {
            PrepTarget::Window(start, end) => {
                let (_, rel, origin, dur) = self.find_covering(clips_dir, url, (*start, *end), None)?;
                Some(CoveringPrimarySource {
                    relative_path: rel,
                    origin_sec: origin,
                    duration_sec: dur,
                    segment_map: None,
                })
            }
            PrepTarget::Segments(segs) => self.find_covering_for_cuts(clips_dir, url, segs),
        }
    }

    pub(crate) fn find_covering_for_cuts(
        &mut self,
        clips_dir: &Path,
        url: &str,
        cuts: &[MediaCutSegment],
    ) -> Option<CoveringPrimarySource> {
        if cuts.is_empty() {
            return None;
        }
        let clusters = MediaCutSegment::cluster_editor_source_segments(cuts);
        let exact_segs = if clusters.len() >= 2 { &clusters } else { cuts };
        let exact = fingerprint_segments(url, exact_segs, None, None);
        if let Some((_, rel, meta)) = self.find_segments_cache(clips_dir, &exact, url, cuts) {
            if let Some(seg_map) = meta.proxy_segments {
                return Some(CoveringPrimarySource {
                    relative_path: rel,
                    origin_sec: 0.,
                    duration_sec: meta.duration_sec,
                    segment_map: Some(seg_map),
                });
            }
            return Some(CoveringPrimarySource {
                relative_path: rel,
                origin_sec: meta.start_sec,
                duration_sec: meta.duration_sec,
                segment_map: None,
            });
        }
        let first_start = cuts.first()?.start_sec;
        let last_end = cuts.last()?.end_sec;
        let (_, rel, origin, dur) =
            self.find_covering(clips_dir, url, (first_start, last_end), None)?;
        Some(CoveringPrimarySource {
            relative_path: rel,
            origin_sec: origin,
            duration_sec: dur,
            segment_map: None,
        })
    }

    fn find_segments_cache(
        &mut self,
        root: &Path,
        exact: &str,
        url: &str,
        segments: &[MediaCutSegment],
    ) -> Option<(String, String, CacheMeta)> {
        let modified_at = std::fs::metadata(root.join(CACHE_DIRECTORY))
            .and_then(|meta| meta.modified())
            .ok();
        if self.cache_modified_at == modified_at {
            if let Some(found) = self.find_indexed_segments_cache(root, exact, url, segments) {
                return Some(found);
            }
        }
        self.cache_modified_at = modified_at;
        self.cache_index = Some(hydrate_cache_index(root));
        self.find_indexed_segments_cache(root, exact, url, segments)
    }

    fn find_indexed_segments_cache(
        &self,
        root: &Path,
        exact: &str,
        url: &str,
        segments: &[MediaCutSegment],
    ) -> Option<(String, String, CacheMeta)> {
        let index = self.cache_index.as_ref()?;
        if let Some(meta) = index.get(exact) {
            if meta.url == url
                && meta.proxy_segments.as_deref().is_some_and(|proxy| {
                    meta.reached_eof || EditorSourceSegmentMap::covers_cuts(proxy, segments, 0.05)
                })
            {
                if let Some(relative) = self.read_cached_file(root, exact) {
                    return Some((exact.to_owned(), relative, meta.clone()));
                }
            }
        }
        let mut stitched_candidates: Vec<_> = index
            .iter()
            .filter(|(_, meta)| {
                meta.url == url
                    && meta
                        .proxy_segments
                        .as_deref()
                        .is_some_and(|proxy| EditorSourceSegmentMap::covers_cuts(proxy, segments, 0.05))
            })
            .collect();
        stitched_candidates.sort_by(|(_, a), (_, b)| a.duration_sec.total_cmp(&b.duration_sec));
        for (fp, meta) in stitched_candidates {
            if let Some(relative) = self.read_cached_file(root, fp) {
                return Some((fp.clone(), relative, meta.clone()));
            }
        }
        let first_start = segments.first()?.start_sec;
        let last_end = segments.last()?.end_sec;
        let mut window_candidates: Vec<_> = index
            .iter()
            .filter(|(_, meta)| {
                !meta.is_stitched()
                    && meta.secondary_clip_id.is_none()
                    && meta.url == url
                    && covers(meta.start_sec, meta.end_sec, first_start, last_end, meta.reached_eof)
            })
            .collect();
        window_candidates.sort_by(|(_, a), (_, b)| {
            (a.end_sec - a.start_sec).total_cmp(&(b.end_sec - b.start_sec))
        });
        for (fp, meta) in window_candidates {
            if let Some(relative) = self.read_cached_file(root, fp) {
                return Some((fp.clone(), relative, meta.clone()));
            }
        }
        None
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
        if let Some(meta) = index.get(exact) {
            if !meta.is_stitched()
                && meta.url == url
                && (!workspace || meta.end_sec - meta.start_sec <= MAX_SECONDARY_EDITOR_SPAN_SEC)
                && covers(meta.start_sec, meta.end_sec, start, end, meta.reached_eof)
            {
                if let Some(relative) = self.read_cached_file(root, exact) {
                    return Some((exact.to_owned(), relative, Some(meta.clone())));
                }
            }
        } else if !root.join(CACHE_DIRECTORY).join(exact).join("meta.json").exists() {
            if let Some(relative) = self.read_cached_file(root, exact) {
                return Some((exact.to_owned(), relative, None));
            }
        }
        let mut candidates: Vec<_> = index
            .iter()
            .filter(|(_, meta)| {
                !meta.is_stitched()
                    && meta.url == url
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
            let meta = index
                .get(download_fp)
                .filter(|meta| {
                    !meta.is_stitched()
                        && meta.url == url
                        && covers(
                            meta.start_sec,
                            meta.end_sec,
                            start,
                            start + 1800.,
                            meta.reached_eof,
                        )
                })?
                .clone();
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
        secondary_clip_id: Option<&str>,
        staged: StagedSource,
    ) -> std::io::Result<CacheMeta> {
        let relative = cache_relative(fingerprint);
        let cache_abs = root.join(relative);
        let cache_dir = cache_abs.parent().unwrap();
        let key_start_sec = round_sec(request.start_sec);
        let key_end_sec = round_sec(request.end_sec);
        let meta = if let Some(req_segs) = &request.segments {
            let proxy_segments = staged.proxy_segments.ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "missing proxy_segments on stitched source",
                )
            })?;
            let effective_end = proxy_segments
                .last()
                .map_or(key_end_sec, |last| round_sec(last.source_end_sec));
            CacheMeta {
                url: request.url.clone(),
                start_sec: key_start_sec,
                end_sec: effective_end.max(key_start_sec + 0.001),
                key_start_sec: None,
                key_end_sec: None,
                key_segments: Some(req_segs.clone()),
                proxy_segments: Some(proxy_segments),
                source_display_width: staged
                    .source_display_pre_encode
                    .then_some(staged.source_display_width)
                    .flatten(),
                source_display_height: staged
                    .source_display_pre_encode
                    .then_some(staged.source_display_height)
                    .flatten(),
                source_display_pre_encode: staged.source_display_pre_encode
                    && staged.source_display_width.is_some()
                    && staged.source_display_height.is_some(),
                duration_sec: staged.duration_sec,
                reached_eof: staged.reached_eof,
                eof_verified: true,
                secondary_clip_id: None,
            }
        } else {
            CacheMeta {
                url: request.url.clone(),
                start_sec: key_start_sec,
                end_sec: round_sec(request.end_sec.min(request.start_sec + staged.duration_sec)),
                key_start_sec: Some(key_start_sec),
                key_end_sec: Some(key_end_sec),
                key_segments: None,
                proxy_segments: None,
                source_display_width: staged
                    .source_display_pre_encode
                    .then_some(staged.source_display_width)
                    .flatten(),
                source_display_height: staged
                    .source_display_pre_encode
                    .then_some(staged.source_display_height)
                    .flatten(),
                source_display_pre_encode: staged.source_display_pre_encode
                    && staged.source_display_width.is_some()
                    && staged.source_display_height.is_some(),
                duration_sec: staged.duration_sec,
                reached_eof: staged.reached_eof,
                eof_verified: true,
                secondary_clip_id: secondary_clip_id
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned),
            }
        };
        std::fs::create_dir_all(cache_dir)?;
        std::fs::rename(&staged.path, &cache_abs)?;
        std::fs::write(cache_dir.join("meta.json"), serde_json::to_vec(&meta)?)?;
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
        let staging_root = clips_dir.join(EDITOR_SOURCE_BUCKET).join(STAGING_DIR);
        if let Ok(staging) = std::fs::read_dir(staging_root) {
            for entry in staging.flatten() {
                if let Ok(meta) = entry.path().symlink_metadata() {
                    if !meta.file_type().is_symlink()
                        && meta.is_dir()
                        && SystemTime::now()
                            .duration_since(meta.modified().unwrap_or(SystemTime::UNIX_EPOCH))
                            .is_ok_and(|age| age > Duration::from_secs(2 * 60 * 60))
                    {
                        let _ = std::fs::remove_dir_all(entry.path());
                    }
                }
            }
        }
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
            meta.normalized(&fingerprint).map(|meta| (fingerprint, meta))
        })
        .collect()
}

pub(crate) fn sanitize_failure_log_field(raw: &str) -> String {
    let mut cleaned = Vec::new();
    for token in raw.split_whitespace() {
        let lower = token.to_ascii_lowercase();
        if lower.contains("://")
            || lower.starts_with("http:")
            || lower.starts_with("https:")
            || lower.contains("cookie")
            || lower.contains("sig=")
            || lower.contains("signature=")
            || lower.contains("expire=")
            || lower.contains("token=")
            || lower.contains("key=")
            || token.starts_with("--")
            || token.contains('?')
            || token.contains('/')
            || token.contains('\\')
        {
            cleaned.push("[redacted]".to_owned());
            continue;
        }
        let safe: String = token
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'))
            .collect();
        if !safe.is_empty() {
            cleaned.push(safe);
        }
    }
    let joined = if cleaned.is_empty() {
        "unknown".to_owned()
    } else {
        cleaned.join("_")
    };
    if joined.len() <= 96 {
        joined
    } else {
        joined[..96].to_owned()
    }
}

fn append_failure_log(
    data_dir: &Path,
    run_id: &str,
    fingerprint: &str,
    request: &EditorSourceRequest,
    failure: TerminalFailure,
) {
    let _guard = FAILURE_LOG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let logs_dir = data_dir.join(FAILURE_LOG_DIR);
    if std::fs::create_dir_all(&logs_dir).is_err() {
        return;
    }
    if !logs_dir
        .symlink_metadata()
        .is_ok_and(|m| !m.file_type().is_symlink() && m.is_dir())
    {
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&logs_dir, std::fs::Permissions::from_mode(0o700));
    }
    let log_path = logs_dir.join(FAILURE_LOG_FILE);
    if let Ok(meta) = log_path.symlink_metadata() {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return;
        }
    }
    let ts = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let requested_sec = request.expected_duration_sec();
    let actual = failure
        .actual_sec
        .map(|sec| format!("{sec:.3}"))
        .unwrap_or_else(|| "none".to_owned());
    let reason = sanitize_failure_log_field(failure.note);
    let line = format!(
        "{ts} run={run_id} fp={fingerprint} code={} stage={} window={:.3}..{:.3} requested_sec={requested_sec:.3} actual_sec={actual} elapsed_sec={:.2} reason={reason}\n",
        failure.kind.as_code(),
        failure.stage,
        request.start_sec,
        request.end_sec,
        failure.elapsed_sec,
    );
    let existing_len = std::fs::metadata(&log_path).map(|m| m.len()).unwrap_or(0);
    if existing_len.saturating_add(line.len() as u64) > MAX_FAILURE_LOG_BYTES && existing_len > 0 {
        let backup = logs_dir.join(FAILURE_LOG_BACKUP);
        if backup
            .symlink_metadata()
            .is_ok_and(|m| m.file_type().is_symlink())
        {
            return;
        }
        let _ = std::fs::rename(&log_path, &backup);
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    if let Ok(mut file) = opts.open(&log_path) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = file.set_permissions(std::fs::Permissions::from_mode(0o600));
        }
        let _ = file.write_all(line.as_bytes());
    }
}

struct StagedSource {
    path: PathBuf,
    duration_sec: f64,
    reached_eof: bool,
    proxy_segments: Option<Vec<EditorSourceSegmentMap>>,
    source_display_width: Option<u32>,
    source_display_height: Option<u32>,
    source_display_pre_encode: bool,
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
    started: Instant,
) -> Result<StagedSource, Option<TerminalFailure>> {
    let root = &state.0.config.clips_dir;
    let fail = |kind, stage, actual_sec, note| {
        Some(TerminalFailure {
            kind,
            stage,
            actual_sec,
            elapsed_sec: started.elapsed().as_secs_f64(),
            note,
        })
    };
    let Some(staging_dir) = root.join(&request.out_path).parent().map(Path::to_owned) else {
        return Err(fail(
            EditorSourceErrorKind::DownloadFailed,
            "validate",
            None,
            "staging_path",
        ));
    };
    if std::fs::create_dir_all(&staging_dir).is_err() {
        return Err(fail(
            EditorSourceErrorKind::DownloadFailed,
            "validate",
            None,
            "staging_dir",
        ));
    }
    let dir = StagingDir(staging_dir);
    let (pipeline, _) = tokio::select! {
        _ = cancel.cancelled() => return Err(None),
        result = state.pipeline() => match result {
            Ok(pair) => pair,
            Err(_) => return Err(fail(EditorSourceErrorKind::DownloadFailed, "validate", None, "tools_unavailable")),
        },
    };
    let expected_sec = request.expected_duration_sec();
    let wait = work_wait(expected_sec);
    let mut work = Box::pin(pipeline.run_editor_source(request, cancel));
    let result = match tokio::time::timeout(wait, work.as_mut()).await {
        Ok(Ok(result)) => result,
        Ok(Err(err)) => {
            if cancel.is_cancelled() {
                return Err(None);
            }
            if let Some(typed) = err.downcast_ref::<EditorSourceError>() {
                if typed.kind == EditorSourceErrorKind::Cancelled {
                    return Err(None);
                }
                return Err(Some(TerminalFailure {
                    kind: typed.kind,
                    stage: typed.stage.as_str(),
                    actual_sec: typed.actual_sec,
                    elapsed_sec: started.elapsed().as_secs_f64(),
                    note: typed.note.unwrap_or(typed.kind.as_code()),
                }));
            }
            return Err(fail(
                EditorSourceErrorKind::DownloadFailed,
                "fallback",
                None,
                "pipeline_failed",
            ));
        }
        Err(_) => {
            cancel.cancel();
            let _ = tokio::time::timeout(SETTLE_AFTER_CANCEL, work).await;
            return Err(fail(
                EditorSourceErrorKind::Timeout,
                "outer",
                None,
                "outer_work_wait_timeout",
            ));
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
        return Err(fail(
            EditorSourceErrorKind::DownloadFailed,
            "validate",
            Some(result.duration_sec),
            "invalid_dimensions",
        ));
    }
    if !result.reached_eof && result.duration_sec + EOF_TOLERANCE_SEC < expected_sec {
        return Err(fail(
            EditorSourceErrorKind::Truncated,
            "validate",
            Some(result.duration_sec),
            "short_unverified_output",
        ));
    }
    if request.segments.is_some()
        && !result
            .proxy_segments
            .as_deref()
            .is_some_and(EditorSourceSegmentMap::valid_list)
    {
        return Err(fail(
            EditorSourceErrorKind::DownloadFailed,
            "validate",
            Some(result.duration_sec),
            "invalid_proxy_segments",
        ));
    }
    let Ok(path) = media::checked_path(root, &request.out_path) else {
        return Err(fail(
            EditorSourceErrorKind::DownloadFailed,
            "validate",
            Some(result.duration_sec),
            "invalid_staged_path",
        ));
    };
    if path.metadata().map(|m| m.len()).unwrap_or(0) == 0 {
        return Err(fail(
            EditorSourceErrorKind::DownloadFailed,
            "validate",
            Some(result.duration_sec),
            "empty_staged_file",
        ));
    }
    Ok(StagedSource {
        path,
        duration_sec: result.duration_sec,
        reached_eof: result.reached_eof,
        proxy_segments: result.proxy_segments,
        source_display_width: result.source_display_width,
        source_display_height: result.source_display_height,
        source_display_pre_encode: result.source_display_pre_encode,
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
                    key_start_sec: None,
                    key_end_sec: None,
                    key_segments: None,
                    proxy_segments: None,
                    source_display_width: None,
                    source_display_height: None,
                    source_display_pre_encode: false,
                    duration_sec: end - start,
                    reached_eof: false,
                    eof_verified: false,
                    secondary_clip_id: None,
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
                segments: None,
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
        store.finish_flight(&fp, Err(None));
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
                    key_start_sec: None,
                    key_end_sec: None,
                    key_segments: None,
                    proxy_segments: None,
                    source_display_width: None,
                    source_display_height: None,
                    source_display_pre_encode: false,
                    duration_sec: 8.0,
                    reached_eof: false,
                    eof_verified: false,
                    secondary_clip_id: None,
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

    #[test]
    fn prune_cache_cleans_stale_staging_even_when_cache_dir_missing() {
        let root = tempfile::tempdir().unwrap();
        let staging_root = root.path().join(EDITOR_SOURCE_BUCKET).join(STAGING_DIR);
        let stale = staging_root.join("stale-run");
        let fresh = staging_root.join("fresh-run");
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::create_dir_all(&fresh).unwrap();
        let stale_file = std::fs::File::create(stale.join("source.mp4")).unwrap();
        let _ = std::fs::File::create(fresh.join("source.mp4")).unwrap();
        filetime_backdate(&stale, &stale_file, Duration::from_secs(3 * 3600));

        let mut store = Store::default();
        store.prune_cache(root.path());
        assert!(!stale.exists(), "stale staging dir must be pruned without cache dir");
        assert!(fresh.is_dir(), "fresh staging dir must be preserved");
    }

    fn filetime_backdate(dir: &Path, file: &std::fs::File, age: Duration) {
        let past = SystemTime::now() - age;
        file.set_modified(past).unwrap();
        if let Ok(dir_handle) = std::fs::File::open(dir) {
            let _ = dir_handle.set_modified(past);
        }
    }

    #[test]
    fn failure_log_sanitizes_secrets_and_rotates_when_bounded_size_exceeded() {
        let raw = "https://googlevideo.com/videoplayback?expire=999&sig=TOPSECRET --cookies /Users/ren/cookies.txt token=abc123 direct_timeout";
        let sanitized = sanitize_failure_log_field(raw);
        assert!(!sanitized.contains("TOPSECRET"), "{sanitized}");
        assert!(!sanitized.contains("googlevideo"), "{sanitized}");
        assert!(!sanitized.contains("cookies.txt"), "{sanitized}");
        assert!(!sanitized.contains("token="), "{sanitized}");
        assert!(sanitized.contains("direct_timeout"), "{sanitized}");

        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().join("data");
        let req = EditorSourceRequest {
            url: "https://youtube.com/watch?v=secret_watch_id".to_owned(),
            start_sec: 65.15,
            end_sec: 965.15,
            segments: None,
            editor_source_cache_scope: None,
            out_path: ".editor-source/staging/run/source.mp4".to_owned(),
        };
        for i in 0..2600 {
            append_failure_log(
                &data_dir,
                &format!("run-{i:04}"),
                "e0fb479fbe85d727c043d4ac5aadf7be",
                &req,
                TerminalFailure {
                    kind: EditorSourceErrorKind::Truncated,
                    stage: "fallback",
                    actual_sec: Some(251.867),
                    elapsed_sec: 150.25,
                    note: "https://googlevideo.com/videoplayback?sig=LEAK --cookies /tmp/c.txt direct_truncated",
                },
            );
        }
        let log_path = data_dir.join(FAILURE_LOG_DIR).join(FAILURE_LOG_FILE);
        let backup_path = data_dir.join(FAILURE_LOG_DIR).join(FAILURE_LOG_BACKUP);
        assert!(log_path.is_file());
        assert!(backup_path.is_file(), "log must rotate once cap is reached");
        assert!(log_path.metadata().unwrap().len() <= MAX_FAILURE_LOG_BYTES);
        assert!(backup_path.metadata().unwrap().len() <= MAX_FAILURE_LOG_BYTES);
        let content = std::fs::read_to_string(&log_path).unwrap();
        assert!(!content.contains("LEAK"));
        assert!(!content.contains("secret_watch_id"));
        assert!(content.contains("code=truncated"));
        assert!(content.contains("actual_sec=251.867"));
    }

    #[tokio::test]
    async fn legacy_unverified_short_eof_does_not_poison_exact_or_covering_lookups() {
        let root = tempfile::tempdir().unwrap();
        let state = app(root.path());
        let url = "https://example.test/long-vod";
        let fp_900 = source_fingerprint(url, 65.15, 965.15);
        let file = state.0.config.clips_dir.join(cache_relative(&fp_900));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"partial-251s").unwrap();
        std::fs::write(
            file.with_file_name("meta.json"),
            serde_json::to_vec(&CacheMeta {
                url: url.to_owned(),
                start_sec: 65.15,
                end_sec: 317.017,
                key_start_sec: None,
                key_end_sec: None,
                key_segments: None,
                proxy_segments: None,
                source_display_width: None,
                source_display_height: None,
                source_display_pre_encode: false,
                duration_sec: 251.867,
                reached_eof: true,
                eof_verified: false,
                secondary_clip_id: None,
            })
            .unwrap(),
        )
        .unwrap();

        let mut store = Store::default();
        let _hold = state
            .0
            .editor_source_slots
            .clone()
            .try_acquire_many_owned(4)
            .unwrap();

        let exact_900 = store
            .resolve_for_get(&state, WORKSPACE_SCOPE, url, 65.15, 965.15, None)
            .await;
        assert_eq!(exact_900.source_url, None);
        assert_eq!(exact_900.source_prep.unwrap()["status"], "preparing");

        let wider = store
            .resolve_for_get(&state, WORKSPACE_SCOPE, url, 70.0, 400.0, None)
            .await;
        assert_eq!(wider.source_url, None);
        assert_eq!(wider.source_prep.unwrap()["status"], "preparing");

        let genuinely_covered = store
            .resolve_for_get(&state, WORKSPACE_SCOPE, url, 70.0, 150.0, None)
            .await;
        assert_eq!(
            genuinely_covered.source_url,
            Some(stream_path(WORKSPACE_SCOPE, &fp_900))
        );
        let prep = genuinely_covered.source_prep.unwrap();
        assert_eq!(prep["status"], "ready");
        assert_eq!(prep["coveredEndSec"], 317.017);
        assert!(prep.get("reachedEof").is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn app_stop_token_cancels_active_prep_and_cleans_staging() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("data/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(
            bin.join("yt-dlp"),
            "#!/bin/sh\nsleep 30\n",
        )
        .unwrap();
        for name in ["ffprobe", "ffmpeg"] {
            std::fs::write(bin.join(name), "#!/bin/sh\nexit 0\n").unwrap();
        }
        for name in ["yt-dlp", "ffprobe", "ffmpeg"] {
            std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        let state = app(root.path());
        let url = "https://youtube.com/watch?v=stop_cancel";
        {
            let mut store = state.0.editor_source.write().await;
            let res = store.resolve(&state, WORKSPACE_SCOPE, url, (10.0, 40.0), None, false);
            assert_eq!(res.source_prep.unwrap()["status"], "preparing");
        }
        let staging_root = state
            .0
            .config
            .clips_dir
            .join(EDITOR_SOURCE_BUCKET)
            .join(STAGING_DIR);
        for _ in 0..60 {
            if std::fs::read_dir(&staging_root)
                .ok()
                .is_some_and(|mut d| d.next().is_some())
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        state.0.stop.cancel();
        for _ in 0..80 {
            if state.0.editor_source.read().await.flights.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(state.0.editor_source.read().await.flights.is_empty());
        let remaining_staging = std::fs::read_dir(&staging_root)
            .map(|d| d.count())
            .unwrap_or(0);
        assert_eq!(remaining_staging, 0, "staging run dir must be removed on stop");
        assert!(
            !state
                .0
                .config
                .data_dir
                .join(FAILURE_LOG_DIR)
                .join(FAILURE_LOG_FILE)
                .exists(),
            "app stop cancellation must not record a terminal failure log"
        );
    }
}
