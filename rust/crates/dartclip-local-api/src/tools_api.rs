use super::*;
use anyhow::{bail, Context};
use serde::{Deserialize, Serialize};
use std::{
    env,
    io::{self, Read, Write},
    time::{Duration, SystemTime},
};

const MAX_DOWNLOAD_BYTES: usize = 260 * 1024 * 1024;
const TOOLS: [&str; 3] = ["ffmpeg", "yt-dlp", "deno"];
/// Pinned Deno release; digests come from the official `*.zip.sha256sum` release assets.
const DENO_VERSION: &str = "2.9.9";
/// Oldest Deno yt-dlp accepts (`MIN_SUPPORTED_VERSION` in `yt_dlp/jsc/_jsruntime.py`, 2026.11.23 and 2026.12.12).
const DENO_MIN_VERSION: (u32, u32, u32) = (2, 3, 0);
/// YouTube drops old clients often, so the managed yt-dlp is reinstalled weekly.
const YT_DLP_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
pub(crate) const EDITOR_SOURCE_SLOTS: usize = 4;
pub(crate) const PREVIEW_SLOTS: usize = 2;
pub(crate) const FRAME_SLOTS: usize = 1;
const REFRESH_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
type VersionKey = (PathBuf, Option<SystemTime>);
type VersionProbe = Arc<tokio::sync::OnceCell<Option<String>>>;

#[derive(Clone, Default, Serialize)]
struct DownloadStatus {
    downloading: bool,
    progress: Option<u8>,
    error: Option<String>,
}

#[derive(Default)]
pub(crate) struct ToolsRuntimeState {
    downloads: HashMap<String, DownloadStatus>,
    versions: HashMap<VersionKey, VersionProbe>,
}

fn runtime(state: &AppState) -> std::sync::MutexGuard<'_, ToolsRuntimeState> {
    state
        .0
        .tools_state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Source {
    Env,
    Managed,
    System,
}

fn executable(path: &Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

fn filename(tool: &str) -> String {
    if cfg!(windows) {
        format!("{tool}.exe")
    } else {
        tool.to_owned()
    }
}

fn resolve_tool(dir: &Path, tool: &str) -> Option<(PathBuf, Source)> {
    // Deno has no override: yt-dlp finds it on PATH, where the managed bin dir comes first.
    let key = match tool {
        "ffmpeg" => Some("FFMPEG_BIN"),
        "ffprobe" => Some("FFPROBE_BIN"),
        "yt-dlp" => Some("YTDLP_BIN"),
        "deno" => None,
        _ => return None,
    };
    let path = env::var_os("PATH")
        .map(|p| env::split_paths(&p).collect::<Vec<_>>())
        .unwrap_or_default();
    if let Some(value) = key
        .and_then(env::var_os)
        .filter(|s| !s.is_empty())
    {
        let p = PathBuf::from(value);
        let resolved = if executable(&p) {
            p.canonicalize().ok()
        } else if p.components().count() == 1 {
            path.iter()
                .map(|d| d.join(&p))
                .find(|p| executable(p))
                .and_then(|p| p.canonicalize().ok())
        } else {
            None
        };
        return resolved.map(|p| (p, Source::Env));
    }
    let bin = dir.join("bin");
    let name = filename(tool);
    let resolved = std::iter::once(bin.clone())
        .chain(path)
        .chain([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ])
        .map(|d| d.join(&name))
        .find(|p| executable(p))?
        .canonicalize()
        .ok()?;
    let source = if bin
        .canonicalize()
        .is_ok_and(|bin| resolved.starts_with(bin))
    {
        Source::Managed
    } else {
        Source::System
    };
    Some((resolved, source))
}

pub(crate) fn find_tool(dir: &Path, tool: &str) -> Option<PathBuf> {
    resolve_tool(dir, tool).map(|(path, _)| path)
}

fn managed_and_older(dir: &Path, tool: &str, max_age: Duration) -> bool {
    resolve_tool(dir, tool).is_some_and(|(_, source)| source == Source::Managed)
        && find_tool(dir, tool)
            .and_then(|path| path.metadata().ok()?.modified().ok())
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age > max_age)
}

