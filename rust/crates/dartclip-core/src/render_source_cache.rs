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

const SCHEMA_VERSION: &str = "dartclip-render-source-cache-v1";
const CMD_POLICY_VERSION: &str = "ytdlp-merge-mp4-n8-v1";
const CONTAINER_POLICY: &str = "merge-output-format=mp4;exts=mp4,webm,mkv,mov";
const ALLOWED_EXTS: &[&str] = &["mp4", "webm", "mkv", "mov"];
const LOCK_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_COOKIES_BYTES: u64 = 16 * 1024 * 1024;
const SMALL_TOOL_HASH_LIMIT: u64 = 64 * 1024;
const COPY_CHUNK_BYTES: usize = 64 * 1024;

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
        snapshot: AuthSnapshot,
    },
    Bypass {
        key_hex: Option<String>,
        reason: &'static str,
        cookies_path: Option<PathBuf>,
    },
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
    CachePlan::Eligible {
        key_hex,
        snapshot: AuthSnapshot {
            fingerprint,
            cookies_path,
            toolchain_fingerprint,
        },
    }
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
    if cancel.is_cancelled() {
        bail!("job cancelled");
    }
    if !valid_hex_64(key_hex) {
        emit_event("bypass", None, role, kind, "invalid_key");
        return Ok(None);
    }
    match fs::symlink_metadata(cache_root.join("entries")) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            emit_event("miss", Some(key_hex), role, kind, "not_found");
            return Ok(None);
        }
        Err(_) => {
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            return Ok(None);
        }
        Ok(_) => {}
    }

    let lock = match acquire_lock(cache_root, cancel).await? {
        Some(lock) => lock,
        None => {
            emit_event("bypass", Some(key_hex), role, kind, "cache_io_error");
            return Ok(None);
        }
    };

    let entry_dir = cache_root.join("entries").join(key_hex);
    if !is_real_dir(&entry_dir) {
        drop(lock);
        emit_event("miss", Some(key_hex), role, kind, "not_found");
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

    let now_ms = now_unix_ms();
    if limits.ttl.is_zero()
        || now_ms.saturating_sub(meta.created_at_unix_ms) > limits.ttl.as_millis() as u64
    {
        let _ = fs::remove_dir_all(&entry_dir);
        drop(lock);
        emit_event("miss", Some(key_hex), role, kind, "expired");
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
    let expected_token = meta.token.clone();
    drop(lock);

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
        invalidate_matching_token(cache_root, key_hex, &expected_token, cancel).await?;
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
        invalidate_matching_token(cache_root, key_hex, &expected_token, cancel).await?;
        emit_event(
            "invalid",
            Some(key_hex),
            role,
            kind,
            "integrity_check_failed",
        );
        return Ok(None);
    }

    emit_event("hit", Some(key_hex), role, kind, "ok");
    Ok(Some(pinned_path))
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
    if cancel.is_cancelled() {
        bail!("job cancelled");
    }
    if !valid_hex_64(key_hex) || limits.ttl.is_zero() || limits.max_bytes == 0 {
        emit_event("bypass", Some(key_hex), role, kind, "disabled");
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
}
