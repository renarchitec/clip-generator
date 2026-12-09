use crate::tools::{self, ToolPaths};
use anyhow::{bail, Result};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env,
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio_util::sync::CancellationToken;

pub const CACHE_REL_DIR: &str = ".render-source-cache/v1";
pub const DEFAULT_TTL: Duration = Duration::from_secs(24 * 60 * 60);
pub const DEFAULT_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const DEFAULT_STALE_STAGING_TTL: Duration = Duration::from_secs(60 * 60);
pub const COVERAGE_META_VERSION: u32 = 1;
pub const COVERAGE_BOUND_EPS_SEC: f64 = 0.0005;

const SCHEMA_VERSION: &str = "dartclip-render-source-cache-v1";
const CMD_POLICY_VERSION: &str = "ytdlp-merge-mp4-n8-v1";
const CONTAINER_POLICY: &str = "merge-output-format=mp4;exts=mp4,webm,mkv,mov";
const ALLOWED_EXTS: &[&str] = &["mp4", "webm", "mkv", "mov"];
const LOCK_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_COOKIES_BYTES: u64 = 16 * 1024 * 1024;
const SMALL_TOOL_HASH_LIMIT: u64 = 64 * 1024;
const COPY_CHUNK_BYTES: usize = 64 * 1024;
const MAX_SUPERSET_SCAN_ENTRIES: usize = 512;
const MAX_SUPERSET_PROBE_CANDIDATES: usize = 8;