fn resolve_group(dir: &Path, tool: &str) -> Option<(PathBuf, Source)> {
    let (path, source) = resolve_tool(dir, tool)?;
    if tool != "ffmpeg" {
        return Some((path, source));
    }
    let (_, probe_source) = resolve_tool(dir, "ffprobe")?;
    let source = match (source, probe_source) {
        (Source::Env, _) | (_, Source::Env) => Source::Env,
        (Source::Managed, Source::Managed) => Source::Managed,
        _ => Source::System,
    };
    Some((path, source))
}

fn detected(dir: &Path, tool: &str) -> bool {
    resolve_group(dir, tool).is_some()
}

/// Whether the tool needs no install. An existing Deno must also be new enough for yt-dlp.
async fn satisfied(state: &AppState, tool: &str) -> bool {
    let dir = &state.0.config.data_dir;
    if tool != "deno" {
        return detected(dir, tool);
    }
    match find_tool(dir, tool) {
        Some(path) => version(state, path, tool)
            .await
            .is_some_and(|v| deno_supported(&v)),
        None => false,
    }
}

fn parse_ffmpeg_version(output: &str) -> Option<&str> {
    let version = output
        .lines()
        .next()?
        .strip_prefix("ffmpeg version ")?
        .split_whitespace()
        .next()?
        .split("-https://")
        .next()?;
    (!version.is_empty()).then_some(version)
}

fn parse_ytdlp_version(output: &str) -> Option<&str> {
    let version = output.lines().next()?.trim();
    (!version.is_empty()).then_some(version)
}

fn deno_supported(version: &str) -> bool {
    let mut parts = version
        .trim_start_matches("deno ")
        .split(['.', '-'])
        .map(|p| p.parse::<u32>().ok());
    match (parts.next().flatten(), parts.next().flatten(), parts.next().flatten()) {
        (Some(a), Some(b), Some(c)) => (a, b, c) >= DENO_MIN_VERSION,
        _ => false,
    }
}

/// `deno 2.9.9 (stable, release, aarch64-apple-darwin)` up to the build channel.
fn parse_deno_version(output: &str) -> Option<&str> {
    let line = output.lines().next()?;
    let end = line.find(" (")?;
    (!line[..end].is_empty()).then_some(&line[..end])
}

async fn probe_version(path: &Path, tool: &str) -> Option<String> {
    let mut cmd = tokio::process::Command::new(path);
    cmd.arg(if tool == "ffmpeg" {
        "-version"
    } else {
        "--version"
    })
    .stdin(std::process::Stdio::null())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let output = tokio::time::timeout(Duration::from_secs(5), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let version = match tool {
        "ffmpeg" => parse_ffmpeg_version(&stdout)?,
        "deno" => parse_deno_version(&stdout)?,
        _ => parse_ytdlp_version(&stdout)?,
    };
    Some(version.to_owned())
}

async fn version(state: &AppState, path: PathBuf, tool: &str) -> Option<String> {
    let modified = path.metadata().and_then(|m| m.modified()).ok();
    let probe = {
        let mut runtime = runtime(state);
        runtime
            .versions
            .retain(|(p, m), _| p != &path || *m == modified);
        runtime
            .versions
            .entry((path.clone(), modified))
            .or_default()
            .clone()
    };
    probe
        .get_or_init(|| probe_version(&path, tool))
        .await
        .clone()
}

#[derive(Serialize)]
struct ToolStatus {
    detected: bool,
    source: Option<Source>,
    version: Option<String>,
    #[serde(flatten)]
    install: DownloadStatus,
}

async fn tool_status(state: &AppState, tool: &str) -> ToolStatus {
    let resolved = resolve_group(&state.0.config.data_dir, tool);
    let (source, version) = match resolved {
        Some((path, source)) => (Some(source), version(state, path, tool).await),
        None => (None, None),
    };
    ToolStatus {
        detected: source.is_some(),
        source,
        version,
        install: runtime(state)
            .downloads
            .get(tool)
            .cloned()
            .unwrap_or_default(),
    }
}

pub(crate) async fn status(State(state): State<AppState>) -> Json<Value> {
    let (ffmpeg, ytdlp, deno) = tokio::join!(
        tool_status(&state, "ffmpeg"),
        tool_status(&state, "yt-dlp"),
        tool_status(&state, "deno")
    );
    Json(json!({"ffmpeg": ffmpeg, "yt-dlp": ytdlp, "deno": deno}))
}

#[derive(Deserialize, Default)]
pub(crate) struct DownloadQuery {
    #[serde(default, deserialize_with = "deserialize_force")]
    force: bool,
}

fn deserialize_force<'de, D: serde::Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    match String::deserialize(d)?.as_str() {
        "1" | "true" => Ok(true),
        "0" | "false" => Ok(false),
        _ => Err(serde::de::Error::custom(
            "force must be true, false, 1 or 0",
        )),
    }
}

pub(crate) async fn download(
    State(state): State<AppState>,
    axum::extract::Path(tool): axum::extract::Path<String>,
    axum::extract::Query(query): axum::extract::Query<DownloadQuery>,
) -> ApiResult<StatusCode> {
    if !TOOLS.contains(&tool.as_str()) {
        return Err(ApiError::missing());
    }
    if !query.force && satisfied(&state, &tool).await {
        return Ok(StatusCode::NO_CONTENT);
    }
    // Keep the operation and its status alive if the requesting client disconnects.
    let result = tokio::spawn(async move { install_tool(&state, &tool, query.force).await })
        .await
        .map_err(|e| ApiError::unavailable(format!("Tool installer failed: {e}")))?;
    result
        .map(|_| StatusCode::NO_CONTENT)
        .map_err(ApiError::unavailable)
}

pub(crate) async fn auto_install_missing(state: AppState) {
    loop {
        for tool in TOOLS {
            if state.0.stop.is_cancelled() {
                break;
            }
            if !satisfied(&state, tool).await {
                if let Err(e) = install_tool(&state, tool, false).await {
                    eprintln!("{e}");
                }
            }
        }
        if let Err(e) = refresh_ytdlp(&state).await {
            eprintln!("{e}");
        }
        tokio::select! {
            _ = state.0.stop.cancelled() => break,
            _ = tokio::time::sleep(REFRESH_INTERVAL) => {}
        }
    }
}

async fn lock(state: &AppState) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
    tokio::select! {
        biased;
        _ = state.0.stop.cancelled() => Err("Local API is shutting down".to_owned()),
        guard = state.0.install_lock.lock() => Ok(guard),
    }
}

/// yt-dlp runs for jobs and, outside the jobs table, for previews, frames and editor source prep.
fn ytdlp_busy(state: &AppState, db: &rusqlite::Connection) -> bool {
    let inner = &state.0;
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM jobs WHERE status IN ('queued','running'))",
        [],
        |r| r.get::<_, bool>(0),
    )
    .unwrap_or(true)
        || inner.editor_source_slots.available_permits() < EDITOR_SOURCE_SLOTS
        || inner.preview_slots.available_permits() < PREVIEW_SLOTS
        || inner.frame_slots.available_permits() < FRAME_SLOTS
}

/// Reinstalls a stale DartClip-managed yt-dlp; user-installed or overridden builds are left to
/// their owner. The age check runs under the installer lock so concurrent installs and refreshes
/// collapse into one. The download is staged first and only published while no job is queued or
/// running, under the DB lock that job admission also takes; otherwise the next check retries.
async fn refresh_ytdlp(state: &AppState) -> Result<(), String> {
    let _guard = lock(state).await?;
    if !managed_and_older(&state.0.config.data_dir, "yt-dlp", YT_DLP_MAX_AGE)
        || ytdlp_busy(state, &state.db())
    {
        return Ok(());
    }
    install_locked(state, "yt-dlp", true, true).await
}