static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenderSourceCacheScope {
    DesktopLocal,
    ServerOwner(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenderSourceRole {
    Primary,
    Secondary,
}

impl RenderSourceRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Secondary => "secondary",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenderSourceRequestKind {
    Section { start: String, end: String },
    Full,
}

impl RenderSourceRequestKind {
    pub fn section(window: (f64, f64)) -> Option<Self> {
        let (start, end) = window;
        if !start.is_finite() || !end.is_finite() || start < 0.0 || end <= start {
            return None;
        }
        Some(Self::Section {
            start: format!("{start:.3}"),
            end: format!("{end:.3}"),
        })
    }

    pub fn section_arg(&self) -> Option<String> {
        match self {
            Self::Section { start, end } => Some(format!("*{start}-{end}")),
            Self::Full => None,
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Section { .. } => "section",
            Self::Full => "full",
        }
    }
}

#[derive(Debug, Clone, Default)]
pub enum CookieSource {
    #[default]
    ProcessEnv,
    Fixed(Option<PathBuf>),
    Shared(Arc<Mutex<Option<PathBuf>>>),
}

impl CookieSource {
    pub fn resolve(&self) -> Option<PathBuf> {
        match self {
            Self::ProcessEnv => env::var_os("YTDLP_COOKIES_FILE")
                .filter(|p| !p.is_empty())
                .map(PathBuf::from),
            Self::Fixed(path) => path.clone().filter(|p| !p.as_os_str().is_empty()),
            Self::Shared(slot) => slot
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .filter(|p| !p.as_os_str().is_empty()),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RenderSourceCachePolicy {
    pub scope: Option<RenderSourceCacheScope>,
    pub root_override: Option<PathBuf>,
    pub ttl_override: Option<Duration>,
    pub max_bytes_override: Option<u64>,
    pub stale_staging_ttl_override: Option<Duration>,
    pub min_free_bytes_override: Option<u64>,
    pub cookie_source: CookieSource,
    pub ytdlp_config_paths_override: Option<Vec<PathBuf>>,
    pub external_auth_env_override: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct CacheLimits {
    pub ttl: Duration,
    pub max_bytes: u64,
    pub stale_staging_ttl: Duration,
    pub min_free_bytes: u64,
}

impl CacheLimits {
    pub fn from_policy(policy: &RenderSourceCachePolicy) -> Self {
        let ttl = policy
            .ttl_override
            .or_else(|| {
                env::var("DARTCLIP_RENDER_CACHE_TTL_SECS")
                    .ok()?
                    .trim()
                    .parse::<u64>()
                    .ok()
                    .map(Duration::from_secs)
            })
            .unwrap_or(DEFAULT_TTL);
        let max_bytes = policy
            .max_bytes_override
            .or_else(|| {
                env::var("DARTCLIP_RENDER_CACHE_MAX_BYTES")
                    .ok()?
                    .trim()
                    .parse::<u64>()
                    .ok()
            })
            .unwrap_or(DEFAULT_MAX_BYTES);
        let stale_staging_ttl = policy
            .stale_staging_ttl_override
            .unwrap_or(DEFAULT_STALE_STAGING_TTL);
        let min_free_bytes = policy
            .min_free_bytes_override
            .unwrap_or_else(min_free_gb_bytes);
        Self {
            ttl,
            max_bytes,
            stale_staging_ttl,
            min_free_bytes,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthFingerprint {
    Anonymous,
    CookiesSha256(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthSnapshot {
    pub fingerprint: AuthFingerprint,
    pub cookies_path: Option<PathBuf>,
    toolchain_fingerprint: String,
}

#[derive(Debug, Clone)]
pub struct CacheKeyRequest<'a> {
    pub scope: Option<&'a RenderSourceCacheScope>,
    pub is_live_dvr: bool,
    pub url: &'a str,
    pub role: RenderSourceRole,
    pub kind: RenderSourceRequestKind,
    pub format_selector: &'a str,
    pub force_keyframes: bool,
    pub cut_encode_args: &'a str,
    pub live_match_filter: &'a str,
    pub tools: &'a ToolPaths,
    pub policy: &'a RenderSourceCachePolicy,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CachePlan {
    Eligible {
        key_hex: String,
        group_key_hex: String,
        snapshot: AuthSnapshot,
    },
    Bypass {
        key_hex: Option<String>,
        reason: &'static str,
        cookies_path: Option<PathBuf>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CoverageKind {
    SectionPreservedPts,
    FullPlaybackZero,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedCoverage {
    pub version: u32,
    pub kind: CoverageKind,
    pub strategy: String,
    pub covered_start_sec: f64,
    pub covered_end_sec: f64,
    pub video_time_base_num: u32,
    pub video_time_base_den: u32,
    pub first_video_pts: i64,
    pub end_video_pts: i64,
    pub source_zero_us: i64,
    pub format_start_us: i64,
    pub has_audio: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_covered_start_sec: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_covered_end_sec: Option<f64>,
}

impl VerifiedCoverage {
    pub fn is_structurally_valid(&self) -> bool {
        if self.version != COVERAGE_META_VERSION
            || self.strategy.is_empty()
            || self.strategy.len() > 64
            || !self
                .strategy
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
            || !self.covered_start_sec.is_finite()
            || !self.covered_end_sec.is_finite()
            || self.covered_start_sec < 0.0
            || self.covered_end_sec <= self.covered_start_sec
            || self.video_time_base_num == 0
            || self.video_time_base_den == 0
            || self.end_video_pts <= self.first_video_pts
        {
            return false;
        }
        match (self.audio_covered_start_sec, self.audio_covered_end_sec) {
            (None, None) => true,
            (Some(s), Some(e)) => s.is_finite() && e.is_finite() && e > s,
            _ => false,
        }
    }

    pub fn span_sec(&self) -> f64 {
        (self.covered_end_sec - self.covered_start_sec).max(0.0)
    }

    pub fn video_zero_pts(&self) -> i64 {
        rescale_us_to_pts(
            self.source_zero_us,
            (self.video_time_base_num, self.video_time_base_den),
        )
    }

    /// Playback time in source coordinates corresponding to `0.0` in non-`-copyts` FFmpeg input seeks.
    pub fn playback_origin_sec(&self) -> f64 {
        ((self.format_start_us - self.source_zero_us) as f64) / 1_000_000.0
    }

    /// Integer file-PTS ceiling for half-open `[cut_start, cut_end)` inside `trim=start_pts=S:end_pts=E`.
    pub fn source_sec_to_file_pts_ceil(&self, source_sec: f64) -> Option<i64> {
        if !source_sec.is_finite() || source_sec < 0.0 {
            return None;
        }
        let ns = (source_sec * 1_000_000_000.0).round() as i128;
        let adj_ns = ns.saturating_sub(2).max(0);
        let numer = adj_ns * i128::from(self.video_time_base_den);
        let denom = 1_000_000_000_i128 * i128::from(self.video_time_base_num);
        let source_pts = if numer == 0 {
            0
        } else {
            (numer + denom - 1) / denom
        };
        let file_pts = source_pts + i128::from(self.video_zero_pts());
        i64::try_from(file_pts).ok()
    }

    pub fn audio_trim_bounds(&self, cut_start_sec: f64, cut_end_sec: f64) -> (f64, f64) {
        let zero_sec = (self.source_zero_us as f64) / 1_000_000.0;
        (cut_start_sec + zero_sec, cut_end_sec + zero_sec)
    }

    /// Bounded preroll relative to `format.start_time` plus bounded read span for `-copyts` slicing.
    pub fn preroll_seek_and_span(
        &self,
        cut_start_sec: f64,
        cut_end_sec: f64,
    ) -> (Option<f64>, f64) {
        let zero_sec = (self.source_zero_us as f64) / 1_000_000.0;
        let fmt_start_sec = (self.format_start_us as f64) / 1_000_000.0;
        let target_file_sec = cut_start_sec + zero_sec;
        let rel_to_start = (target_file_sec - fmt_start_sec).max(0.0);
        let preroll_rel = (rel_to_start - 2.0).max(0.0);
        let preroll_lead = rel_to_start - preroll_rel;
        let read_span = preroll_lead + (cut_end_sec - cut_start_sec).max(0.001) + 1.0;
        ((preroll_rel > 0.05).then_some(preroll_rel), read_span)
    }

    pub fn covers_window(&self, (req_start, req_end): (f64, f64)) -> bool {
        if !req_start.is_finite() || !req_end.is_finite() || req_start < 0.0 || req_end <= req_start
        {
            return false;
        }
        if self.covered_start_sec > req_start + COVERAGE_BOUND_EPS_SEC
            || self.covered_end_sec < req_end - COVERAGE_BOUND_EPS_SEC
        {
            return false;
        }
        let guarded_end = (req_end - COVERAGE_BOUND_EPS_SEC).max(req_start);
        let Some(req_end_pts) = self.source_sec_to_file_pts_ceil(guarded_end) else {
            return false;
        };
        req_end_pts <= self.end_video_pts
    }

    pub fn intersect_with(&self, actual: &Self) -> Option<Self> {
        if self.kind != actual.kind
            || self.video_time_base_num != actual.video_time_base_num
            || self.video_time_base_den != actual.video_time_base_den
        {
            return None;
        }
        let covered_start_sec = self.covered_start_sec.max(actual.covered_start_sec);
        let covered_end_sec = self.covered_end_sec.min(actual.covered_end_sec);
        if covered_end_sec <= covered_start_sec {
            return None;
        }
        let mut merged = actual.clone();
        merged.strategy.clone_from(&self.strategy);
        merged.covered_start_sec = covered_start_sec;
        merged.covered_end_sec = covered_end_sec;
        merged.first_video_pts = self.first_video_pts.max(actual.first_video_pts);
        merged.end_video_pts = self.end_video_pts.min(actual.end_video_pts);
        if merged.end_video_pts <= merged.first_video_pts {
            return None;
        }
        Some(merged)
    }
}

#[derive(Debug, Clone)]
pub struct PinnedCacheHit {
    pub path: PathBuf,
    pub key_hex: String,
    pub coverage: Option<VerifiedCoverage>,
    pub reason: &'static str,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntryMeta {
    version: u32,
    ext: String,
    size_bytes: u64,
    sha256: String,
    created_at_unix_ms: u64,
    token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    coverage: Option<VerifiedCoverage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StagingReservation {
    reserved_bytes: u64,
}

pub fn cache_root_for(clips_dir: &Path, policy: &RenderSourceCachePolicy) -> PathBuf {
    policy
        .root_override
        .clone()
        .unwrap_or_else(|| clips_dir.join(CACHE_REL_DIR))
}

pub fn emit_event(
    event: &str,
    key_hex: Option<&str>,
    role: RenderSourceRole,
    kind: &RenderSourceRequestKind,
    reason: &str,
) {
    let key_short = key_hex
        .filter(|k| k.len() >= 12)
        .map(|k| &k[..12])
        .unwrap_or("none");
    eprintln!(
        "[render-source-cache] event={event} key={key_short} role={} kind={} reason={reason}",
        role.as_str(),
        kind.label()
    );
}

pub fn plan_request(req: &CacheKeyRequest<'_>) -> CachePlan {
    let cookies_fallback = req.policy.cookie_source.resolve();
    if req.is_live_dvr {
        return CachePlan::Bypass {
            key_hex: None,
            reason: "live_dvr",
            cookies_path: cookies_fallback,
        };
    }
    let Some(scope) = req.scope.filter(valid_scope) else {
        return CachePlan::Bypass {
            key_hex: None,
            reason: "unscoped",
            cookies_path: cookies_fallback,
        };
    };
    let Ok(parsed) = reqwest::Url::parse(req.url) else {
        return CachePlan::Bypass {
            key_hex: None,
            reason: "non_http_url",
            cookies_path: cookies_fallback,
        };
    };
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host().is_none() {
        return CachePlan::Bypass {
            key_hex: None,
            reason: "non_http_url",
            cookies_path: cookies_fallback,
        };
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return CachePlan::Bypass {
            key_hex: None,
            reason: "url_credentials",
            cookies_path: cookies_fallback,
        };
    }
    if has_external_auth_env(req.policy) {
        return CachePlan::Bypass {
            key_hex: None,
            reason: "external_auth_env",
            cookies_path: cookies_fallback,
        };
    }
    let config_revisions = match inspect_ytdlp_configs(&req.tools.ytdlp, req.policy) {
        Ok(revs) => revs,
        Err(reason) => {
            return CachePlan::Bypass {
                key_hex: None,
                reason,
                cookies_path: cookies_fallback,
            };
        }
    };
    let (fingerprint, cookies_path) = match snapshot_cookies(&req.policy.cookie_source) {
        Ok(pair) => pair,
        Err(reason) => {
            return CachePlan::Bypass {
                key_hex: None,
                reason,
                cookies_path: cookies_fallback,
            };
        }
    };
    let toolchain_fingerprint = compute_toolchain_fingerprint(req.tools, &config_revisions);
    let key_hex = build_key_hex(
        scope,
        &fingerprint,
        req.url,
        req.role,
        &req.kind,
        req.format_selector,
        req.force_keyframes,
        req.cut_encode_args,
        req.live_match_filter,
        &toolchain_fingerprint,
    );
    let group_key_hex = build_group_key_hex(
        scope,
        &fingerprint,
        req.url,
        req.role,
        req.format_selector,
        req.live_match_filter,
        &toolchain_fingerprint,
    );
    CachePlan::Eligible {
        key_hex,
        group_key_hex,
        snapshot: AuthSnapshot {
            fingerprint,
            cookies_path,
            toolchain_fingerprint,
        },
    }
}

pub fn build_key_from_snapshot(
    scope: &RenderSourceCacheScope,
    snapshot: &AuthSnapshot,
    url: &str,
    role: RenderSourceRole,
    kind: &RenderSourceRequestKind,
    format_selector: &str,
    force_keyframes: bool,
    cut_encode_args: &str,
    live_match_filter: &str,
) -> String {
    build_key_hex(
        scope,
        &snapshot.fingerprint,
        url,
        role,
        kind,
        format_selector,
        force_keyframes,
        cut_encode_args,
        live_match_filter,
        &snapshot.toolchain_fingerprint,
    )
}

pub fn build_group_key_from_snapshot(
    scope: &RenderSourceCacheScope,
    snapshot: &AuthSnapshot,
    url: &str,
    role: RenderSourceRole,
    format_selector: &str,
    live_match_filter: &str,
) -> String {
    build_group_key_hex(
        scope,
        &snapshot.fingerprint,
        url,
        role,
        format_selector,
        live_match_filter,
        &snapshot.toolchain_fingerprint,
    )
}

pub fn build_group_key_hex(
    scope: &RenderSourceCacheScope,
    auth: &AuthFingerprint,
    url: &str,
    role: RenderSourceRole,
    format_selector: &str,
    live_match_filter: &str,
    toolchain_fingerprint: &str,
) -> String {
    let mut hasher = Sha256::new();
    push_field(&mut hasher, b"schema", SCHEMA_VERSION.as_bytes());
    push_field(&mut hasher, b"cmd_policy", CMD_POLICY_VERSION.as_bytes());
    match scope {
        RenderSourceCacheScope::DesktopLocal => {
            push_field(&mut hasher, b"scope:desktop", b"local-single-profile");
        }
        RenderSourceCacheScope::ServerOwner(owner) => {
            push_field(&mut hasher, b"scope:server", owner.as_bytes());
        }
    }
    match auth {
        AuthFingerprint::Anonymous => {
            push_field(&mut hasher, b"auth:anonymous", b"");
        }
        AuthFingerprint::CookiesSha256(hex) => {
            push_field(&mut hasher, b"auth:cookies-sha256", hex.as_bytes());
        }
    }
    push_field(&mut hasher, b"url", url.as_bytes());
    push_field(&mut hasher, b"role", role.as_str().as_bytes());
    push_field(&mut hasher, b"format_selector", format_selector.as_bytes());
    push_field(
        &mut hasher,
        b"container_policy",
        CONTAINER_POLICY.as_bytes(),
    );
    push_field(
        &mut hasher,
        b"live_match_filter",
        live_match_filter.as_bytes(),
    );
    push_field(&mut hasher, b"toolchain", toolchain_fingerprint.as_bytes());
    hex_lower(&hasher.finalize())
}

pub fn build_key_hex(
    scope: &RenderSourceCacheScope,
    auth: &AuthFingerprint,
    url: &str,
    role: RenderSourceRole,
    kind: &RenderSourceRequestKind,
    format_selector: &str,
    force_keyframes: bool,
    cut_encode_args: &str,
    live_match_filter: &str,
    toolchain_fingerprint: &str,
) -> String {
    let mut hasher = Sha256::new();
    push_field(&mut hasher, b"schema", SCHEMA_VERSION.as_bytes());
    push_field(&mut hasher, b"cmd_policy", CMD_POLICY_VERSION.as_bytes());
    match scope {
        RenderSourceCacheScope::DesktopLocal => {
            push_field(&mut hasher, b"scope:desktop", b"local-single-profile");
        }
        RenderSourceCacheScope::ServerOwner(owner) => {
            push_field(&mut hasher, b"scope:server", owner.as_bytes());
        }
    }
    match auth {
        AuthFingerprint::Anonymous => {
            push_field(&mut hasher, b"auth:anonymous", b"");
        }
        AuthFingerprint::CookiesSha256(hex) => {
            push_field(&mut hasher, b"auth:cookies-sha256", hex.as_bytes());
        }
    }
    push_field(&mut hasher, b"url", url.as_bytes());
    push_field(&mut hasher, b"role", role.as_str().as_bytes());
    match kind {
        RenderSourceRequestKind::Section { .. } => {
            let arg = kind.section_arg().unwrap_or_default();
            push_field(&mut hasher, b"kind:section", arg.as_bytes());
        }
        RenderSourceRequestKind::Full => {
            push_field(&mut hasher, b"kind:full", b"");
        }
    }
    push_field(&mut hasher, b"format_selector", format_selector.as_bytes());
    push_field(
        &mut hasher,
        b"container_policy",
        CONTAINER_POLICY.as_bytes(),
    );
    push_field(
        &mut hasher,
        b"force_keyframes",
        if force_keyframes { b"1" } else { b"0" },
    );
    push_field(&mut hasher, b"cut_encode_args", cut_encode_args.as_bytes());
    push_field(
        &mut hasher,
        b"live_match_filter",
        live_match_filter.as_bytes(),
    );
    push_field(&mut hasher, b"toolchain", toolchain_fingerprint.as_bytes());
    hex_lower(&hasher.finalize())
}

pub fn prune_before_job(clips_dir: &Path, policy: &RenderSourceCachePolicy) {
    let root = cache_root_for(clips_dir, policy);
    if !root.exists() {
        return;
    }
    let limits = CacheLimits::from_policy(policy);
    if let Ok(Some(lock)) = try_lock_blocking(&root) {
        let _ = prune_locked(&root, &limits, 0, None);
        drop(lock);
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn lookup_and_pin(
    cache_root: &Path,
    limits: &CacheLimits,
    key_hex: &str,
    role: RenderSourceRole,
    kind: &RenderSourceRequestKind,
    dest_dir: &Path,
    dest_prefix: &str,
    ffprobe: &Path,
    cancel: &CancellationToken,
) -> Result<Option<PathBuf>> {
    Ok(lookup_exact_with_meta(
        cache_root,
        limits,
        key_hex,
        role,
        kind,
        dest_dir,
        dest_prefix,
        ffprobe,
        true,
        "ok",
        cancel,
    )
    .await?
    .map(|hit| hit.path))
}

#[allow(clippy::too_many_arguments)]
pub async fn lookup_exact_with_meta(
    cache_root: &Path,
    limits: &CacheLimits,
    key_hex: &str,
    role: RenderSourceRole,
    kind: &RenderSourceRequestKind,
    dest_dir: &Path,
    dest_prefix: &str,
    ffprobe: &Path,
    emit_miss: bool,
    hit_reason: &'static str,
    cancel: &CancellationToken,
) -> Result<Option<PinnedCacheHit>> {
    if cancel.is_cancelled() {
        bail!("job cancelled");
    }
    if !valid_hex_64(key_hex) {
        emit_event("bypass", None, role, kind, "invalid_key");
        return Ok(None);
    }
    if limits.max_bytes == 0 {
        emit_event("bypass", Some(key_hex), role, kind, "disabled");
        return Ok(None);
    }
    match fs::symlink_metadata(cache_root.join("entries")) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if emit_miss {
                emit_event("miss", Some(key_hex), role, kind, "not_found");
            }
            return Ok(None);
        }
        Err(_) => {
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            return Ok(None);
        }
        Ok(m) if m.file_type().is_symlink() || !m.is_dir() => {
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            return Ok(None);
        }
        Ok(_) => {}
    }

    let Some(pinned) = pin_entry_under_lock(
        cache_root,
        limits,
        key_hex,
        None,
        role,
        kind,
        dest_dir,
        dest_prefix,
        emit_miss,
        cancel,
    )
    .await?
    else {
        return Ok(None);
    };

    let Some((pinned_path, meta)) = validate_pinned_integrity(
        cache_root,
        key_hex,
        role,
        kind,
        dest_dir,
        dest_prefix,
        pinned,
        ffprobe,
        cancel,
    )
    .await?
    else {
        return Ok(None);
    };

    let verified_coverage = if let Some(stored_cov) = &meta.coverage {
        match probe_verified_coverage(
            ffprobe,
            &pinned_path,
            stored_cov.kind,
            &stored_cov.strategy,
            Some((stored_cov.covered_start_sec, stored_cov.covered_end_sec)),
            cancel,
        )
        .await?
        {
            Some(actual) => stored_cov.intersect_with(&actual),
            None => None,
        }
    } else {
        None
    };

    emit_event("hit", Some(key_hex), role, kind, hit_reason);
    Ok(Some(PinnedCacheHit {
        path: pinned_path,
        key_hex: key_hex.to_owned(),
        coverage: verified_coverage,
        reason: hit_reason,
    }))
}

#[allow(clippy::too_many_arguments)]
pub async fn lookup_superset_section_and_pin(
    cache_root: &Path,
    limits: &CacheLimits,
    group_key_hex: &str,
    window: (f64, f64),
    role: RenderSourceRole,
    kind: &RenderSourceRequestKind,
    dest_dir: &Path,
    dest_prefix: &str,
    ffprobe: &Path,
    deadline: Option<Instant>,
    cancel: &CancellationToken,
) -> Result<Option<PinnedCacheHit>> {
    if cancel.is_cancelled() {
        bail!("job cancelled");
    }
    if !valid_hex_64(group_key_hex) || limits.ttl.is_zero() || limits.max_bytes == 0 {
        return Ok(None);
    }
    if deadline.is_some_and(|d| Instant::now() >= d) {
        emit_event("bypass", None, role, kind, "deadline_expired");
        return Ok(None);
    }
    if !is_real_dir(&cache_root.join("entries")) {
        return Ok(None);
    }

    let lock = match acquire_lock(cache_root, cancel).await? {
        Some(lock) => lock,
        None => {
            emit_event("bypass", None, role, kind, "cache_io_error");
            return Ok(None);
        }
    };
    let entries_root = cache_root.join("entries");
    if !is_real_dir(cache_root) || !is_real_dir(&entries_root) {
        drop(lock);
        emit_event("bypass", None, role, kind, "cache_io_error");
        return Ok(None);
    }

    let now_ms = now_unix_ms();
    let ttl_ms = limits.ttl.as_millis() as u64;
    let mut candidates = Vec::new();
    if let Ok(dir_iter) = fs::read_dir(&entries_root) {
        for (scanned, entry) in dir_iter.flatten().enumerate() {
            if scanned >= MAX_SUPERSET_SCAN_ENTRIES {
                break;
            }
            let path = entry.path();
            let name = entry.file_name();
            let Some(cand_key) = name.to_str() else {
                continue;
            };
            if !valid_hex_64(cand_key) || !is_real_dir(&path) {
                continue;
            }
            let meta_path = path.join("meta.json");
            let Some(meta) = read_entry_meta(&meta_path) else {
                continue;
            };
            if now_ms.saturating_sub(meta.created_at_unix_ms) > ttl_ms {
                continue;
            }
            if meta.group_key.as_deref() != Some(group_key_hex) {
                continue;
            }
            let Some(cov) = &meta.coverage else {
                // Reject legacy or unverified Section entries without proven source-PTS coverage.
                continue;
            };
            if cov.kind != CoverageKind::SectionPreservedPts || !cov.covers_window(window) {
                continue;
            }
            let media_path = path.join(format!("media.{}", meta.ext));
            if !media_path
                .symlink_metadata()
                .is_ok_and(|m| m.file_type().is_file())
            {
                continue;
            }
            let access_mtime = fs::metadata(&meta_path)
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            candidates.push((
                cov.span_sec(),
                access_mtime,
                meta.created_at_unix_ms,
                cand_key.to_owned(),
            ));
        }
    }
    drop(lock);

    // Narrowest covering span first, then newest access mtime, newest creation time, deterministic key.
    candidates.sort_by(|a, b| {
        a.0.total_cmp(&b.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.3.cmp(&b.3))
    });

    for (idx, (_, _, _, cand_key)) in candidates
        .into_iter()
        .take(MAX_SUPERSET_PROBE_CANDIDATES)
        .enumerate()
    {
        if cancel.is_cancelled() {
            bail!("job cancelled");
        }
        if deadline.is_some_and(|d| Instant::now() >= d) {
            emit_event("bypass", Some(&cand_key), role, kind, "deadline_expired");
            return Ok(None);
        }
        let temp_prefix = format!(".cand-{dest_prefix}-{idx}");
        let Some(pinned) = pin_entry_under_lock(
            cache_root,
            limits,
            &cand_key,
            Some(group_key_hex),
            role,
            kind,
            dest_dir,
            &temp_prefix,
            false,
            cancel,
        )
        .await?
        else {
            continue;
        };

        let Some((cand_path, meta)) = validate_pinned_integrity(
            cache_root,
            &cand_key,
            role,
            kind,
            dest_dir,
            &temp_prefix,
            pinned,
            ffprobe,
            cancel,
        )
        .await?
        else {
            continue;
        };

        let Some(stored_cov) = &meta.coverage else {
            let _ = fs::remove_file(&cand_path);
            continue;
        };
        let actual = probe_verified_coverage(
            ffprobe,
            &cand_path,
            CoverageKind::SectionPreservedPts,
            &stored_cov.strategy,
            Some((stored_cov.covered_start_sec, stored_cov.covered_end_sec)),
            cancel,
        )
        .await?;
        let Some(verified) = actual
            .as_ref()
            .and_then(|act| stored_cov.intersect_with(act))
            .filter(|cov| cov.covers_window(window))
        else {
            // Out-of-range or unproven against actual video packets is a miss, not corruption.
            let _ = fs::remove_file(&cand_path);
            continue;
        };

        remove_matching_prefix(dest_dir, dest_prefix);
        let final_path = dest_dir.join(format!("{dest_prefix}.{}", meta.ext));
        if fs::rename(&cand_path, &final_path).is_err() {
            let _ = fs::remove_file(&cand_path);
            emit_event("bypass", Some(&cand_key), role, kind, "cache_io_error");
            return Ok(None);
        }
        emit_event("hit", Some(&cand_key), role, kind, "superset_section");
        return Ok(Some(PinnedCacheHit {
            path: final_path,
            key_hex: cand_key,
            coverage: Some(verified),
            reason: "superset_section",
        }));
    }

    Ok(None)
}

#[allow(clippy::too_many_arguments)]
pub async fn lookup_superset_full_and_pin(
    cache_root: &Path,
    limits: &CacheLimits,
    full_key_hex: &str,
    window: (f64, f64),
    role: RenderSourceRole,
    section_kind: &RenderSourceRequestKind,
    dest_dir: &Path,
    dest_prefix: &str,
    ffprobe: &Path,
    deadline: Option<Instant>,
    cancel: &CancellationToken,
) -> Result<Option<PinnedCacheHit>> {
    if cancel.is_cancelled() {
        bail!("job cancelled");
    }
    if !valid_hex_64(full_key_hex) || limits.ttl.is_zero() || limits.max_bytes == 0 {
        return Ok(None);
    }
    if deadline.is_some_and(|d| Instant::now() >= d) {
        emit_event(
            "bypass",
            Some(full_key_hex),
            role,
            section_kind,
            "deadline_expired",
        );
        return Ok(None);
    }
    if !is_real_dir(&cache_root.join("entries")) {
        return Ok(None);
    }

    let temp_prefix = format!(".cand-full-{dest_prefix}");
    let Some(pinned) = pin_entry_under_lock(
        cache_root,
        limits,
        full_key_hex,
        None,
        role,
        section_kind,
        dest_dir,
        &temp_prefix,
        false,
        cancel,
    )
    .await?
    else {
        return Ok(None);
    };

    let Some((cand_path, meta)) = validate_pinned_integrity(
        cache_root,
        full_key_hex,
        role,
        section_kind,
        dest_dir,
        &temp_prefix,
        pinned,
        ffprobe,
        cancel,
    )
    .await?
    else {
        return Ok(None);
    };

    // Works for both new Full entries (intersected with stored coverage) and Legacy Full entries (probed directly).
    let actual = probe_verified_coverage(
        ffprobe,
        &cand_path,
        CoverageKind::FullPlaybackZero,
        "full-playback-zero-v1",
        None,
        cancel,
    )
    .await?;
    let verified = match (&meta.coverage, actual) {
        (Some(stored), Some(act)) if stored.kind == CoverageKind::FullPlaybackZero => {
            stored.intersect_with(&act)
        }
        (None, Some(act)) => Some(act),
        _ => None,
    };
    let Some(verified) = verified.filter(|cov| cov.covers_window(window)) else {
        let _ = fs::remove_file(&cand_path);
        return Ok(None);
    };

    remove_matching_prefix(dest_dir, dest_prefix);
    let final_path = dest_dir.join(format!("{dest_prefix}.{}", meta.ext));
    if fs::rename(&cand_path, &final_path).is_err() {
        let _ = fs::remove_file(&cand_path);
        emit_event(
            "bypass",
            Some(full_key_hex),
            role,
            section_kind,
            "cache_io_error",
        );
        return Ok(None);
    }
    emit_event(
        "hit",
        Some(full_key_hex),
        role,
        section_kind,
        "superset_full",
    );
    Ok(Some(PinnedCacheHit {
        path: final_path,
        key_hex: full_key_hex.to_owned(),
        coverage: Some(verified),
        reason: "superset_full",
    }))
}

struct LockedPinOutcome {
    pinned_path: PathBuf,
    staging_pin: Option<TempPinGuard>,
    meta: EntryMeta,
}

#[allow(clippy::too_many_arguments)]
async fn pin_entry_under_lock(
    cache_root: &Path,
    limits: &CacheLimits,
    key_hex: &str,
    expected_group_key: Option<&str>,
    role: RenderSourceRole,
    kind: &RenderSourceRequestKind,
    dest_dir: &Path,
    dest_prefix: &str,
    emit_miss: bool,
    cancel: &CancellationToken,
) -> Result<Option<LockedPinOutcome>> {
    let lock = match acquire_lock(cache_root, cancel).await? {
        Some(lock) => lock,
        None => {
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            return Ok(None);
        }
    };
    if !is_real_dir(cache_root) || !is_real_dir(&cache_root.join("entries")) {
        drop(lock);
        emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
        return Ok(None);
    }

    let entry_dir = cache_root.join("entries").join(key_hex);
    if !is_real_dir(&entry_dir) {
        drop(lock);
        if emit_miss {
            emit_event("miss", Some(key_hex), role, kind, "not_found");
        }
        return Ok(None);
    }

    let meta_path = entry_dir.join("meta.json");
    let meta = match read_entry_meta(&meta_path) {
        Some(meta) => meta,
        None => {
            let _ = fs::remove_dir_all(&entry_dir);
            drop(lock);
            emit_event("invalid", Some(key_hex), role, kind, "corrupt_entry");
            return Ok(None);
        }
    };

    if let Some(exp_gk) = expected_group_key {
        if meta.group_key.as_deref() != Some(exp_gk) {
            drop(lock);
            return Ok(None);
        }
    }

    let now_ms = now_unix_ms();
    if limits.ttl.is_zero()
        || now_ms.saturating_sub(meta.created_at_unix_ms) > limits.ttl.as_millis() as u64
    {
        let _ = fs::remove_dir_all(&entry_dir);
        drop(lock);
        if emit_miss {
            emit_event("miss", Some(key_hex), role, kind, "expired");
        }
        return Ok(None);
    }

    let media_path = entry_dir.join(format!("media.{}", meta.ext));
    if !regular_file_with_len(&media_path, meta.size_bytes) {
        let _ = fs::remove_dir_all(&entry_dir);
        drop(lock);
        emit_event("invalid", Some(key_hex), role, kind, "corrupt_entry");
        return Ok(None);
    }

    remove_matching_prefix(dest_dir, dest_prefix);
    let pinned_path = dest_dir.join(format!("{dest_prefix}.{}", meta.ext));
    let mut staging_pin: Option<TempPinGuard> = None;

    if fs::hard_link(&media_path, &pinned_path).is_err() {
        // Cross-device TEMP_ROOT: take an O(1) hard-link inside a fresh .staging/pin-*
        // directory under the lock so prune_locked checks the directory's fresh mtime,
        // then stream-copy into dest_dir after releasing the lock.
        if let Ok(guard) = create_staging_pin(cache_root, &media_path, &meta.ext) {
            staging_pin = Some(guard);
        } else if copy_file_chunked(&media_path, &pinned_path, cancel).is_err() {
            let _ = fs::remove_file(&pinned_path);
            drop(lock);
            if cancel.is_cancelled() {
                bail!("job cancelled");
            }
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            return Ok(None);
        }
    }

    touch_monotonic_mtime(&lock.file, &meta_path);
    drop(lock);

    Ok(Some(LockedPinOutcome {
        pinned_path,
        staging_pin,
        meta,
    }))
}

#[allow(clippy::too_many_arguments)]
async fn validate_pinned_integrity(
    cache_root: &Path,
    key_hex: &str,
    role: RenderSourceRole,
    kind: &RenderSourceRequestKind,
    dest_dir: &Path,
    dest_prefix: &str,
    outcome: LockedPinOutcome,
    ffprobe: &Path,
    cancel: &CancellationToken,
) -> Result<Option<(PathBuf, EntryMeta)>> {
    let LockedPinOutcome {
        pinned_path,
        staging_pin,
        meta,
    } = outcome;

    if let Some(pin_guard) = staging_pin {
        let part = dest_dir.join(format!("{dest_prefix}.pin-part"));
        if copy_file_chunked(&pin_guard.file, &part, cancel).is_err()
            || fs::rename(&part, &pinned_path).is_err()
        {
            let _ = fs::remove_file(&part);
            let _ = fs::remove_file(&pinned_path);
            if cancel.is_cancelled() {
                bail!("job cancelled");
            }
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            return Ok(None);
        }
    }

    let hash_ok = match hash_file_cancel(&pinned_path, cancel) {
        Ok((len, sha)) => len == meta.size_bytes && sha == meta.sha256,
        Err(_) if cancel.is_cancelled() => {
            let _ = fs::remove_file(&pinned_path);
            bail!("job cancelled");
        }
        Err(_) => false,
    };
    if !hash_ok {
        let _ = fs::remove_file(&pinned_path);
        invalidate_matching_token(cache_root, key_hex, &meta.token, cancel).await?;
        emit_event(
            "invalid",
            Some(key_hex),
            role,
            kind,
            "integrity_check_failed",
        );
        return Ok(None);
    }

    if let Err(err) = tools::probe_media_cancel(ffprobe, &pinned_path, cancel).await {
        if cancel.is_cancelled() || err.to_string().contains("job cancelled") {
            let _ = fs::remove_file(&pinned_path);
            bail!("job cancelled");
        }
        let _ = fs::remove_file(&pinned_path);
        invalidate_matching_token(cache_root, key_hex, &meta.token, cancel).await?;
        emit_event(
            "invalid",
            Some(key_hex),
            role,
            kind,
            "integrity_check_failed",
        );
        return Ok(None);
    }

    Ok(Some((pinned_path, meta)))
}

pub async fn probe_verified_coverage(
    ffprobe: &Path,
    media_path: &Path,
    kind: CoverageKind,
    strategy: &str,
    requested_window: Option<(f64, f64)>,
    cancel: &CancellationToken,
) -> Result<Option<VerifiedCoverage>> {
    let Some(probed) = tools::probe_media_timing_cancel(ffprobe, media_path, cancel).await? else {
        return Ok(None);
    };
    Ok(derive_verified_coverage(
        &probed,
        kind,
        strategy,
        requested_window,
    ))
}

fn derive_verified_coverage(
    probed: &tools::ProbedMediaTiming,
    kind: CoverageKind,
    strategy: &str,
    requested_window: Option<(f64, f64)>,
) -> Option<VerifiedCoverage> {
    let v_scale = f64::from(probed.video_time_base.0) / f64::from(probed.video_time_base.1);
    let frame_step_sec =
        (probed.nominal_video_step_pts as f64 * v_scale).max(1.0 / probed.fps.clamp(1.0, 240.0));

    let (source_zero_us, covered_start_sec, covered_end_sec, audio_cov) = match kind {
        CoverageKind::FullPlaybackZero => {
            let source_zero_us = probed.format_start_us;
            let zero_pts = rescale_us_to_pts(source_zero_us, probed.video_time_base);
            let first_v_sec = (probed.first_video_pts - zero_pts) as f64 * v_scale;
            let end_v_sec = (probed.end_video_pts - zero_pts) as f64 * v_scale;
            if !first_v_sec.is_finite()
                || !end_v_sec.is_finite()
                || first_v_sec < -0.05
                || first_v_sec > 0.25
                || end_v_sec <= 0.05
            {
                return None;
            }
            let fmt_start_sec = (source_zero_us as f64) / 1_000_000.0;
            let (cov_end, aud_cov) = if let Some((a_first, a_end)) = probed.audio_bounds_sec {
                let a_rel_start = a_first - fmt_start_sec;
                let a_rel_end = a_end - fmt_start_sec;
                if !a_rel_start.is_finite()
                    || !a_rel_end.is_finite()
                    || a_rel_start > 0.25
                    || a_rel_end <= 0.05
                {
                    return None;
                }
                let end = if a_rel_end + 0.05 < end_v_sec {
                    end_v_sec.min(a_rel_end)
                } else {
                    end_v_sec
                };
                (end, Some((a_rel_start.max(0.0), a_rel_end)))
            } else {
                (end_v_sec, None)
            };
            (source_zero_us, 0.0, cov_end, aud_cov)
        }
        CoverageKind::SectionPreservedPts => {
            let first_v_sec = probed.first_video_pts as f64 * v_scale;
            let end_v_sec = probed.end_video_pts as f64 * v_scale;
            if !first_v_sec.is_finite()
                || !end_v_sec.is_finite()
                || first_v_sec < -0.05
                || end_v_sec <= first_v_sec
            {
                return None;
            }
            let (v_cov_start, v_cov_end) = if let Some((req_start, req_end)) = requested_window {
                if !req_start.is_finite()
                    || !req_end.is_finite()
                    || req_start < 0.0
                    || req_end <= req_start
                    || end_v_sec <= req_start + 0.02
                {
                    return None;
                }
                if strategy.contains("forced") && first_v_sec < req_start - frame_step_sec - 0.05 {
                    // Forced-cut timestamps started near 0 instead of req_start (rebased output).
                    return None;
                }
                if req_start > 0.15
                    && first_v_sec.abs() < 0.01
                    && (end_v_sec - (req_end - req_start)).abs() < 0.12
                {
                    // Stream-copy rebased [req_start, req_end) to [0, span).
                    return None;
                }
                let lead_tol = frame_step_sec + 0.005;
                let v_start = if first_v_sec <= req_start + lead_tol {
                    req_start
                } else {
                    first_v_sec
                };
                (v_start, end_v_sec.min(req_end))
            } else {
                (first_v_sec.max(0.0), end_v_sec)
            };
            let (cov_start, cov_end, aud_cov) =
                if let Some((a_first, a_end)) = probed.audio_bounds_sec {
                    if !a_first.is_finite() || !a_end.is_finite() || a_end <= a_first {
                        return None;
                    }
                    let a_start = if let Some((req_start, _)) = requested_window {
                        if a_first <= req_start + 0.035 {
                            req_start
                        } else {
                            a_first.max(0.0)
                        }
                    } else {
                        a_first.max(0.0)
                    };
                    let a_end_clamped = if a_end + 0.035 >= v_cov_end {
                        v_cov_end
                    } else {
                        a_end
                    };
                    (
                        v_cov_start.max(a_start),
                        v_cov_end.min(a_end_clamped),
                        Some((a_first.max(0.0), a_end)),
                    )
                } else {
                    (v_cov_start, v_cov_end, None)
                };
            (0, cov_start, cov_end, aud_cov)
        }
    };

    if covered_end_sec <= covered_start_sec + 0.02 {
        return None;
    }
    let cov = VerifiedCoverage {
        version: COVERAGE_META_VERSION,
        kind,
        strategy: strategy.to_owned(),
        covered_start_sec,
        covered_end_sec,
        video_time_base_num: probed.video_time_base.0,
        video_time_base_den: probed.video_time_base.1,
        first_video_pts: probed.first_video_pts,
        end_video_pts: probed.end_video_pts,
        source_zero_us,
        format_start_us: probed.format_start_us,
        has_audio: probed.has_audio,
        audio_covered_start_sec: audio_cov.map(|(s, _)| s),
        audio_covered_end_sec: audio_cov.map(|(_, e)| e),
    };
    cov.is_structurally_valid().then_some(cov)
}

fn rescale_us_to_pts(us: i64, tb: (u32, u32)) -> i64 {
    if us == 0 || tb.0 == 0 || tb.1 == 0 {
        return 0;
    }
    let num = i128::from(us) * i128::from(tb.1);
    let den = 1_000_000_i128 * i128::from(tb.0);
    let rounded = if num >= 0 {
        (num + den / 2) / den
    } else {
        (num - den / 2) / den
    };
    i64::try_from(rounded).unwrap_or(0)
}

#[allow(clippy::too_many_arguments)]
pub async fn store(
    cache_root: &Path,
    limits: &CacheLimits,
    key_hex: &str,
    role: RenderSourceRole,
    kind: &RenderSourceRequestKind,
    downloaded_path: &Path,
    ffprobe: &Path,
    cancel: &CancellationToken,
) -> Result<()> {
    store_with_metadata(
        cache_root,
        limits,
        key_hex,
        None,
        None,
        role,
        kind,
        downloaded_path,
        ffprobe,
        cancel,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn store_with_metadata(
    cache_root: &Path,
    limits: &CacheLimits,
    key_hex: &str,
    group_key_hex: Option<&str>,
    coverage: Option<&VerifiedCoverage>,
    role: RenderSourceRole,
    kind: &RenderSourceRequestKind,
    downloaded_path: &Path,
    ffprobe: &Path,
    cancel: &CancellationToken,
) -> Result<()> {
    if cancel.is_cancelled() {
        bail!("job cancelled");
    }
    if !valid_hex_64(key_hex) || limits.ttl.is_zero() || limits.max_bytes == 0 {
        emit_event("bypass", Some(key_hex), role, kind, "disabled");
        return Ok(());
    }
    if group_key_hex.is_some_and(|gk| !valid_hex_64(gk))
        || coverage.is_some_and(|cov| !cov.is_structurally_valid())
    {
        emit_event("bypass", Some(key_hex), role, kind, "invalid_source");
        return Ok(());
    }

    let Ok(src_meta) = fs::symlink_metadata(downloaded_path) else {
        emit_event("bypass", Some(key_hex), role, kind, "invalid_source");
        return Ok(());
    };
    if !src_meta.is_file() || src_meta.file_type().is_symlink() || src_meta.len() == 0 {
        emit_event("bypass", Some(key_hex), role, kind, "invalid_source");
        return Ok(());
    }
    let size_bytes = src_meta.len();
    let Some(ext) = allowed_ext_of(downloaded_path) else {
        emit_event("bypass", Some(key_hex), role, kind, "unsupported_ext");
        return Ok(());
    };
    if size_bytes > limits.max_bytes {
        emit_event("bypass", Some(key_hex), role, kind, "oversize");
        return Ok(());
    }

    if let Err(err) = tools::probe_media_cancel(ffprobe, downloaded_path, cancel).await {
        if cancel.is_cancelled() || err.to_string().contains("job cancelled") {
            bail!("job cancelled");
        }
        emit_event("bypass", Some(key_hex), role, kind, "probe_failed");
        return Ok(());
    }

    if ensure_cache_dirs(cache_root).is_err() {
        emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
        return Ok(());
    }

    let lock = match acquire_lock(cache_root, cancel).await? {
        Some(lock) => lock,
        None => {
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            return Ok(());
        }
    };

    let entry_dir = cache_root.join("entries").join(key_hex);
    if valid_live_entry(&entry_dir, limits.ttl) {
        touch_monotonic_mtime(&lock.file, &entry_dir.join("meta.json"));
        drop(lock);
        emit_event("store", Some(key_hex), role, kind, "already_present");
        return Ok(());
    }

    let Ok(summary) = prune_locked(cache_root, limits, size_bytes, None) else {
        drop(lock);
        emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
        return Ok(());
    };
    if summary
        .published_bytes
        .saturating_add(summary.active_staging_bytes)
        .saturating_add(size_bytes)
        > limits.max_bytes
    {
        drop(lock);
        emit_event("bypass", Some(key_hex), role, kind, "budget_exceeded");
        return Ok(());
    }
    if limits.min_free_bytes > 0
        && fs2::available_space(cache_root)
            .ok()
            .is_some_and(|avail| avail.saturating_sub(size_bytes) < limits.min_free_bytes)
    {
        drop(lock);
        emit_event("bypass", Some(key_hex), role, kind, "low_disk_space");
        return Ok(());
    }

    let token = fresh_token();
    let stage_dir = cache_root.join(".staging").join(format!("stage-{token}"));
    if create_dir_0700_exclusive(&stage_dir).is_err() {
        drop(lock);
        emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
        return Ok(());
    }
    let mut stage_guard = StageDirGuard {
        path: stage_dir.clone(),
        armed: true,
    };
    let reserve_path = stage_dir.join("reserve.json");
    if write_json_0600(
        &reserve_path,
        &StagingReservation {
            reserved_bytes: size_bytes,
        },
    )
    .is_err()
    {
        drop(lock);
        emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
        return Ok(());
    }
    drop(lock);

    let staged_media = stage_dir.join(format!("media.{ext}"));
    let sha256 = match copy_and_hash_0600(downloaded_path, &staged_media, size_bytes, cancel) {
        Ok(sha) => sha,
        Err(_) if cancel.is_cancelled() => bail!("job cancelled"),
        Err(_) => {
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            return Ok(());
        }
    };

    let meta = EntryMeta {
        version: 1,
        ext: ext.to_owned(),
        size_bytes,
        sha256,
        created_at_unix_ms: now_unix_ms(),
        token,
        group_key: group_key_hex.map(str::to_owned),
        coverage: coverage.cloned(),
    };
    let staged_meta = stage_dir.join("meta.json");
    if write_json_0600(&staged_meta, &meta).is_err() {
        emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
        return Ok(());
    }
    let _ = fs::remove_file(&reserve_path);

    let lock = match acquire_lock(cache_root, cancel).await? {
        Some(lock) => lock,
        None => {
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            return Ok(());
        }
    };

    let Ok(summary) = prune_locked(cache_root, limits, size_bytes, Some(&stage_dir)) else {
        drop(lock);
        emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
        return Ok(());
    };
    if summary
        .published_bytes
        .saturating_add(summary.active_staging_bytes)
        .saturating_add(size_bytes)
        > limits.max_bytes
    {
        drop(lock);
        emit_event("bypass", Some(key_hex), role, kind, "budget_exceeded");
        return Ok(());
    }
    if limits.min_free_bytes > 0
        && fs2::available_space(cache_root)
            .ok()
            .is_some_and(|avail| avail.saturating_sub(size_bytes) < limits.min_free_bytes)
    {
        drop(lock);
        emit_event("bypass", Some(key_hex), role, kind, "low_disk_space");
        return Ok(());
    }

    if entry_dir.exists() {
        if valid_live_entry(&entry_dir, limits.ttl) {
            touch_monotonic_mtime(&lock.file, &entry_dir.join("meta.json"));
            drop(lock);
            emit_event("store", Some(key_hex), role, kind, "race_lost");
            return Ok(());
        }
        let _ = fs::remove_dir_all(&entry_dir);
    }

    match fs::rename(&stage_dir, &entry_dir) {
        Ok(()) => {
            stage_guard.armed = false;
            touch_monotonic_mtime(&lock.file, &entry_dir.join("meta.json"));
            drop(lock);
            emit_event("store", Some(key_hex), role, kind, "ok");
            Ok(())
        }
        Err(_) if valid_live_entry(&entry_dir, limits.ttl) => {
            drop(lock);
            emit_event("store", Some(key_hex), role, kind, "race_lost");
            Ok(())
        }
        Err(_) => {
            drop(lock);
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            Ok(())
        }
    }
}

async fn invalidate_matching_token(
    cache_root: &Path,
    key_hex: &str,
    expected_token: &str,
    cancel: &CancellationToken,
) -> Result<()> {
    let Some(lock) = acquire_lock(cache_root, cancel).await? else {
        return Ok(());
    };
    let entry_dir = cache_root.join("entries").join(key_hex);
    if is_real_dir(&entry_dir) {
        let should_remove = match read_entry_meta(&entry_dir.join("meta.json")) {
            Some(current) => current.token == expected_token,
            None => true,
        };
        if should_remove {
            let _ = fs::remove_dir_all(&entry_dir);
        }
    }
    drop(lock);
    Ok(())
}

struct CacheLock {
    file: File,
}

impl Drop for CacheLock {
    fn drop(&mut self) {
        let _ = FileExt::unlock(&self.file);
    }
}

struct StageDirGuard {
    path: PathBuf,
    armed: bool,
}

impl Drop for StageDirGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

struct TempPinGuard {
    dir: PathBuf,
    file: PathBuf,
}

impl Drop for TempPinGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn create_staging_pin(cache_root: &Path, media_path: &Path, ext: &str) -> io::Result<TempPinGuard> {
    let staging_dir = cache_root.join(".staging");
    ensure_dir_0700(&staging_dir)?;
    let pin_dir = staging_dir.join(format!("pin-{}", fresh_token()));
    create_dir_0700_exclusive(&pin_dir)?;
    let pin_file = pin_dir.join(format!("media.{ext}"));
    if let Err(err) = fs::hard_link(media_path, &pin_file) {
        let _ = fs::remove_dir_all(&pin_dir);
        return Err(err);
    }
    Ok(TempPinGuard {
        dir: pin_dir,
        file: pin_file,
    })
}

fn open_lock_file(cache_root: &Path) -> io::Result<File> {
    ensure_cache_dirs(cache_root)?;
    let lock_path = cache_root.join(".lock");
    if lock_path
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_symlink())
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "symlink lock file",
        ));
    }
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(&lock_path)?;
    set_file_0600(&lock_path)?;
    Ok(file)
}

fn try_lock_blocking(cache_root: &Path) -> io::Result<Option<CacheLock>> {
    let file = open_lock_file(cache_root)?;
    let deadline = Instant::now() + Duration::from_millis(250);
    loop {
        match file.try_lock_exclusive() {
            Ok(()) => return Ok(Some(CacheLock { file })),
            Err(_) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => return Ok(None),
        }
    }
}

async fn acquire_lock(cache_root: &Path, cancel: &CancellationToken) -> Result<Option<CacheLock>> {
    let Ok(file) = open_lock_file(cache_root) else {
        return Ok(None);
    };
    let deadline = Instant::now() + LOCK_TIMEOUT;
    let mut delay = Duration::from_millis(5);
    loop {
        if cancel.is_cancelled() {
            bail!("job cancelled");
        }
        match file.try_lock_exclusive() {
            Ok(()) => return Ok(Some(CacheLock { file })),
            Err(_) if Instant::now() < deadline => {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => bail!("job cancelled"),
                    _ = tokio::time::sleep(delay) => {}
                }
                delay = (delay * 2).min(Duration::from_millis(25));
            }
            Err(_) => return Ok(None),
        }
    }
}

struct PruneSummary {
    published_bytes: u64,
    active_staging_bytes: u64,
}

fn prune_locked(
    cache_root: &Path,
    limits: &CacheLimits,
    needed_bytes: u64,
    exclude_stage: Option<&Path>,
) -> io::Result<PruneSummary> {
    let now = SystemTime::now();
    let now_ms = now_unix_ms();
    let mut active_staging_bytes = 0_u64;
    let staging_root = cache_root.join(".staging");
    if is_real_dir(&staging_root) {
        for entry in fs::read_dir(&staging_root)?.flatten() {
            let path = entry.path();
            if exclude_stage.is_some_and(|ex| ex == path) {
                continue;
            }
            let stale = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|mtime| now.duration_since(mtime).ok())
                .is_some_and(|age| age > limits.stale_staging_ttl);
            if stale {
                remove_any(&path);
                continue;
            }
            active_staging_bytes = active_staging_bytes.saturating_add(staging_entry_bytes(&path));
        }
    }

    let entries_root = cache_root.join("entries");
    let mut live = Vec::new();
    let mut published_bytes = 0_u64;
    if is_real_dir(&entries_root) {
        for entry in fs::read_dir(&entries_root)?.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                remove_any(&path);
                continue;
            };
            if !is_real_dir(&path) || !valid_hex_64(name_str) {
                remove_any(&path);
                continue;
            }
            let meta_path = path.join("meta.json");
            let Some(meta) = read_entry_meta(&meta_path) else {
                let _ = fs::remove_dir_all(&path);
                continue;
            };
            if limits.ttl.is_zero()
                || now_ms.saturating_sub(meta.created_at_unix_ms) > limits.ttl.as_millis() as u64
            {
                let _ = fs::remove_dir_all(&path);
                continue;
            }
            let media_path = path.join(format!("media.{}", meta.ext));
            if !regular_file_with_len(&media_path, meta.size_bytes) {
                let _ = fs::remove_dir_all(&path);
                continue;
            }
            let access_mtime = fs::metadata(&meta_path)
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            published_bytes = published_bytes.saturating_add(meta.size_bytes);
            live.push((
                access_mtime,
                meta.created_at_unix_ms,
                name_str.to_owned(),
                meta.size_bytes,
                path,
            ));
        }
    }

    live.sort_unstable_by(|a, b| (a.0, a.1, &a.2).cmp(&(b.0, b.1, &b.2)));
    for (_, _, _, size, path) in live {
        let over_budget = published_bytes
            .saturating_add(active_staging_bytes)
            .saturating_add(needed_bytes)
            > limits.max_bytes;
        let low_space = needed_bytes > 0
            && limits.min_free_bytes > 0
            && fs2::available_space(cache_root)
                .ok()
                .is_some_and(|avail| avail.saturating_sub(needed_bytes) < limits.min_free_bytes);
        if !over_budget && !low_space {
            break;
        }
        if fs::remove_dir_all(path).is_ok() {
            published_bytes = published_bytes.saturating_sub(size);
        }
    }

    Ok(PruneSummary {
        published_bytes,
        active_staging_bytes,
    })
}

fn staging_entry_bytes(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.is_file() && !meta.file_type().is_symlink() {
        return meta.len();
    }
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return 0;
    }
    let is_pin_dir = path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with("pin-"));
    let reserved = fs::read(path.join("reserve.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<StagingReservation>(&bytes).ok())
        .map(|r| r.reserved_bytes)
        .unwrap_or(0);
    let mut actual = 0_u64;
    for child in fs::read_dir(path).into_iter().flatten().flatten() {
        if let Ok(m) = child.metadata() {
            if m.is_file() {
                #[cfg(unix)]
                if is_pin_dir {
                    use std::os::unix::fs::MetadataExt;
                    // While linked in entries/, published_bytes already accounts for this inode.
                    if m.nlink() > 1 {
                        continue;
                    }
                }
                actual = actual.saturating_add(m.len());
            }
        }
    }
    actual.max(reserved)
}

fn valid_live_entry(entry_dir: &Path, ttl: Duration) -> bool {
    if !is_real_dir(entry_dir) || ttl.is_zero() {
        return false;
    }
    let Some(meta) = read_entry_meta(&entry_dir.join("meta.json")) else {
        return false;
    };
    if now_unix_ms().saturating_sub(meta.created_at_unix_ms) > ttl.as_millis() as u64 {
        return false;
    }
    regular_file_with_len(
        &entry_dir.join(format!("media.{}", meta.ext)),
        meta.size_bytes,
    )
}

fn read_entry_meta(path: &Path) -> Option<EntryMeta> {
    if !is_regular_file(path) {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let meta: EntryMeta = serde_json::from_slice(&bytes).ok()?;
    if meta.version != 1
        || !ALLOWED_EXTS.contains(&meta.ext.as_str())
        || meta.size_bytes == 0
        || !valid_hex_64(&meta.sha256)
        || meta.token.is_empty()
        || meta
            .group_key
            .as_deref()
            .is_some_and(|gk| !valid_hex_64(gk))
        || meta
            .coverage
            .as_ref()
            .is_some_and(|cov| !cov.is_structurally_valid())
    {
        return None;
    }
    Some(meta)
}

fn touch_monotonic_mtime(lock_file: &File, meta_path: &Path) {
    let now = SystemTime::now();
    let prev = lock_file
        .metadata()
        .and_then(|m| m.modified())
        .unwrap_or(UNIX_EPOCH);
    let next = if now > prev {
        now
    } else {
        prev + Duration::from_millis(1)
    };
    let _ = lock_file.set_modified(next);
    if let Ok(meta_file) = OpenOptions::new().write(true).open(meta_path) {
        let _ = meta_file.set_modified(next);
    }
}

fn copy_file_chunked(src: &Path, dst: &Path, cancel: &CancellationToken) -> io::Result<()> {
    let mut reader = File::open(src)?;
    let mut opts = OpenOptions::new();
    opts.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut writer = opts.open(dst)?;
    let mut buf = [0_u8; COPY_CHUNK_BYTES];
    loop {
        if cancel.is_cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "job cancelled"));
        }
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        writer.write_all(&buf[..n])?;
    }
    set_file_0600(dst)?;
    Ok(())
}

fn copy_and_hash_0600(
    src: &Path,
    dst: &Path,
    expected_len: u64,
    cancel: &CancellationToken,
) -> io::Result<String> {
    let mut reader = File::open(src)?;
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut writer = opts.open(dst)?;
    let mut hasher = Sha256::new();
    let mut total = 0_u64;
    let mut buf = [0_u8; COPY_CHUNK_BYTES];
    loop {
        if cancel.is_cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "job cancelled"));
        }
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        writer.write_all(&buf[..n])?;
        hasher.update(&buf[..n]);
        total = total.saturating_add(n as u64);
    }
    if total != expected_len {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "source size changed during stage",
        ));
    }
    writer.sync_all()?;
    set_file_0600(dst)?;
    Ok(hex_lower(&hasher.finalize()))
}

fn hash_file_cancel(path: &Path, cancel: &CancellationToken) -> io::Result<(u64, String)> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut total = 0_u64;
    let mut buf = [0_u8; COPY_CHUNK_BYTES];
    loop {
        if cancel.is_cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "job cancelled"));
        }
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total = total.saturating_add(n as u64);
    }
    Ok((total, hex_lower(&hasher.finalize())))
}