async fn install_tool(state: &AppState, tool: &str, force: bool) -> Result<(), String> {
    let _guard = lock(state).await?;
    if !force && satisfied(state, tool).await {
        return Ok(());
    }
    install_locked(state, tool, force, false).await
}

async fn install_locked(
    state: &AppState,
    tool: &str,
    force: bool,
    defer_if_busy: bool,
) -> Result<(), String> {
    runtime(state).downloads.insert(
        tool.to_owned(),
        DownloadStatus {
            downloading: true,
            progress: Some(0),
            error: None,
        },
    );
    let result = install(state, tool, force, defer_if_busy)
        .await
        .map_err(|e| format!("Could not install {tool}: {e:#}"));
    let mut runtime = runtime(state);
    runtime.downloads.insert(
        tool.to_owned(),
        DownloadStatus {
            error: result.as_ref().err().cloned(),
            ..DownloadStatus::default()
        },
    );
    if result.is_ok() {
        runtime.versions.clear();
    }
    result
}

fn set_progress(state: &AppState, tool: &str, progress: u8) {
    if let Some(status) = runtime(state).downloads.get_mut(tool) {
        status.progress = Some(progress);
    }
}

async fn download_bytes(
    state: &AppState,
    tool: &str,
    http: &reqwest::Client,
    url: &str,
    (start, end): (u8, u8),
) -> anyhow::Result<Vec<u8>> {
    let download = async {
        set_progress(state, tool, start);
        let mut response = http.get(url).send().await?.error_for_status()?;
        let length = response.content_length();
        anyhow::ensure!(
            length.unwrap_or(0) <= MAX_DOWNLOAD_BYTES as u64,
            "Download too large"
        );
        let mut result = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            anyhow::ensure!(
                result.len() + chunk.len() <= MAX_DOWNLOAD_BYTES,
                "Download too large"
            );
            result.extend_from_slice(&chunk);
            if let Some(length) = length.filter(|n| *n > 0) {
                let pct = (result.len() as u64 * u64::from(end - start) / length)
                    .min(u64::from(end - start));
                set_progress(state, tool, start + pct as u8);
            }
        }
        anyhow::ensure!(!result.is_empty(), "Download was empty");
        set_progress(state, tool, end);
        Ok(result)
    };
    tokio::select! {
        biased;
        _ = state.0.stop.cancelled() => bail!("Local API is shutting down"),
        result = download => result,
    }
}

fn stage_executable(dir: &Path, mut data: impl Read) -> anyhow::Result<tempfile::NamedTempFile> {
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    let size = io::copy(
        &mut data.by_ref().take(MAX_DOWNLOAD_BYTES as u64 + 1),
        &mut file,
    )?;
    anyhow::ensure!(
        (1..=MAX_DOWNLOAD_BYTES as u64).contains(&size),
        "Invalid executable size"
    );
    file.flush()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o755))?;
    }
    Ok(file)
}

fn extract_zip_executables(bytes: &[u8], targets: &[&str], dest_dir: &Path) -> anyhow::Result<()> {
    let mut archive = zip::ZipArchive::new(io::Cursor::new(bytes))?;
    let mut staged = Vec::with_capacity(targets.len());
    for &target in targets {
        anyhow::ensure!(
            matches!(
                target,
                "ffmpeg" | "ffprobe" | "ffmpeg.exe" | "ffprobe.exe" | "deno" | "deno.exe"
            ),
            "Invalid target {target}"
        );
        let mut found = None;
        for index in 0..archive.len() {
            let entry = archive.by_index(index)?;
            if entry.is_file() && entry.name().rsplit(['/', '\\']).next() == Some(target) {
                anyhow::ensure!(
                    (1..=MAX_DOWNLOAD_BYTES as u64).contains(&entry.size()),
                    "Invalid {target} archive entry"
                );
                found = Some(
                    stage_executable(dest_dir, entry)
                        .with_context(|| format!("Extracting {target}"))?,
                );
                break;
            }
        }
        staged.push((
            target,
            found.with_context(|| format!("Archive is missing {target}"))?,
        ));
    }
    for (target, file) in staged {
        file.persist(dest_dir.join(target))?;
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
enum FfmpegDownloadPlan {
    Separate([String; 2]),
    Bundle([&'static str; 2]),
}

fn ffmpeg_download_plan(os: &str, arch: &str) -> Option<FfmpegDownloadPlan> {
    let arch = match arch {
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        _ => return None,
    };
    match os {
        "macos" | "linux" => Some(FfmpegDownloadPlan::Separate(["ffmpeg", "ffprobe"].map(|binary| {
            format!("https://ffmpeg.martin-riedl.de/redirect/latest/{os}/{arch}/release/{binary}.zip")
        }))),
        "windows" => Some(FfmpegDownloadPlan::Bundle([
            "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
            "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
        ])),
        _ => None,
    }
}

/// Official `denoland/deno` zip assets with their SHA-256 digests; each holds one executable.
fn deno_release_asset(os: &str, arch: &str) -> Option<(&'static str, &'static str)> {
    Some(match (os, arch) {
        ("macos", "aarch64") => ("deno-aarch64-apple-darwin.zip", "09a92f9c78ae8f6215631156dd5585f038aa81f9e20d185d6f8a7dcfe925e17f"),
        ("macos", "x86_64") => ("deno-x86_64-apple-darwin.zip", "a9b39ef1fb1839eb3a5c37573f3967ce43be4ea0cc0592cacec7a924b2f9e6cb"),
        ("windows", "aarch64") => ("deno-aarch64-pc-windows-msvc.zip", "ff26a561821d20dde72a982a69d5db2dfc70cec75abdfdf620666f4f076d9d41"),
        ("windows", "x86_64") => ("deno-x86_64-pc-windows-msvc.zip", "efdeb5d780faba02b4af2dddaaae6b360c188f97f0e43774df56e0240b7aeade"),
        ("linux", "aarch64") => ("deno-aarch64-unknown-linux-gnu.zip", "038787cef2029b4c8260abfea17bbfd7b7af2d62e023d4d629d0006848c36df1"),
        ("linux", "x86_64") => ("deno-x86_64-unknown-linux-gnu.zip", "96d071a7efe3104f3aab665ea4cfd7be8268a9b0e1ecdb4648b0108da91dd909"),
        _ => return None,
    })
}

fn verify_sha256(bytes: &[u8], expected: &str) -> anyhow::Result<()> {
    use sha2::{Digest, Sha256};
    let actual = Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    anyhow::ensure!(
        actual.eq_ignore_ascii_case(expected),
        "Checksum mismatch: expected {expected}, got {actual}"
    );
    Ok(())
}

/// Digest of `asset` in a yt-dlp `SHA2-256SUMS` file (`<hex>  <name>` per line).
fn checksum_for<'a>(sums: &'a str, asset: &str) -> Option<&'a str> {
    sums.lines().find_map(|line| {
        let (hash, name) = line.split_once(char::is_whitespace)?;
        (name.trim().trim_start_matches('*') == asset).then_some(hash)
    })
}

/// Tag of the latest yt-dlp release, from the `releases/latest` redirect.
async fn latest_ytdlp_tag() -> anyhow::Result<String> {
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("DartClip/0.1")
        .build()?;
    let response = http
        .get("https://github.com/yt-dlp/yt-dlp/releases/latest")
        .send()
        .await
        .context("Resolving the latest yt-dlp release failed")?;
    let location = response
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    parse_release_tag(location)
        .map(str::to_owned)
        .context("Could not resolve the latest yt-dlp release tag")
}

fn parse_release_tag(location: &str) -> Option<&str> {
    let tag = location.rsplit_once("/releases/tag/")?.1;
    (!tag.is_empty() && tag.chars().all(|c| c.is_ascii_digit() || c == '.')).then_some(tag)
}

async fn download_archive(
    state: &AppState,
    http: &reqwest::Client,
    url: &str,
    range: (u8, u8),
    targets: &'static [&'static str],
    bin: &Path,
) -> anyhow::Result<()> {
    let bytes = download_bytes(state, "ffmpeg", http, url, range)
        .await
        .with_context(|| format!("Downloading {url}"))?;
    anyhow::ensure!(!state.0.stop.is_cancelled(), "Local API is shutting down");
    let bin = bin.to_owned();
    tokio::task::spawn_blocking(move || extract_zip_executables(&bytes, targets, &bin)).await??;
    Ok(())
}

async fn install(
    state: &AppState,
    tool: &str,
    force: bool,
    defer_if_busy: bool,
) -> anyhow::Result<()> {
    let dir = &state.0.config.data_dir;
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin)?;
    let bin = bin.canonicalize()?;
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(300))
        .https_only(true)
        .user_agent("DartClip/0.1")
        .build()?;
    if tool == "yt-dlp" {
        let asset = match (env::consts::OS, env::consts::ARCH) {
            ("macos", _) => "yt-dlp_macos",
            ("windows", "aarch64") => "yt-dlp_arm64.exe",
            ("windows", "x86") => "yt-dlp_x86.exe",
            ("windows", _) => "yt-dlp.exe",
            ("linux", "aarch64") => "yt-dlp_linux_aarch64",
            ("linux", "x86_64") => "yt-dlp_linux",
            _ => "yt-dlp",
        };
        // Resolve one release tag so the binary and its checksums come from the same release.
        // shortcut: checksums only, not the GPG signature of SHA2-256SUMS; verify it when a trusted key is bundled.
        let tag = latest_ytdlp_tag().await?;
        let base = format!("https://github.com/yt-dlp/yt-dlp/releases/download/{tag}");
        let sums = download_bytes(state, tool, &http, &format!("{base}/SHA2-256SUMS"), (0, 5))
            .await
            .context("Downloading the yt-dlp checksums failed")?;
        let expected = checksum_for(&String::from_utf8_lossy(&sums), asset)
            .map(str::to_owned)
            .with_context(|| format!("No checksum published for {asset}"))?;
        let bytes = download_bytes(state, tool, &http, &format!("{base}/{asset}"), (5, 100))
            .await
            .context("Downloading the official yt-dlp release failed")?;
        anyhow::ensure!(!state.0.stop.is_cancelled(), "Local API is shutting down");
        let staged = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            verify_sha256(&bytes, &expected).context("yt-dlp download rejected")?;
            stage_executable(&bin, bytes.as_slice())
        })
        .await??;
        // No await while the DB guard is held: job admission waits on it, so the swap cannot race a start.
        let db = state.db();
        if defer_if_busy && ytdlp_busy(state, &db) {
            return Ok(());
        }
        staged.persist(state.0.config.data_dir.join("bin").canonicalize()?.join(filename("yt-dlp")))?;
        drop(db);
    } else if tool == "deno" {
        let (asset, digest) = deno_release_asset(env::consts::OS, env::consts::ARCH).with_context(|| {
            format!(
                "Automatic deno installation is not available for {} {}; install deno on PATH",
                env::consts::OS,
                env::consts::ARCH
            )
        })?;
        let bytes = download_bytes(
            state,
            tool,
            &http,
            &format!("https://github.com/denoland/deno/releases/download/v{DENO_VERSION}/{asset}"),
            (0, 100),
        )
        .await
        .context("Downloading the official deno release failed")?;
        anyhow::ensure!(!state.0.stop.is_cancelled(), "Local API is shutting down");
        let target = filename("deno");
        tokio::task::spawn_blocking(move || {
            verify_sha256(&bytes, digest).context("deno download rejected")?;
            extract_zip_executables(&bytes, &[&target], &bin)
        })
        .await??;
    } else {
        match ffmpeg_download_plan(env::consts::OS, env::consts::ARCH) {
            Some(FfmpegDownloadPlan::Separate([ffmpeg, ffprobe])) => {
                for (binary, url, range, targets) in [
                    ("ffmpeg", ffmpeg, (0, 50), &["ffmpeg"][..]),
                    ("ffprobe", ffprobe, (50, 100), &["ffprobe"][..]),
                ] {
                    if force || find_tool(dir, binary).is_none() {
                        download_archive(state, &http, &url, range, targets, &bin).await?;
                    }
                }
            }
            Some(FfmpegDownloadPlan::Bundle([primary, fallback])) => {
                let targets = &["ffmpeg.exe", "ffprobe.exe"];
                if let Err(primary_err) = download_archive(state, &http, primary, (0, 100), targets, &bin).await {
                    anyhow::ensure!(!state.0.stop.is_cancelled(), "Local API is shutting down");
                    download_archive(state, &http, fallback, (0, 100), targets, &bin)
                        .await
                        .with_context(|| format!("Primary download failed: {primary_err:#}; fallback also failed"))?;
                }
            }
            None => bail!("Automatic FFmpeg installation is not available for this platform; install ffmpeg and ffprobe on PATH"),
        }
    }
    anyhow::ensure!(
        force || satisfied(state, tool).await,
        "Tool is still unavailable; check executable paths and environment overrides"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zip_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        for &(name, bytes) in entries {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn extracts_nested_windows_and_flat_macos_executables() {
        let windows = zip_bytes(&[
            ("ffmpeg-9.1-essentials_build/bin/ffmpeg.exe", b"encoder"),
            ("ffmpeg-9.1-essentials_build\\bin\\ffprobe.exe", b"probe"),
        ]);
        let macos = zip_bytes(&[("ffmpeg", b"flat")]);
        let dir = tempfile::tempdir().unwrap();
        extract_zip_executables(&windows, &["ffmpeg.exe", "ffprobe.exe"], dir.path()).unwrap();
        extract_zip_executables(&macos, &["ffmpeg"], dir.path()).unwrap();
        for (file, bytes) in [
            ("ffmpeg.exe", &b"encoder"[..]),
            ("ffprobe.exe", &b"probe"[..]),
            ("ffmpeg", &b"flat"[..]),
        ] {
            let path = dir.path().join(file);
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
            assert!(executable(&path));
        }
    }

    #[test]
    fn rejects_missing_or_empty_archive_targets_without_installing() {
        let dir = tempfile::tempdir().unwrap();
        for entries in [
            vec![("ffmpeg", &b"encoder"[..])],
            vec![("ffmpeg", &b"encoder"[..]), ("ffprobe", &b""[..])],
        ] {
            assert!(extract_zip_executables(
                &zip_bytes(&entries),
                &["ffmpeg", "ffprobe"],
                dir.path()
            )
            .is_err());
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        }
    }

    #[test]
    fn parses_versions() {
        assert_eq!(
            parse_ffmpeg_version("ffmpeg version 9.1-https://www.martin-riedl.de ..."),
            Some("9.1")
        );
        assert_eq!(
            parse_ffmpeg_version("ffmpeg version 7.1.1 Copyright ..."),
            Some("7.1.1")
        );
        assert_eq!(parse_ffmpeg_version("unknown"), None);
        assert_eq!(parse_ytdlp_version("2026.11.18\n"), Some("2026.11.18"));
        assert_eq!(parse_ytdlp_version("\n"), None);
        assert_eq!(
            parse_deno_version("deno 2.9.9 (stable, release, aarch64-apple-darwin)\nv8 15.8.62"),
            Some("deno 2.9.9")
        );
        assert_eq!(parse_deno_version("deno\n"), None);
    }

    #[test]
    fn maps_deno_release_assets_for_desktop_platforms() {
        for (os, arch, asset) in [
            ("macos", "aarch64", "deno-aarch64-apple-darwin.zip"),
            ("macos", "x86_64", "deno-x86_64-apple-darwin.zip"),
            ("windows", "x86_64", "deno-x86_64-pc-windows-msvc.zip"),
            ("windows", "aarch64", "deno-aarch64-pc-windows-msvc.zip"),
            ("linux", "x86_64", "deno-x86_64-unknown-linux-gnu.zip"),
        ] {
            let (name, digest) = deno_release_asset(os, arch).unwrap();
            assert_eq!(name, asset);
            assert_eq!(digest.len(), 64);
        }
        assert_eq!(deno_release_asset("windows", "x86"), None);
    }

    #[test]
    fn verifies_checksums_and_deno_versions() {
        let digest = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        verify_sha256(b"hello", digest).unwrap();
        assert!(verify_sha256(b"hellO", digest).is_err());
        let sums = format!("{digest}  yt-dlp_macos\nabc  yt-dlp_macos.zip\n");
        assert_eq!(checksum_for(&sums, "yt-dlp_macos"), Some(digest));
        assert_eq!(checksum_for(&sums, "yt-dlp_linux"), None);
        assert_eq!(
            parse_release_tag("https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.12"),
            Some("2026.12.12")
        );
        assert_eq!(parse_release_tag("https://example.com/x"), None);
        assert_eq!(parse_release_tag("/yt-dlp/yt-dlp/releases/tag/../evil"), None);
        assert!(deno_supported("deno 2.9.9"));
        assert!(deno_supported("deno 2.3.0"));
        assert!(!deno_supported("deno 2.2.12"));
        assert!(!deno_supported("deno 1.46.3"));
        assert!(!deno_supported("garbage"));
    }

    #[cfg(unix)]
    #[test]
    fn refreshes_only_a_stale_managed_yt_dlp() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let yt_dlp = dir.path().join("bin/yt-dlp");
        std::fs::create_dir_all(yt_dlp.parent().unwrap()).unwrap();
        assert!(!managed_and_older(dir.path(), "yt-dlp", YT_DLP_MAX_AGE));
        let zip = zip_bytes(&[("deno", b"runtime")]);
        extract_zip_executables(&zip, &["deno"], yt_dlp.parent().unwrap()).unwrap();
        assert!(executable(&yt_dlp.parent().unwrap().join("deno")));
        std::fs::write(&yt_dlp, b"#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&yt_dlp, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!managed_and_older(dir.path(), "yt-dlp", YT_DLP_MAX_AGE));
        std::fs::OpenOptions::new()
            .write(true)
            .open(&yt_dlp)
            .unwrap()
            .set_modified(
                SystemTime::now() - YT_DLP_MAX_AGE - Duration::from_secs(60 * 60),
            )
            .unwrap();
        assert!(managed_and_older(dir.path(), "yt-dlp", YT_DLP_MAX_AGE));
    }

    #[test]
    fn plans_platform_downloads() {
        for (os, arch, prefix) in [
            ("macos", "aarch64", "macos/arm64"),
            ("macos", "x86_64", "macos/amd64"),
            ("linux", "aarch64", "linux/arm64"),
            ("linux", "x86_64", "linux/amd64"),
        ] {
            assert_eq!(ffmpeg_download_plan(os, arch), Some(FfmpegDownloadPlan::Separate([
                format!("https://ffmpeg.martin-riedl.de/redirect/latest/{prefix}/release/ffmpeg.zip"),
                format!("https://ffmpeg.martin-riedl.de/redirect/latest/{prefix}/release/ffprobe.zip"),
            ])));
        }
        for arch in ["x86_64", "aarch64"] {
            assert_eq!(ffmpeg_download_plan("windows", arch), Some(FfmpegDownloadPlan::Bundle([
                "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
                "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
            ])));
        }
    }

    #[test]
    fn accepts_boolean_and_numeric_force_queries() {
        for (query, expected) in [
            ("", false),
            ("?force=false", false),
            ("?force=0", false),
            ("?force=true", true),
            ("?force=1", true),
        ] {
            let uri = format!("/download{query}").parse().unwrap();
            assert_eq!(
                axum::extract::Query::<DownloadQuery>::try_from_uri(&uri)
                    .unwrap()
                    .force,
                expected
            );
        }
    }
}