fn write_json_0600<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    let bytes = serde_json::to_vec(value)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let mut opts = OpenOptions::new();
    opts.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    set_file_0600(path)?;
    Ok(())
}

fn ensure_cache_dirs(cache_root: &Path) -> io::Result<()> {
    if let Some(parent) = cache_root.parent() {
        if parent
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == ".render-source-cache")
        {
            ensure_dir_0700(parent)?;
        }
    }
    ensure_dir_0700(cache_root)?;
    ensure_dir_0700(&cache_root.join("entries"))?;
    ensure_dir_0700(&cache_root.join(".staging"))?;
    Ok(())
}

fn ensure_dir_0700(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "cache path is not a directory",
            ));
        }
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            fs::create_dir_all(path)?;
        }
        Err(err) => return Err(err),
    }
    set_dir_0700(path)
}

fn create_dir_0700_exclusive(path: &Path) -> io::Result<()> {
    fs::create_dir(path)?;
    set_dir_0700(path)
}

fn set_dir_0700(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn set_file_0600(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
}

fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && !m.file_type().is_symlink())
}

fn regular_file_with_len(path: &Path, expected_len: u64) -> bool {
    fs::symlink_metadata(path)
        .is_ok_and(|m| m.is_file() && !m.file_type().is_symlink() && m.len() == expected_len)
}

fn remove_any(path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.is_dir() && !meta.file_type().is_symlink() {
            let _ = fs::remove_dir_all(path);
        } else {
            let _ = fs::remove_file(path);
        }
    }
}

fn matches_media_prefix(name: &str, prefix: &str) -> bool {
    name == prefix
        || name
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('.'))
}

fn remove_matching_prefix(dir: &Path, prefix: &str) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|name| matches_media_prefix(name, prefix))
            && path.is_file()
        {
            let _ = fs::remove_file(path);
        }
    }
}

fn allowed_ext_of(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?;
    ALLOWED_EXTS
        .iter()
        .copied()
        .find(|allowed| ext.eq_ignore_ascii_case(allowed))
}

fn valid_scope(scope: &&RenderSourceCacheScope) -> bool {
    match scope {
        RenderSourceCacheScope::DesktopLocal => true,
        RenderSourceCacheScope::ServerOwner(owner) => {
            owner.starts_with("workspace:") && owner.len() > "workspace:".len()
        }
    }
}

fn has_external_auth_env(policy: &RenderSourceCachePolicy) -> bool {
    if let Some(overridden) = policy.external_auth_env_override {
        return overridden;
    }
    for key in [
        "NETRC",
        "YTDLP_COOKIES_FROM_BROWSER",
        "YT_DLP_COOKIES_FROM_BROWSER",
    ] {
        if env::var_os(key).is_some_and(|v| !v.is_empty()) {
            return true;
        }
    }
    false
}

fn snapshot_cookies(
    source: &CookieSource,
) -> std::result::Result<(AuthFingerprint, Option<PathBuf>), &'static str> {
    let Some(path) = source.resolve() else {
        return Ok((AuthFingerprint::Anonymous, None));
    };
    let Ok(meta) = fs::metadata(&path) else {
        return Err("cookies_unreadable");
    };
    if !meta.is_file() || meta.len() > MAX_COOKIES_BYTES {
        return Err("cookies_unreadable");
    }
    let Ok(bytes) = fs::read(&path) else {
        return Err("cookies_unreadable");
    };
    let digest = Sha256::digest(&bytes);
    Ok((
        AuthFingerprint::CookiesSha256(hex_lower(&digest)),
        Some(path),
    ))
}

fn inspect_ytdlp_configs(
    ytdlp_bin: &Path,
    policy: &RenderSourceCachePolicy,
) -> std::result::Result<Vec<(usize, String)>, &'static str> {
    let candidates = match &policy.ytdlp_config_paths_override {
        Some(paths) => paths.clone(),
        None => {
            if env::var_os("YTDLP_NO_CONFIG").is_some_and(|v| !v.is_empty()) {
                return Ok(Vec::new());
            }
            default_ytdlp_config_candidates(ytdlp_bin)
        }
    };
    let mut revisions = Vec::new();
    for (idx, path) in candidates.into_iter().enumerate() {
        match fs::symlink_metadata(&path) {
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            // NotADirectory happens if an ancestor path component is a regular file.
            Err(err) if err.raw_os_error() == Some(20) => continue,
            Err(_) => return Err("ytdlp_config_unreadable"),
            Ok(_) => {}
        }
        let Ok(meta) = fs::metadata(&path) else {
            return Err("ytdlp_config_unreadable");
        };
        if !meta.is_file() || meta.len() > MAX_COOKIES_BYTES {
            return Err("ytdlp_config_unreadable");
        }
        let Ok(bytes) = fs::read(&path) else {
            return Err("ytdlp_config_unreadable");
        };
        let Ok(text) = std::str::from_utf8(&bytes) else {
            return Err("ytdlp_config_unreadable");
        };
        if config_contains_external_auth(text) {
            return Err("external_auth_config");
        }
        revisions.push((idx, hex_lower(&Sha256::digest(&bytes))));
    }
    Ok(revisions)
}

fn default_ytdlp_config_candidates(ytdlp_bin: &Path) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(parent) = ytdlp_bin.parent().filter(|p| !p.as_os_str().is_empty()) {
        paths.push(parent.join("yt-dlp.conf"));
    }
    paths.push(PathBuf::from("/etc/yt-dlp.conf"));
    paths.push(PathBuf::from("/etc/yt-dlp/config"));
    paths.push(PathBuf::from("/etc/yt-dlp/config.txt"));

    let home: Option<PathBuf> = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let xdg: Option<PathBuf> = env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".config")));
    if let Some(xdg) = xdg {
        paths.push(xdg.join("yt-dlp/config"));
        paths.push(xdg.join("yt-dlp/config.txt"));
        paths.push(xdg.join("yt-dlp.conf"));
    }
    if let Some(appdata) = env::var_os("APPDATA").filter(|v| !v.is_empty()) {
        let appdata = PathBuf::from(appdata);
        paths.push(appdata.join("yt-dlp/config"));
        paths.push(appdata.join("yt-dlp/config.txt"));
        paths.push(appdata.join("yt-dlp.conf"));
    }
    if let Some(home) = home {
        paths.push(home.join("yt-dlp.conf"));
        paths.push(home.join("yt-dlp.conf.txt"));
        paths.push(home.join(".yt-dlp/config"));
        paths.push(home.join(".yt-dlp/config.txt"));
    }
    paths
}

pub(crate) fn config_contains_external_auth(text: &str) -> bool {
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let tokens: Vec<&str> = line.split_whitespace().collect();
        let mut i = 0;
        while i < tokens.len() {
            let tok = tokens[i].trim_matches(['"', '\'']);
            let (flag, inline_val) = match tok.split_once('=') {
                Some((f, v)) => (f, Some(v)),
                None => (tok, None),
            };
            let short_auth = flag.starts_with('-')
                && !flag.starts_with("--")
                && (flag == "-n"
                    || flag.starts_with("-u")
                    || flag.starts_with("-p")
                    || flag.starts_with("-2"));
            if short_auth
                || matches!(
                    flag,
                    "--cookies"
                        | "--no-cookies"
                        | "--cookies-from-browser"
                        | "--no-cookies-from-browser"
                        | "--username"
                        | "--password"
                        | "--twofactor"
                        | "--netrc"
                        | "--netrc-location"
                        | "--netrc-cmd"
                        | "--video-password"
                        | "--ap-mso"
                        | "--ap-username"
                        | "--ap-password"
                        | "--client-certificate"
                        | "--client-certificate-key"
                        | "--client-certificate-password"
                        | "--add-header"
                        | "--add-headers"
                        | "--header"
                        | "--config-location"
                        | "--config-locations"
                )
            {
                return true;
            }
            if flag == "--proxy" {
                let proxy_val = inline_val.or_else(|| tokens.get(i + 1).copied());
                if proxy_val.is_some_and(|v| v.contains('@')) {
                    return true;
                }
            }
            i += 1;
        }
    }
    false
}

fn compute_toolchain_fingerprint(
    tools: &ToolPaths,
    config_revisions: &[(usize, String)],
) -> String {
    let mut hasher = Sha256::new();
    push_field(&mut hasher, b"ytdlp", &executable_identity(&tools.ytdlp));
    push_field(&mut hasher, b"ffmpeg", &executable_identity(&tools.ffmpeg));
    for (slot, sha) in config_revisions {
        let tag = format!("ytdlp_conf:{slot}");
        push_field(&mut hasher, tag.as_bytes(), sha.as_bytes());
    }
    hex_lower(&hasher.finalize())
}

fn executable_identity(path: &Path) -> Vec<u8> {
    let resolved = resolve_for_identity(path);
    let mut hasher = Sha256::new();
    let path_bytes = resolved.as_os_str().as_encoded_bytes();
    match fs::metadata(&resolved) {
        Ok(meta) if meta.is_file() => {
            push_field(&mut hasher, b"present", path_bytes);
            push_field(&mut hasher, b"len", &meta.len().to_le_bytes());
            let (secs, nanos) = mtime_parts(&meta);
            push_field(&mut hasher, b"mtime_sec", &secs.to_le_bytes());
            push_field(&mut hasher, b"mtime_nanos", &nanos.to_le_bytes());
            if meta.len() <= SMALL_TOOL_HASH_LIMIT {
                if let Ok(bytes) = fs::read(&resolved) {
                    push_field(&mut hasher, b"bytes_sha256", &Sha256::digest(&bytes));
                }
            }
        }
        _ => {
            push_field(&mut hasher, b"unresolved", path_bytes);
        }
    }
    hasher.finalize().to_vec()
}

fn resolve_for_identity(path: &Path) -> PathBuf {
    if let Ok(canon) = path.canonicalize() {
        return canon;
    }
    if path.components().count() == 1 {
        let search: Option<OsString> = env::var_os("PATH");
        if let Some(paths) = search {
            for dir in env::split_paths(&paths) {
                let candidate = dir.join(path);
                if let Ok(canon) = candidate.canonicalize() {
                    return canon;
                }
            }
        }
    }
    path.to_path_buf()
}

fn mtime_parts(meta: &fs::Metadata) -> (u64, u32) {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
        .unwrap_or((0, 0))
}

fn min_free_gb_bytes() -> u64 {
    let gb = env::var("MIN_FREE_GB")
        .ok()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|g| g.is_finite() && *g >= 0.0)
        .unwrap_or(5.0);
    (gb * 1024_f64.powi(3)) as u64
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

fn fresh_token() -> String {
    let seq = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(pid.to_le_bytes());
    hasher.update(seq.to_le_bytes());
    hasher.update(nanos.to_le_bytes());
    hasher.update(format!("{:?}", std::thread::current().id()).as_bytes());
    hex_lower(&hasher.finalize())[..32].to_owned()
}

fn push_field(hasher: &mut Sha256, tag: &[u8], value: &[u8]) {
    hasher.update((tag.len() as u64).to_le_bytes());
    hasher.update(tag);
    hasher.update((value.len() as u64).to_le_bytes());
    hasher.update(value);
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn valid_hex_64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn make_stub_script(path: &Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        fs::write(path, body).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    fn stub_tools(dir: &Path) -> ToolPaths {
        let ytdlp = dir.join("yt-dlp");
        let ffmpeg = dir.join("ffmpeg");
        let ffprobe = dir.join("ffprobe");
        make_stub_script(&ytdlp, "#!/bin/sh\n# ytdlp v1\nexit 0\n");
        make_stub_script(&ffmpeg, "#!/bin/sh\n# ffmpeg v1\nexit 0\n");
        make_stub_script(
            &ffprobe,
            r#"#!/bin/sh
file=""
for arg in "$@"; do file="$arg"; done
if grep -q "CORRUPT" "$file" 2>/dev/null; then
  exit 1
fi
printf '%s\n' '{"streams":[{"codec_type":"video","width":1280,"height":720,"r_frame_rate":"30/1","duration":"10.0"},{"codec_type":"audio","duration":"10.0"}]}'
"#,
        );
        ToolPaths {
            ffmpeg,
            ffprobe,
            ytdlp,
        }
    }

    fn base_policy(dir: &Path) -> RenderSourceCachePolicy {
        RenderSourceCachePolicy {
            scope: Some(RenderSourceCacheScope::DesktopLocal),
            root_override: Some(dir.join(CACHE_REL_DIR)),
            ttl_override: Some(DEFAULT_TTL),
            max_bytes_override: Some(DEFAULT_MAX_BYTES),
            stale_staging_ttl_override: Some(Duration::from_secs(60)),
            min_free_bytes_override: Some(0),
            cookie_source: CookieSource::Fixed(None),
            ytdlp_config_paths_override: Some(vec![]),
            external_auth_env_override: Some(false),
        }
    }

    fn eligible_key(req: &CacheKeyRequest<'_>) -> String {
        match plan_request(req) {
            CachePlan::Eligible { key_hex, .. } => key_hex,
            other => panic!("expected Eligible, got {other:?}"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn key_tracks_every_download_dimension_and_ignores_rounding_within_millisecond() {
        let dir = tempfile::tempdir().unwrap();
        let tools = stub_tools(dir.path());
        let policy = base_policy(dir.path());
        let scope = RenderSourceCacheScope::ServerOwner("workspace:user-1".into());
        let base_kind = RenderSourceRequestKind::section((10.0, 20.0)).unwrap();

        let mk = |url: &'static str,
                  role: RenderSourceRole,
                  kind: RenderSourceRequestKind,
                  selector: &'static str,
                  force: bool,
                  cut_args: &'static str,
                  live_filter: &'static str| {
            eligible_key(&CacheKeyRequest {
                scope: Some(&scope),
                is_live_dvr: false,
                url,
                role,
                kind,
                format_selector: selector,
                force_keyframes: force,
                cut_encode_args: cut_args,
                live_match_filter: live_filter,
                tools: &tools,
                policy: &policy,
            })
        };

        let k_base = mk(
            "https://example.test/watch?v=abc",
            RenderSourceRole::Primary,
            base_kind.clone(),
            "fmt-a",
            true,
            "cut-a",
            "",
        );
        // Sub-millisecond values that emit the identical `*10.000-20.000` argument share a key.
        let k_same_ms = mk(
            "https://example.test/watch?v=abc",
            RenderSourceRole::Primary,
            RenderSourceRequestKind::section((10.0002, 20.0004)).unwrap(),
            "fmt-a",
            true,
            "cut-a",
            "",
        );
        assert_eq!(k_base, k_same_ms);

        // 1ms bound difference changes the key.
        assert_ne!(
            k_base,
            mk(
                "https://example.test/watch?v=abc",
                RenderSourceRole::Primary,
                RenderSourceRequestKind::section((10.001, 20.0)).unwrap(),
                "fmt-a",
                true,
                "cut-a",
                "",
            )
        );
        // Query string changes the key.
        assert_ne!(
            k_base,
            mk(
                "https://example.test/watch?v=abc&list=1",
                RenderSourceRole::Primary,
                base_kind.clone(),
                "fmt-a",
                true,
                "cut-a",
                "",
            )
        );
        // Full vs Section is never interchangeable.
        assert_ne!(
            k_base,
            mk(
                "https://example.test/watch?v=abc",
                RenderSourceRole::Primary,
                RenderSourceRequestKind::Full,
                "fmt-a",
                true,
                "cut-a",
                "",
            )
        );
        // Primary vs Secondary role is isolated even if selector matches.
        assert_ne!(
            k_base,
            mk(
                "https://example.test/watch?v=abc",
                RenderSourceRole::Secondary,
                base_kind.clone(),
                "fmt-a",
                true,
                "cut-a",
                "",
            )
        );
        // Format selector, force_keyframes, cut args, and live filter each change the key.
        assert_ne!(
            k_base,
            mk(
                "https://example.test/watch?v=abc",
                RenderSourceRole::Primary,
                base_kind.clone(),
                "fmt-b",
                true,
                "cut-a",
                "",
            )
        );
        assert_ne!(
            k_base,
            mk(
                "https://example.test/watch?v=abc",
                RenderSourceRole::Primary,
                base_kind.clone(),
                "fmt-a",
                false,
                "cut-a",
                "",
            )
        );
        assert_ne!(
            k_base,
            mk(
                "https://example.test/watch?v=abc",
                RenderSourceRole::Primary,
                base_kind.clone(),
                "fmt-a",
                true,
                "cut-b",
                "",
            )
        );
        assert_ne!(
            k_base,
            mk(
                "https://example.test/watch?v=abc",
                RenderSourceRole::Primary,
                base_kind.clone(),
                "fmt-a",
                true,
                "cut-a",
                "!is_live",
            )
        );

        // Modifying yt-dlp binary or safe yt-dlp.conf changes toolchain revision.
        make_stub_script(&tools.ytdlp, "#!/bin/sh\n# ytdlp v2\nexit 0\n");
        let k_new_ytdlp = mk(
            "https://example.test/watch?v=abc",
            RenderSourceRole::Primary,
            base_kind.clone(),
            "fmt-a",
            true,
            "cut-a",
            "",
        );
        assert_ne!(k_base, k_new_ytdlp);

        let conf = dir.path().join("yt-dlp.conf");
        fs::write(&conf, "--js-runtimes node\n").unwrap();
        let mut policy_conf = policy.clone();
        policy_conf.ytdlp_config_paths_override = Some(vec![conf.clone()]);
        let k_conf_1 = eligible_key(&CacheKeyRequest {
            scope: Some(&scope),
            is_live_dvr: false,
            url: "https://example.test/watch?v=abc",
            role: RenderSourceRole::Primary,
            kind: base_kind.clone(),
            format_selector: "fmt-a",
            force_keyframes: true,
            cut_encode_args: "cut-a",
            live_match_filter: "",
            tools: &tools,
            policy: &policy_conf,
        });
        assert_ne!(k_new_ytdlp, k_conf_1);
        fs::write(&conf, "--js-runtimes deno\n").unwrap();
        let k_conf_2 = eligible_key(&CacheKeyRequest {
            scope: Some(&scope),
            is_live_dvr: false,
            url: "https://example.test/watch?v=abc",
            role: RenderSourceRole::Primary,
            kind: base_kind,
            format_selector: "fmt-a",
            force_keyframes: true,
            cut_encode_args: "cut-a",
            live_match_filter: "",
            tools: &tools,
            policy: &policy_conf,
        });
        assert_ne!(k_conf_1, k_conf_2);
    }

    #[cfg(unix)]
    #[test]
    fn scope_cookie_and_auth_bypass_rules_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let tools = stub_tools(dir.path());
        let mut policy = base_policy(dir.path());
        let kind = RenderSourceRequestKind::section((5.0, 15.0)).unwrap();

        let desktop = RenderSourceCacheScope::DesktopLocal;
        let user_a = RenderSourceCacheScope::ServerOwner("workspace:user-a".into());
        let user_b = RenderSourceCacheScope::ServerOwner("workspace:user-b".into());
        let empty_server = RenderSourceCacheScope::ServerOwner("workspace:".into());

        let key_for = |scope: Option<&RenderSourceCacheScope>, pol: &RenderSourceCachePolicy| {
            plan_request(&CacheKeyRequest {
                scope,
                is_live_dvr: false,
                url: "https://example.test/v",
                role: RenderSourceRole::Primary,
                kind: kind.clone(),
                format_selector: "fmt",
                force_keyframes: true,
                cut_encode_args: "cut",
                live_match_filter: "",
                tools: &tools,
                policy: pol,
            })
        };

        let k_desktop = match key_for(Some(&desktop), &policy) {
            CachePlan::Eligible { key_hex, .. } => key_hex,
            other => panic!("{other:?}"),
        };
        let k_user_a = match key_for(Some(&user_a), &policy) {
            CachePlan::Eligible { key_hex, .. } => key_hex,
            other => panic!("{other:?}"),
        };
        let k_user_b = match key_for(Some(&user_b), &policy) {
            CachePlan::Eligible { key_hex, .. } => key_hex,
            other => panic!("{other:?}"),
        };
        assert_ne!(k_desktop, k_user_a);
        assert_ne!(k_user_a, k_user_b);

        // Unscoped or malformed server scope fails closed even when anonymous.
        assert!(matches!(
            key_for(None, &policy),
            CachePlan::Bypass {
                reason: "unscoped",
                ..
            }
        ));
        assert!(matches!(
            key_for(Some(&empty_server), &policy),
            CachePlan::Bypass {
                reason: "unscoped",
                ..
            }
        ));

        // Cookies: hashed in memory when scoped, distinct from anonymous, sensitive to content.
        let cookie_file = dir.path().join("cookies.txt");
        fs::write(&cookie_file, "# Netscape HTTP Cookie File\nSID=alpha\n").unwrap();
        policy.cookie_source = CookieSource::Fixed(Some(cookie_file.clone()));
        let k_cookie_1 = match key_for(Some(&user_a), &policy) {
            CachePlan::Eligible { key_hex, .. } => key_hex,
            other => panic!("{other:?}"),
        };
        assert_ne!(k_user_a, k_cookie_1);
        assert!(matches!(
            key_for(None, &policy),
            CachePlan::Bypass {
                reason: "unscoped",
                ..
            }
        ));

        fs::write(&cookie_file, "# Netscape HTTP Cookie File\nSID=beta\n").unwrap();
        let k_cookie_2 = match key_for(Some(&user_a), &policy) {
            CachePlan::Eligible { key_hex, .. } => key_hex,
            other => panic!("{other:?}"),
        };
        assert_ne!(k_cookie_1, k_cookie_2);

        // Missing cookie file fails closed.
        policy.cookie_source = CookieSource::Fixed(Some(dir.path().join("missing-cookies.txt")));
        assert!(matches!(
            key_for(Some(&user_a), &policy),
            CachePlan::Bypass {
                reason: "cookies_unreadable",
                ..
            }
        ));
        policy.cookie_source = CookieSource::Fixed(None);

        // URL credentials, non-http schemes, and Live DVR always bypass.
        for (bad_url, expected) in [
            ("https://alice:secret@example.test/v", "url_credentials"),
            ("https://alice@example.test/v", "url_credentials"),
            ("media://asset-1", "non_http_url"),
            ("file:///tmp/video.mp4", "non_http_url"),
            ("/tmp/video.mp4", "non_http_url"),
        ] {
            let plan = plan_request(&CacheKeyRequest {
                scope: Some(&desktop),
                is_live_dvr: false,
                url: bad_url,
                role: RenderSourceRole::Primary,
                kind: kind.clone(),
                format_selector: "fmt",
                force_keyframes: true,
                cut_encode_args: "cut",
                live_match_filter: "",
                tools: &tools,
                policy: &policy,
            });
            assert_eq!(
                plan,
                CachePlan::Bypass {
                    key_hex: None,
                    reason: expected,
                    cookies_path: None,
                }
            );
        }
        assert!(matches!(
            plan_request(&CacheKeyRequest {
                scope: Some(&desktop),
                is_live_dvr: true,
                url: "https://example.test/v",
                role: RenderSourceRole::Primary,
                kind: kind.clone(),
                format_selector: "fmt",
                force_keyframes: true,
                cut_encode_args: "cut",
                live_match_filter: "",
                tools: &tools,
                policy: &policy,
            }),
            CachePlan::Bypass {
                reason: "live_dvr",
                ..
            }
        ));

        // External auth env & config flags fail closed, while safe flags (-N 8, comments) pass.
        assert!(!config_contains_external_auth(
            "# --cookies /ignored\n-N 8\n--js-runtimes node\n--proxy http://127.0.0.1:8080\n"
        ));
        for snippet in [
            "--cookies-from-browser chrome",
            "--cookies=/tmp/c.txt",
            "--netrc",
            "-n",
            "-u alice",
            "-ualice",
            "-p secret",
            "--add-header Authorization:Bearer",
            "--config-location /etc/other.conf",
            "--proxy http://user:pass@127.0.0.1:8080",
        ] {
            assert!(config_contains_external_auth(snippet), "{snippet}");
        }

        let mut env_policy = policy.clone();
        env_policy.external_auth_env_override = Some(true);
        assert!(matches!(
            key_for(Some(&desktop), &env_policy),
            CachePlan::Bypass {
                reason: "external_auth_env",
                ..
            }
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn atomic_publish_permissions_sidecar_privacy_corrupt_recovery_and_token_guard() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let tools = stub_tools(dir.path());
        let mut policy = base_policy(dir.path());
        let secret_cookie = dir.path().join("secret-cookies.txt");
        fs::write(&secret_cookie, "SUPER_SECRET_COOKIE_VALUE_12345").unwrap();
        policy.cookie_source = CookieSource::Fixed(Some(secret_cookie.clone()));

        let scope = RenderSourceCacheScope::ServerOwner("workspace:secret-owner-id".into());
        let kind = RenderSourceRequestKind::section((12.5, 22.5)).unwrap();
        let url = "https://example.test/private-watch?v=secret999";
        let key = eligible_key(&CacheKeyRequest {
            scope: Some(&scope),
            is_live_dvr: false,
            url,
            role: RenderSourceRole::Primary,
            kind: kind.clone(),
            format_selector: "fmt",
            force_keyframes: true,
            cut_encode_args: "cut",
            live_match_filter: "",
            tools: &tools,
            policy: &policy,
        });

        let root = cache_root_for(dir.path(), &policy);
        let limits = CacheLimits::from_policy(&policy);
        let cancel = CancellationToken::new();

        let src = dir.path().join("downloaded.webm");
        fs::write(&src, b"valid-video-payload-v1").unwrap();
        store(
            &root,
            &limits,
            &key,
            RenderSourceRole::Primary,
            &kind,
            &src,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();

        // Check 0700 dir permissions, 0600 file permissions, and zero secret leakage in meta.json.
        let parent = root.parent().unwrap();
        assert_eq!(
            fs::metadata(parent).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&root).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let entry_dir = root.join("entries").join(&key);
        assert_eq!(
            fs::metadata(&entry_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let meta_raw = fs::read_to_string(entry_dir.join("meta.json")).unwrap();
        let media_path = entry_dir.join("media.webm");
        assert_eq!(
            fs::metadata(entry_dir.join("meta.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&media_path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        for forbidden in [
            "SUPER_SECRET_COOKIE_VALUE_12345",
            "secret-cookies.txt",
            "secret-owner-id",
            "secret999",
            "example.test",
        ] {
            assert!(
                !meta_raw.contains(forbidden),
                "leaked {forbidden} in {meta_raw}"
            );
        }

        // Pin preserves .webm extension and survives per-run remove_file.
        let run1 = tempfile::tempdir_in(dir.path()).unwrap();
        let pinned = lookup_and_pin(
            &root,
            &limits,
            &key,
            RenderSourceRole::Primary,
            &kind,
            run1.path(),
            "section-01",
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(pinned.file_name().unwrap(), "section-01.webm");
        assert_eq!(fs::read(&pinned).unwrap(), b"valid-video-payload-v1");
        fs::remove_file(&pinned).unwrap();
        drop(run1);
        assert!(media_path.is_file());

        // Stale token guard: replacing entry with tok_2 prevents late invalidation of tok_1 from deleting tok_2.
        let tok_1 = read_entry_meta(&entry_dir.join("meta.json")).unwrap().token;
        fs::remove_dir_all(&entry_dir).unwrap();
        let src_v2 = dir.path().join("downloaded-v2.webm");
        fs::write(&src_v2, b"valid-video-payload-v2").unwrap();
        store(
            &root,
            &limits,
            &key,
            RenderSourceRole::Primary,
            &kind,
            &src_v2,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();
        invalidate_matching_token(&root, &key, &tok_1, &cancel)
            .await
            .unwrap();
        assert!(
            entry_dir.exists(),
            "fresh replacement token must survive stale invalidation"
        );

        // Corrupting cached bytes triggers automatic invalidation and returns None on lookup.
        fs::write(&media_path, b"tampered-len-same-22b!").unwrap();
        let run2 = tempfile::tempdir_in(dir.path()).unwrap();
        let after_corrupt = lookup_and_pin(
            &root,
            &limits,
            &key,
            RenderSourceRole::Primary,
            &kind,
            run2.path(),
            "section-01",
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();
        assert!(after_corrupt.is_none());
        assert!(!entry_dir.exists());
        assert!(!run2.path().join("section-01.webm").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ttl_oversize_lru_eviction_held_pin_staging_cleanup_and_racing_publishers() {
        let dir = tempfile::tempdir().unwrap();
        let tools = stub_tools(dir.path());
        let cancel = CancellationToken::new();
        let kind = RenderSourceRequestKind::Full;

        let mut policy = base_policy(dir.path());
        policy.max_bytes_override = Some(100);
        let root = cache_root_for(dir.path(), &policy);
        let mut limits = CacheLimits::from_policy(&policy);

        let oversize_src = dir.path().join("big.mp4");
        fs::write(&oversize_src, vec![b'x'; 150]).unwrap();
        let k_big = format!("{:064x}", 1);
        store(
            &root,
            &limits,
            &k_big,
            RenderSourceRole::Primary,
            &kind,
            &oversize_src,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();
        assert!(!root.join("entries").join(&k_big).exists());

        let f40_a = dir.path().join("a.mp4");
        let f40_b = dir.path().join("b.mp4");
        let f40_c = dir.path().join("c.mp4");
        fs::write(&f40_a, vec![b'a'; 40]).unwrap();
        fs::write(&f40_b, vec![b'b'; 40]).unwrap();
        fs::write(&f40_c, vec![b'c'; 40]).unwrap();
        let k_a = format!("{:064x}", 10);
        let k_b = format!("{:064x}", 11);
        let k_c = format!("{:064x}", 12);

        store(
            &root,
            &limits,
            &k_a,
            RenderSourceRole::Primary,
            &kind,
            &f40_a,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();
        store(
            &root,
            &limits,
            &k_b,
            RenderSourceRole::Primary,
            &kind,
            &f40_b,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();

        // Pin both k_a and k_b; k_b is pinned last unless we touch k_a again.
        let held_b_dir = tempfile::tempdir_in(dir.path()).unwrap();
        let held_b_pin = lookup_and_pin(
            &root,
            &limits,
            &k_b,
            RenderSourceRole::Primary,
            &kind,
            held_b_dir.path(),
            "held-b",
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap()
        .unwrap();

        // Touch k_a after k_b so k_a is newer in LRU order.
        let touch_a_dir = tempfile::tempdir_in(dir.path()).unwrap();
        assert!(lookup_and_pin(
            &root,
            &limits,
            &k_a,
            RenderSourceRole::Primary,
            &kind,
            touch_a_dir.path(),
            "touch-a",
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap()
        .is_some());

        let orphan = root.join(".staging").join("stage-orphan");
        fs::create_dir_all(&orphan).unwrap();
        let orphan_file = File::create(orphan.join("partial.bin")).unwrap();
        orphan_file
            .set_modified(SystemTime::now() - Duration::from_secs(7200))
            .unwrap();
        File::open(&orphan)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(7200))
            .unwrap();

        store(
            &root,
            &limits,
            &k_c,
            RenderSourceRole::Primary,
            &kind,
            &f40_c,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();
        assert!(!orphan.exists(), "stale staging dir should be pruned");
        assert!(
            root.join("entries").join(&k_a).exists(),
            "k_a was accessed more recently"
        );
        assert!(
            !root.join("entries").join(&k_b).exists(),
            "k_b should be evicted first"
        );
        assert!(root.join("entries").join(&k_c).exists());
        assert_eq!(fs::read(&held_b_pin).unwrap(), vec![b'b'; 40]);

        limits.ttl = Duration::from_millis(1);
        tokio::time::sleep(Duration::from_millis(5)).await;
        assert!(lookup_and_pin(
            &root,
            &limits,
            &k_a,
            RenderSourceRole::Primary,
            &kind,
            touch_a_dir.path(),
            "expired-a",
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap()
        .is_none());
        assert!(!root.join("entries").join(&k_a).exists());

        limits.ttl = DEFAULT_TTL;
        limits.max_bytes = 10_000;
        let k_race = format!("{:064x}", 99);
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..8 {
            let (r, l, k, s, p, c) = (
                root.clone(),
                limits.clone(),
                k_race.clone(),
                f40_a.clone(),
                tools.ffprobe.clone(),
                cancel.clone(),
            );
            tasks.spawn(async move {
                store(
                    &r,
                    &l,
                    &k,
                    RenderSourceRole::Primary,
                    &RenderSourceRequestKind::Full,
                    &s,
                    &p,
                    &c,
                )
                .await
                .unwrap();
            });
        }
        while let Some(res) = tasks.join_next().await {
            res.unwrap();
        }
        assert_eq!(fs::read_dir(root.join(".staging")).unwrap().count(), 0);
        assert!(root.join("entries").join(&k_race).exists());

        let blocked_root = dir.path().join("blocked-file-not-dir");
        fs::write(&blocked_root, b"not a directory").unwrap();
        assert!(lookup_and_pin(
            &blocked_root,
            &limits,
            &k_race,
            RenderSourceRole::Primary,
            &kind,
            touch_a_dir.path(),
            "fallback",
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap()
        .is_none());
        store(
            &blocked_root,
            &limits,
            &k_race,
            RenderSourceRole::Primary,
            &kind,
            &f40_a,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();

        let mut low_space_limits = limits.clone();
        low_space_limits.min_free_bytes = u64::MAX;
        let k_low = format!("{:064x}", 105);
        store(
            &root,
            &low_space_limits,
            &k_low,
            RenderSourceRole::Primary,
            &kind,
            &f40_a,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();
        assert!(!root.join("entries").join(&k_low).exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prefix_cleanup_keeps_source_watermark_and_sibling_indices_and_staging_pin_resists_old_inode_prune(
    ) {
        let dir = tempfile::tempdir().unwrap();
        let tools = stub_tools(dir.path());
        let policy = base_policy(dir.path());
        let root = cache_root_for(dir.path(), &policy);
        let limits = CacheLimits::from_policy(&policy);
        let cancel = CancellationToken::new();
        let kind = RenderSourceRequestKind::Full;

        let src = dir.path().join("orig.mp4");
        fs::write(&src, b"cached-video-bytes").unwrap();
        let key = format!("{:064x}", 201);
        store(
            &root,
            &limits,
            &key,
            RenderSourceRole::Primary,
            &kind,
            &src,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();

        let work = tempfile::tempdir_in(dir.path()).unwrap();
        fs::write(work.path().join("source_watermark.png"), b"keep-wm").unwrap();
        fs::write(work.path().join("source.webm"), b"stale-ext").unwrap();
        fs::write(work.path().join("source"), b"stale-bare").unwrap();
        fs::write(work.path().join("broll_1.mp4"), b"stale-broll-1").unwrap();
        fs::write(work.path().join("broll_10.mp4"), b"keep-broll-10").unwrap();
        fs::write(work.path().join("section-01-01.mp4"), b"keep-cluster-1").unwrap();

        let pinned_source = lookup_and_pin(
            &root,
            &limits,
            &key,
            RenderSourceRole::Primary,
            &kind,
            work.path(),
            "source",
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(pinned_source.file_name().unwrap(), "source.mp4");
        assert_eq!(
            fs::read(work.path().join("source_watermark.png")).unwrap(),
            b"keep-wm"
        );
        assert!(!work.path().join("source.webm").exists());
        assert!(!work.path().join("source").exists());

        remove_matching_prefix(work.path(), "broll_1");
        assert!(!work.path().join("broll_1.mp4").exists());
        assert_eq!(
            fs::read(work.path().join("broll_10.mp4")).unwrap(),
            b"keep-broll-10"
        );

        remove_matching_prefix(work.path(), "section-01-00");
        assert_eq!(
            fs::read(work.path().join("section-01-01.mp4")).unwrap(),
            b"keep-cluster-1"
        );

        // Age the cached media inode well past stale_staging_ttl (60s), then create an active
        // cross-device staging pin: prune_locked must keep the fresh pin directory while
        // removing a genuinely stale pin directory.
        let cached_media = root.join("entries").join(&key).join("media.mp4");
        File::options()
            .write(true)
            .open(&cached_media)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(5 * 3600))
            .unwrap();
        let active_pin = create_staging_pin(&root, &cached_media, "mp4").unwrap();

        let stale_pin_dir = root.join(".staging").join("pin-expired");
        fs::create_dir_all(&stale_pin_dir).unwrap();
        fs::hard_link(&cached_media, stale_pin_dir.join("media.mp4")).unwrap();
        File::open(&stale_pin_dir)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(7200))
            .unwrap();

        prune_locked(&root, &limits, 0, None).unwrap();
        assert!(
            active_pin.file.is_file(),
            "active staging pin must not be pruned due to old hard-linked media mtime"
        );
        assert!(
            !stale_pin_dir.exists(),
            "expired staging pin directory should be pruned"
        );
        drop(active_pin);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn group_key_isolates_identities_unifies_section_ranges_and_keeps_legacy_meta_compatible()
    {
        let dir = tempfile::tempdir().unwrap();
        let tools = stub_tools(dir.path());
        let mut policy = base_policy(dir.path());
        let root = cache_root_for(dir.path(), &policy);
        let limits = CacheLimits::from_policy(&policy);
        let cancel = CancellationToken::new();

        let owner_a = RenderSourceCacheScope::ServerOwner("workspace:secret-owner-a".into());
        let owner_b = RenderSourceCacheScope::ServerOwner("workspace:secret-owner-b".into());
        let desktop = RenderSourceCacheScope::DesktopLocal;
        let url_1 = "https://video.example.test/watch?v=alpha&token=keepquery";
        let url_2 = "https://video.example.test/watch?v=alpha&token=otherquery";

        let make_plan = |scope: &RenderSourceCacheScope,
                         pol: &RenderSourceCachePolicy,
                         url: &str,
                         role: RenderSourceRole,
                         kind: RenderSourceRequestKind,
                         selector: &str,
                         force_kf: bool,
                         cut_args: &str,
                         live_filter: &str| {
            match plan_request(&CacheKeyRequest {
                scope: Some(scope),
                is_live_dvr: false,
                url,
                role,
                kind,
                format_selector: selector,
                force_keyframes: force_kf,
                cut_encode_args: cut_args,
                live_match_filter: live_filter,
                tools: &tools,
                policy: pol,
            }) {
                CachePlan::Eligible {
                    key_hex,
                    group_key_hex,
                    snapshot,
                } => (key_hex, group_key_hex, snapshot),
                other => panic!("expected eligible plan, got {other:?}"),
            }
        };

        let (k_s1, g_s1, snap_a) = make_plan(
            &owner_a,
            &policy,
            url_1,
            RenderSourceRole::Primary,
            RenderSourceRequestKind::section((10.0, 20.0)).unwrap(),
            "section-fmt",
            false,
            "copy-args",
            "!is_live",
        );
        let (k_s2, g_s2, _) = make_plan(
            &owner_a,
            &policy,
            url_1,
            RenderSourceRole::Primary,
            RenderSourceRequestKind::section((5.0, 45.0)).unwrap(),
            "section-fmt",
            true,
            "forced-args",
            "!is_live",
        );
        assert_ne!(k_s1, k_s2, "exact keys must differ across bounds/cut flags");
        assert_eq!(
            g_s1, g_s2,
            "groupKey must unify sections sharing owner, auth, URL, role, selector, and toolchain"
        );
        assert!(valid_hex_64(&g_s1));
        assert_eq!(
            k_s1,
            build_key_from_snapshot(
                &owner_a,
                &snap_a,
                url_1,
                RenderSourceRole::Primary,
                &RenderSourceRequestKind::section((10.0, 20.0)).unwrap(),
                "section-fmt",
                false,
                "copy-args",
                "!is_live",
            ),
            "exact key construction from snapshot must remain byte-for-byte identical"
        );

        let (_, g_full_sel, _) = make_plan(
            &owner_a,
            &policy,
            url_1,
            RenderSourceRole::Primary,
            RenderSourceRequestKind::Full,
            "full-fmt",
            false,
            "",
            "!is_live",
        );
        let (_, g_owner_b, _) = make_plan(
            &owner_b,
            &policy,
            url_1,
            RenderSourceRole::Primary,
            RenderSourceRequestKind::section((10.0, 20.0)).unwrap(),
            "section-fmt",
            false,
            "copy-args",
            "!is_live",
        );
        let (_, g_desktop, _) = make_plan(
            &desktop,
            &policy,
            url_1,
            RenderSourceRole::Primary,
            RenderSourceRequestKind::section((10.0, 20.0)).unwrap(),
            "section-fmt",
            false,
            "copy-args",
            "!is_live",
        );
        let (_, g_secondary, _) = make_plan(
            &owner_a,
            &policy,
            url_1,
            RenderSourceRole::Secondary,
            RenderSourceRequestKind::section((10.0, 20.0)).unwrap(),
            "section-fmt",
            false,
            "copy-args",
            "!is_live",
        );
        let (_, g_url2, _) = make_plan(
            &owner_a,
            &policy,
            url_2,
            RenderSourceRole::Primary,
            RenderSourceRequestKind::section((10.0, 20.0)).unwrap(),
            "section-fmt",
            false,
            "copy-args",
            "!is_live",
        );
        let (_, g_nolive, _) = make_plan(
            &owner_a,
            &policy,
            url_1,
            RenderSourceRole::Primary,
            RenderSourceRequestKind::section((10.0, 20.0)).unwrap(),
            "section-fmt",
            false,
            "copy-args",
            "",
        );
        let cookie_path = dir.path().join("secret-cookies.txt");
        fs::write(&cookie_path, "SID=top-secret-session-cookie\n").unwrap();
        policy.cookie_source = CookieSource::Fixed(Some(cookie_path));
        let (_, g_cookie, _) = make_plan(
            &owner_a,
            &policy,
            url_1,
            RenderSourceRole::Primary,
            RenderSourceRequestKind::section((10.0, 20.0)).unwrap(),
            "section-fmt",
            false,
            "copy-args",
            "!is_live",
        );
        for distinct in [
            &g_full_sel,
            &g_owner_b,
            &g_desktop,
            &g_secondary,
            &g_url2,
            &g_nolive,
            &g_cookie,
        ] {
            assert_ne!(&g_s1, distinct);
        }

        // Metadata written with groupKey + coverage must leak zero raw URLs, scopes, paths, or cookies.
        let media = dir.path().join("sample.mp4");
        fs::write(&media, b"legacy-or-verified-bytes").unwrap();
        let sample_cov = VerifiedCoverage {
            version: COVERAGE_META_VERSION,
            kind: CoverageKind::SectionPreservedPts,
            strategy: "ytdlp-ffmpeg-copyts-v1".into(),
            covered_start_sec: 5.0,
            covered_end_sec: 45.0,
            video_time_base_num: 1,
            video_time_base_den: 15360,
            first_video_pts: 5 * 15360,
            end_video_pts: 45 * 15360,
            source_zero_us: 0,
            format_start_us: 5_000_000,
            has_audio: true,
            audio_covered_start_sec: Some(5.0),
            audio_covered_end_sec: Some(45.0),
        };
        store_with_metadata(
            &root,
            &limits,
            &k_s2,
            Some(&g_s2),
            Some(&sample_cov),
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::section((5.0, 45.0)).unwrap(),
            &media,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();
        let raw_meta =
            fs::read_to_string(root.join("entries").join(&k_s2).join("meta.json")).unwrap();
        for forbidden in [
            "video.example.test",
            "keepquery",
            "secret-owner-a",
            "top-secret-session-cookie",
            "secret-cookies.txt",
        ] {
            assert!(
                !raw_meta.contains(forbidden),
                "meta.json leaked {forbidden}: {raw_meta}"
            );
        }

        // Legacy meta.json (without groupKey or coverage) hits exact lookup_and_pin,
        // and is strictly rejected by lookup_superset_section_and_pin for subrange reuse.
        let legacy_key = k_s1.clone();
        store(
            &root,
            &limits,
            &legacy_key,
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::section((5.0, 45.0)).unwrap(),
            &media,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();
        let legacy_meta_json =
            fs::read_to_string(root.join("entries").join(&legacy_key).join("meta.json")).unwrap();
        assert!(!legacy_meta_json.contains("groupKey"));
        assert!(!legacy_meta_json.contains("coverage"));

        // Even if an old entry had groupKey without coverage, superset reuse must reject it.
        let mut legacy_val: serde_json::Value = serde_json::from_str(&legacy_meta_json).unwrap();
        legacy_val["groupKey"] = serde_json::json!(g_s1);
        fs::write(
            root.join("entries").join(&legacy_key).join("meta.json"),
            serde_json::to_vec(&legacy_val).unwrap(),
        )
        .unwrap();
        fs::remove_dir_all(root.join("entries").join(&k_s2)).unwrap();

        let pin_dir = tempfile::tempdir_in(dir.path()).unwrap();
        assert!(lookup_and_pin(
            &root,
            &limits,
            &legacy_key,
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::section((10.0, 20.0)).unwrap(),
            pin_dir.path(),
            "exact-legacy",
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap()
        .is_some());
        assert!(
            lookup_superset_section_and_pin(
                &root,
                &limits,
                &g_s1,
                (12.0, 18.0),
                RenderSourceRole::Primary,
                &RenderSourceRequestKind::section((12.0, 18.0)).unwrap(),
                pin_dir.path(),
                "sub-legacy",
                &tools.ffprobe,
                None,
                &cancel,
            )
            .await
            .unwrap()
            .is_none(),
            "unverified legacy Section must never satisfy subrange superset lookup"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn superset_lookup_selects_narrowest_span_fails_over_on_corruption_clamps_short_packets_and_probes_legacy_full(
    ) {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = tempfile::tempdir().unwrap();
        let mut tools = stub_tools(dir.path());
        let packet_ffprobe = dir.path().join("ffprobe-packets");
        fs::write(
            &packet_ffprobe,
            r#"#!/bin/sh
last=""
for arg in "$@"; do last="$arg"; done
header=$(head -n 1 "$last" 2>/dev/null || true)
case "$header" in
  PTSPEC:*) ;;
  *) exit 1 ;;
esac
# Format: PTSPEC:first_pts:end_pts:step:tb_num:tb_den:fmt_start_us:a_start:a_end
IFS=':' read -r _ first_pts end_pts step tb_num tb_den fmt_us a_start a_end <<EOF
$header
EOF
case " $* " in
  *"-of csv=p=0"*)
    pts="$first_pts"
    while [ "$pts" -lt "$end_pts" ]; do
      printf 'video,0,%s,%s,K_\n' "$pts" "$step"
      pts=$((pts + step))
    done
    if [ "$a_end" != "none" ]; then
      printf 'audio,1,%s,1024,K_\n' "$a_start"
      printf 'audio,1,%s,1024,K_\n' "$((a_end - 1024))"
    fi
    ;;
  *)
    dur=$(awk "BEGIN { printf \"%.6f\", ($end_pts - $first_pts) * $tb_num / $tb_den }")
    fmt_sec=$(awk "BEGIN { printf \"%.6f\", $fmt_us / 1000000.0 }")
    if [ "$a_end" != "none" ]; then
      printf '{"format":{"format_name":"mov,mp4,m4a","start_time":"%s","duration":"%s"},"streams":[{"index":0,"codec_type":"video","width":1920,"height":1080,"r_frame_rate":"30/1","avg_frame_rate":"30/1","time_base":"%s/%s","duration":"%s"},{"index":1,"codec_type":"audio","time_base":"1/44100","duration":"%s"}]}\n' "$fmt_sec" "$dur" "$tb_num" "$tb_den" "$dur" "$dur"
    else
      printf '{"format":{"format_name":"mov,mp4,m4a","start_time":"%s","duration":"%s"},"streams":[{"index":0,"codec_type":"video","width":1920,"height":1080,"r_frame_rate":"30/1","avg_frame_rate":"30/1","time_base":"%s/%s","duration":"%s"}]}\n' "$fmt_sec" "$dur" "$tb_num" "$tb_den" "$dur"
    fi
    ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&packet_ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
        tools.ffprobe = packet_ffprobe;

        let policy = base_policy(dir.path());
        let root = cache_root_for(dir.path(), &policy);
        let limits = CacheLimits::from_policy(&policy);
        let cancel = CancellationToken::new();
        let gk = format!("{:064x}", 0xabc123);
        let gk_other = format!("{:064x}", 0xdef456);

        let write_spec_media = |name: &str,
                                s_frame: i64,
                                e_frame: i64,
                                fmt_us: i64,
                                audio: bool| {
            let path = dir.path().join(name);
            let first_pts = s_frame * 512;
            let end_pts = e_frame * 512;
            let (a_s, a_e) = if audio {
                (
                    ((s_frame as f64 / 30.0) * 44100.0).round() as i64,
                    ((e_frame as f64 / 30.0) * 44100.0).round() as i64,
                )
            } else {
                (0, -1)
            };
            let a_end_str = if audio {
                a_e.to_string()
            } else {
                "none".into()
            };
            let content = format!(
                "PTSPEC:{first_pts}:{end_pts}:512:1:15360:{fmt_us}:{a_s}:{a_end_str}\npayload-{name}\n"
            );
            fs::write(&path, content).unwrap();
            path
        };

        let store_sec = |key_num: u64,
                         group: String,
                         file: PathBuf,
                         req_win: (f64, f64),
                         override_cov: Option<VerifiedCoverage>| {
            let root = root.clone();
            let limits = limits.clone();
            let ffprobe = tools.ffprobe.clone();
            let cancel = cancel.clone();
            async move {
                let key = format!("{key_num:064x}");
                let cov = match override_cov {
                    Some(c) => c,
                    None => probe_verified_coverage(
                        &ffprobe,
                        &file,
                        CoverageKind::SectionPreservedPts,
                        "ytdlp-ffmpeg-copyts-v1",
                        Some(req_win),
                        &cancel,
                    )
                    .await
                    .unwrap()
                    .unwrap(),
                };
                store_with_metadata(
                    &root,
                    &limits,
                    &key,
                    Some(&group),
                    Some(&cov),
                    RenderSourceRole::Primary,
                    &RenderSourceRequestKind::section(req_win).unwrap(),
                    &file,
                    &ffprobe,
                    &cancel,
                )
                .await
                .unwrap();
                key
            }
        };

        // Populate wide [0..60], medium [5..30], two tied narrow [8..22], and another group's [9..16].
        let f_wide = write_spec_media("wide.mp4", 0, 1800, 0, true);
        let f_med = write_spec_media("med.mp4", 150, 900, 5_000_000, true);
        let f_nar_old = write_spec_media("nar_old.mp4", 240, 660, 8_000_000, true);
        let f_nar_new = write_spec_media("nar_new.mp4", 240, 660, 8_000_000, true);
        let f_other_grp = write_spec_media("other_grp.mp4", 270, 480, 9_000_000, true);

        let _k_wide = store_sec(1, gk.clone(), f_wide, (0.0, 60.0), None).await;
        let k_med = store_sec(2, gk.clone(), f_med, (5.0, 30.0), None).await;
        let k_nar_old = store_sec(3, gk.clone(), f_nar_old, (8.0, 22.0), None).await;
        let k_nar_new = store_sec(4, gk.clone(), f_nar_new, (8.0, 22.0), None).await;
        let _k_other = store_sec(5, gk_other.clone(), f_other_grp, (9.0, 16.0), None).await;

        // Age k_nar_old's meta.json mtime so k_nar_new wins the tie-break deterministically.
        File::options()
            .write(true)
            .open(root.join("entries").join(&k_nar_old).join("meta.json"))
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(120))
            .unwrap();

        // Symlinked entry directory inside entries/ must be ignored safely.
        symlink(
            root.join("entries").join(&k_med),
            root.join("entries").join(format!("{:064x}", 99)),
        )
        .unwrap();

        let work = tempfile::tempdir_in(dir.path()).unwrap();
        let req_kind = RenderSourceRequestKind::section((10.0, 15.0)).unwrap();
        let hit1 = lookup_superset_section_and_pin(
            &root,
            &limits,
            &gk,
            (10.0, 15.0),
            RenderSourceRole::Primary,
            &req_kind,
            work.path(),
            "hit1",
            &tools.ffprobe,
            None,
            &cancel,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            hit1.key_hex, k_nar_new,
            "narrowest enclosing span with newest access mtime must win (ignoring other groupKey)"
        );

        // Out-of-range against [8..22] must NOT invalidate [8..22]; it must select [5..30].
        let hit_med = lookup_superset_section_and_pin(
            &root,
            &limits,
            &gk,
            (8.0, 25.0),
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::section((8.0, 25.0)).unwrap(),
            work.path(),
            "hit-med",
            &tools.ffprobe,
            None,
            &cancel,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(hit_med.key_hex, k_med);
        assert!(root.join("entries").join(&k_nar_new).exists());

        // Corrupt k_nar_new's media bytes (same byte length -> SHA-256 mismatch in validate_pinned_integrity)
        // and k_nar_old's meta.json coverage: lookup for [10..15] must token-invalidate k_nar_new,
        // skip malformed k_nar_old without false hits, and fail over to k_med [5..30].
        let orig_nar_bytes =
            fs::read(root.join("entries").join(&k_nar_new).join("media.mp4")).unwrap();
        let mut flipped_bytes = orig_nar_bytes.clone();
        let last_idx = flipped_bytes.len() - 1;
        flipped_bytes[last_idx] ^= 0xFF;
        // Write to a replacement file rather than mutating a pinned hard-linked inode in place.
        let nar_media_path = root.join("entries").join(&k_nar_new).join("media.mp4");
        fs::remove_file(&nar_media_path).unwrap();
        fs::write(&nar_media_path, &flipped_bytes).unwrap();
        let bad_meta_path = root.join("entries").join(&k_nar_old).join("meta.json");
        let mut bad_val: serde_json::Value =
            serde_json::from_slice(&fs::read(&bad_meta_path).unwrap()).unwrap();
        bad_val["coverage"]["videoTimeBaseDen"] = serde_json::json!(0);
        fs::write(&bad_meta_path, serde_json::to_vec(&bad_val).unwrap()).unwrap();

        let failover = lookup_superset_section_and_pin(
            &root,
            &limits,
            &gk,
            (10.0, 15.0),
            RenderSourceRole::Primary,
            &req_kind,
            work.path(),
            "failover",
            &tools.ffprobe,
            None,
            &cancel,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(failover.key_hex, k_med);
        assert!(!root.join("entries").join(&k_nar_new).exists());
        assert!(lookup_exact_with_meta(
            &root,
            &limits,
            &k_nar_old,
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::section((8.0, 22.0)).unwrap(),
            work.path(),
            "malformed-exact",
            &tools.ffprobe,
            false,
            "exact",
            &cancel,
        )
        .await
        .unwrap()
        .is_none());
        assert!(!root.join("entries").join(&k_nar_old).exists());

        // Actual-short packets vs overstated meta.json coverage: file only has [10..18s] packets
        // while meta.json claims [10..50s]. Requesting [12..20] must miss without deleting valid
        // [10..18s] media, and requesting [12..17.5] must hit with intersected covered_end_sec = 18.0.
        let gk_short = format!("{:064x}", 0x777);
        let f_short = write_spec_media("short_actual.mp4", 300, 540, 10_000_000, false);
        let mut overstated = probe_verified_coverage(
            &tools.ffprobe,
            &f_short,
            CoverageKind::SectionPreservedPts,
            "ytdlp-ffmpeg-copyts-v1",
            Some((10.0, 18.0)),
            &cancel,
        )
        .await
        .unwrap()
        .unwrap();
        overstated.covered_end_sec = 50.0;
        overstated.end_video_pts = 1500 * 512;
        let k_short = store_sec(
            50,
            gk_short.clone(),
            f_short,
            (10.0, 50.0),
            Some(overstated),
        )
        .await;

        assert!(lookup_superset_section_and_pin(
            &root,
            &limits,
            &gk_short,
            (12.0, 20.0),
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::section((12.0, 20.0)).unwrap(),
            work.path(),
            "short-miss",
            &tools.ffprobe,
            None,
            &cancel,
        )
        .await
        .unwrap()
        .is_none());
        assert!(root.join("entries").join(&k_short).exists());
        let short_hit = lookup_superset_section_and_pin(
            &root,
            &limits,
            &gk_short,
            (12.0, 17.5),
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::section((12.0, 17.5)).unwrap(),
            work.path(),
            "short-hit",
            &tools.ffprobe,
            None,
            &cancel,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(short_hit.coverage.unwrap().covered_end_sec, 18.0);

        // Non-frame-aligned endpoint quantization: *5.101-9.401 -> frames 154..283 (5.1333..9.4333s).
        let gk_quant = format!("{:064x}", 0x888);
        let f_quant = write_spec_media("quant.mp4", 154, 283, 5_133_333, false);
        let _k_quant = store_sec(60, gk_quant.clone(), f_quant, (5.101, 9.401), None).await;
        assert!(lookup_superset_section_and_pin(
            &root,
            &limits,
            &gk_quant,
            (5.101, 9.401),
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::section((5.101, 9.401)).unwrap(),
            work.path(),
            "quant-exact-bounds",
            &tools.ffprobe,
            None,
            &cancel,
        )
        .await
        .unwrap()
        .is_some());
        assert!(lookup_superset_section_and_pin(
            &root,
            &limits,
            &gk_quant,
            (5.050, 9.400),
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::section((5.050, 9.400)).unwrap(),
            work.path(),
            "quant-underflow",
            &tools.ffprobe,
            None,
            &cancel,
        )
        .await
        .unwrap()
        .is_none());

        // Legacy Full (>1200s, stored via legacy `store` without groupKey/coverage) must satisfy
        // lookup_superset_full_and_pin by probing actual FullPlaybackZero timeline on disk.
        let full_key = format!("{:064x}", 0x999);
        let f_long_full = write_spec_media("legacy_full_1500.mp4", 0, 45_000, 0, true);
        store(
            &root,
            &limits,
            &full_key,
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::Full,
            &f_long_full,
            &tools.ffprobe,
            &cancel,
        )
        .await
        .unwrap();
        let full_hit = lookup_superset_full_and_pin(
            &root,
            &limits,
            &full_key,
            (1300.0, 1320.0),
            RenderSourceRole::Primary,
            &RenderSourceRequestKind::section((1300.0, 1320.0)).unwrap(),
            work.path(),
            "from-legacy-full",
            &tools.ffprobe,
            None,
            &cancel,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(full_hit.reason, "superset_full");
        assert_eq!(full_hit.coverage.unwrap().covered_end_sec, 1500.0);

        // Expired deadline returns Ok(None); pre-cancelled token bails "job cancelled".
        let expired = Some(Instant::now() - Duration::from_millis(1));
        assert!(lookup_superset_section_and_pin(
            &root,
            &limits,
            &gk,
            (10.0, 15.0),
            RenderSourceRole::Primary,
            &req_kind,
            work.path(),
            "dl-exp-1",
            &tools.ffprobe,
            expired,
            &cancel,
        )
        .await
        .unwrap()
        .is_none());
        assert!(lookup_superset_full_and_pin(
            &root,
            &limits,
            &full_key,
            (10.0, 15.0),
            RenderSourceRole::Primary,
            &req_kind,
            work.path(),
            "dl-exp-2",
            &tools.ffprobe,
            expired,
            &cancel,
        )
        .await
        .unwrap()
        .is_none());
        let pre_cancelled = CancellationToken::new();
        pre_cancelled.cancel();
        assert!(lookup_superset_section_and_pin(
            &root,
            &limits,
            &gk,
            (10.0, 15.0),
            RenderSourceRole::Primary,
            &req_kind,
            work.path(),
            "cancelled-1",
            &tools.ffprobe,
            None,
            &pre_cancelled,
        )
        .await
        .unwrap_err()
        .to_string()
        .contains("job cancelled"));
    }
}
