use anyhow::{anyhow, bail, Context, Result};
use serde_json::Value;
use std::{
    env,
    path::{Path, PathBuf},
    process::{ExitStatus, Output, Stdio},
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command, sync::RwLock};
use tokio_util::sync::CancellationToken;

static YTDLP_BINARY: RwLock<()> = RwLock::const_new(());

/// Nonblocking publication guard for installers of the managed yt-dlp.
pub fn try_lock_ytdlp_for_publish() -> Option<tokio::sync::RwLockWriteGuard<'static, ()>> {
    YTDLP_BINARY.try_write().ok()
}

pub async fn run_ytdlp(
    mut cmd: Command,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<Output> {
    let cancel = cancel.child_token();
    // Keep the guard in the child-owning task if the caller drops its future.
    let _cancel_on_drop = cancel.clone().drop_guard();
    tokio::spawn(async move {
        let _guard = tokio::select! {
            biased;
            _ = cancel.cancelled() => bail!("job cancelled"),
            guard = YTDLP_BINARY.read() => guard,
        };
        run(&mut cmd, timeout, &cancel).await
    })
    .await?
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolPaths {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
    pub ytdlp: PathBuf,
}
impl ToolPaths {
    pub fn for_merge(data_dir: &Path) -> Result<Self> {
        Ok(Self {
            ffmpeg: resolve_tool(data_dir, "ffmpeg", "FFMPEG_BIN")?,
            ffprobe: resolve_tool(data_dir, "ffprobe", "FFPROBE_BIN")?,
            ytdlp: PathBuf::new(),
        })
    }

    pub fn resolve(data_dir: impl AsRef<Path>) -> Result<Self> {
        let d = data_dir.as_ref();
        let mut tools = Self::for_merge(d)?;
        tools.ytdlp = resolve_tool(d, "yt-dlp", "YTDLP_BIN")?;
        Ok(tools)
    }
}
fn executable(p: &Path) -> bool {
    let Ok(meta) = p.metadata() else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}
fn resolve_tool(data_dir: &Path, tool: &str, override_env: &str) -> Result<PathBuf> {
    let search: Vec<_> = env::var_os("PATH")
        .map(|v| env::split_paths(&v).collect())
        .unwrap_or_default();
    let find =
        |name: &Path, dirs: &[PathBuf]| dirs.iter().map(|d| d.join(name)).find(|p| executable(p));
    if let Some(value) = env::var_os(override_env).filter(|p| !p.is_empty()) {
        let path = PathBuf::from(value);
        if executable(&path) {
            return Ok(path.canonicalize()?);
        }
        if path.components().count() == 1 {
            if let Some(p) = find(&path, &search) {
                return Ok(p.canonicalize()?);
            }
        }
        bail!(
            "{override_env} does not point to an executable: {}",
            path.display()
        );
    }
    let name = if cfg!(windows) {
        format!("{tool}.exe")
    } else {
        tool.to_owned()
    };
    let dirs: Vec<_> = std::iter::once(data_dir.join("bin"))
        .chain(search)
        .chain([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ])
        .collect();
    find(Path::new(&name), &dirs)
        .ok_or_else(|| {
            anyhow!(
                "Missing {tool}; install it in PATH or {}, or set {override_env}",
                data_dir.join("bin").display()
            )
        })?
        .canonicalize()
        .map_err(Into::into)
}
pub async fn ensure_tool_installed(data_dir: impl AsRef<Path>, tool: &str) -> Result<PathBuf> {
    let key = match tool {
        "ffmpeg" => "FFMPEG_BIN",
        "ffprobe" => "FFPROBE_BIN",
        "yt-dlp" => "YTDLP_BIN",
        _ => bail!("Unknown media tool: {tool}"),
    };
    let p = resolve_tool(data_dir.as_ref(), tool, key)?;
    let mut cmd = Command::new(&p);
    let cancel = CancellationToken::new();
    let timeout = Duration::from_secs(10);
    if tool == "yt-dlp" {
        cmd.arg("--version");
        run_ytdlp(cmd, timeout, &cancel).await?;
    } else {
        run(cmd.arg("-version"), timeout, &cancel).await?;
    }
    Ok(p)
}

#[cfg(target_os = "macos")]
const SYSTEM_CA_BUNDLES: &[&str] = &["/etc/ssl/cert.pem"];

#[cfg(all(unix, not(target_os = "macos")))]
const SYSTEM_CA_BUNDLES: &[&str] = &[
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem",
    "/etc/ssl/cert.pem",
];

#[cfg(unix)]
fn apply_system_ca_bundle(
    cmd: &mut Command,
    process_env: impl Fn(&'static str) -> Option<std::ffi::OsString>,
    bundles: &[&str],
) {
    for key in ["SSL_CERT_FILE", "SSL_CERT_DIR"] {
        if process_env(key).is_some_and(|value| !value.is_empty())
            || cmd
                .as_std()
                .get_envs()
                .any(|(name, value)| name == key && value.is_some_and(|value| !value.is_empty()))
        {
            return;
        }
    }
    if let Some(bundle) = bundles.iter().find(|path| Path::new(path).is_file()) {
        cmd.env("SSL_CERT_FILE", bundle);
    }
}

pub(crate) async fn run(
    cmd: &mut Command,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<Output> {
    let name = cmd.as_std().get_program().to_string_lossy().into_owned();
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        cmd.as_std_mut().process_group(0);
        apply_system_ca_bundle(cmd, env::var_os, SYSTEM_CA_BUNDLES);
    }
    cmd.kill_on_drop(true);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .with_context(|| format!("could not run {name}"))?;
    let pid = child.id();
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let result = {
        let wait = async {
            let (status, _, _) = tokio::try_join!(
                child.wait(),
                stdout.read_to_end(&mut out),
                stderr.read_to_end(&mut err),
            )?;
            Ok::<ExitStatus, std::io::Error>(status)
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            res = tokio::time::timeout(timeout, wait) => Some(res),
        }
    };
    if !matches!(result, Some(Ok(Ok(_)))) {
        terminate_process(pid).await;
        // Windows needs a direct kill. Reap the child before releasing the yt-dlp guard.
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
    let status = match result {
        None => bail!("job cancelled"),
        Some(Ok(status)) => status.with_context(|| format!("could not run {name}"))?,
        Some(Err(_)) => {
            let _ = tokio::time::timeout(Duration::from_secs(5), stderr.read_to_end(&mut err)).await;
            let stderr_tail = stderr_tail(&err);
            if stderr_tail.is_empty() {
                bail!("{name}: timed out after {}s", timeout.as_secs());
            }
            bail!(
                "{name}: timed out after {}s; stderr: {stderr_tail}",
                timeout.as_secs()
            );
        }
    };
    if !status.success() {
        let stderr = String::from_utf8_lossy(&err);
        bail!("{name} ({status}): {}", stderr.trim());
    }
    Ok(Output {
        status,
        stdout: out,
        stderr: err,
    })
}

pub(crate) fn allow_http_chunk(info: &Value) -> bool {
    let Some(protocols) = selected_protocols(info) else {
        return false;
    };
    !protocols.is_empty()
        && protocols
            .iter()
            .all(|protocol| protocol_progressive_http(protocol))
}

fn selected_protocols(info: &Value) -> Option<Vec<&str>> {
    if let Some(formats) = info.get("requested_formats").and_then(Value::as_array) {
        if !formats.is_empty() {
            let mut protocols = Vec::with_capacity(formats.len());
            for format in formats {
                protocols.push(format.get("protocol").and_then(Value::as_str)?);
            }
            return Some(protocols);
        }
    }
    Some(
        info.get("protocol")
            .and_then(Value::as_str)
            .into_iter()
            .collect(),
    )
}

fn protocol_parts(protocol: &str) -> Vec<String> {
    protocol
        .split('+')
        .map(|part| part.trim().to_ascii_lowercase())
        .filter(|part| !part.is_empty())
        .collect()
}

fn protocol_fragmented(protocol: &str) -> bool {
    let parts = protocol_parts(protocol);
    parts.is_empty()
        || parts.iter().any(|part| {
            part == "http_dash_segments"
                || part == "m3u8"
                || part == "m3u8_native"
                || part.contains("dash")
                || part.contains("m3u8")
        })
}

fn protocol_progressive_http(protocol: &str) -> bool {
    let parts = protocol_parts(protocol);
    !parts.is_empty()
        && !protocol_fragmented(protocol)
        && parts.iter().all(|part| part == "http" || part == "https")
}

/// Login-gated videos: `YTDLP_COOKIES_FILE` = Netscape cookies.txt exported from a logged-in browser.
pub(crate) fn apply_cookies(cmd: &mut Command) {
    if let Some(path) = env::var_os("YTDLP_COOKIES_FILE")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
    {
        apply_cookies_path(cmd, Some(&path));
    }
}

pub(crate) fn apply_cookies_path(cmd: &mut Command, cookies_file: Option<&Path>) {
    if let Some(path) = cookies_file.filter(|p| !p.as_os_str().is_empty()) {
        cmd.arg("--cookies").arg(path);
    }
}

/// `-f <selector> -j --skip-download`. Failure omits `--http-chunk-size` and does not fail the job.
pub(crate) async fn format_allows_http_chunk(
    ytdlp: &Path,
    format: &str,
    url: &str,
    cancel: &CancellationToken,
) -> Result<bool> {
    let cookies = env::var_os("YTDLP_COOKIES_FILE")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from);
    format_allows_http_chunk_with_cookies(ytdlp, format, url, cookies.as_deref(), cancel).await
}

pub(crate) async fn format_allows_http_chunk_with_cookies(
    ytdlp: &Path,
    format: &str,
    url: &str,
    cookies_file: Option<&Path>,
    cancel: &CancellationToken,
) -> Result<bool> {
    let mut cmd = Command::new(ytdlp);
    apply_cookies_path(&mut cmd, cookies_file);
    cmd.args([
        "-f",
        format,
        "-j",
        "--skip-download",
        "--no-playlist",
        "--no-warnings",
        "--",
        url,
    ]);
    match run_ytdlp(cmd, Duration::from_secs(20), cancel).await {
        Err(err) if err.to_string().contains("job cancelled") => Err(err),
        Err(_) => Ok(false),
        Ok(output) => match serde_json::from_slice::<Value>(&output.stdout) {
            Ok(info) => Ok(allow_http_chunk(&info)),
            Err(_) => Ok(false),
        },
    }
}

fn stderr_tail(stderr: &[u8]) -> String {
    const MAX: usize = 2000;
    let text = String::from_utf8_lossy(stderr);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.len() <= MAX {
        return trimmed.to_owned();
    }
    let mut start = trimmed.len().saturating_sub(MAX);
    while start < trimmed.len() && !trimmed.is_char_boundary(start) {
        start += 1;
    }
    trimmed[start..].to_owned()
}

#[cfg(unix)]
fn signal_process_group(pgid: i32, sig: i32) -> bool {
    if pgid <= 0 {
        return false;
    }
    // SAFETY: kill(2) with a known child process-group id from setpgid(0, 0).
    unsafe { libc::kill(-pgid, sig) == 0 }
}

async fn terminate_process(pid: Option<u32>) {
    let Some(pid) = pid else {
        return;
    };
    if pid == 0 {
        return;
    }
    #[cfg(unix)]
    {
        let pgid = pid as i32;
        if !signal_process_group(pgid, libc::SIGTERM) {
            // SAFETY: direct child pid when the process group is unavailable.
            unsafe {
                let _ = libc::kill(pgid, libc::SIGTERM);
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        if !signal_process_group(pgid, libc::SIGKILL) {
            unsafe {
                let _ = libc::kill(pgid, libc::SIGKILL);
            }
        }
    }
}

#[cfg(test)]
mod stderr_tail_tests {
    use super::stderr_tail;

    #[test]
    fn tail_does_not_panic_when_cut_lands_mid_utf8() {
        // Byte index len - MAX sits on the second byte of a 4-byte emoji.
        let payload = format!("{}{}{}", "a".repeat(1998), "🎬", "b".repeat(1998));
        assert_eq!(payload.len(), 4000);
        let tail = stderr_tail(payload.as_bytes());
        assert!(!tail.is_empty());
        assert!(tail.is_char_boundary(0));
        assert_eq!(tail.chars().next(), Some('b'));
    }
}

#[cfg(all(test, unix))]
mod terminate_tests {
    use super::*;
    use std::os::unix::process::CommandExt as _;

    #[tokio::test]
    async fn libc_process_group_kill_ends_sleep_child() {
        let mut cmd = Command::new("sleep");
        cmd.arg("120");
        cmd.as_std_mut().process_group(0);
        let mut child = cmd.spawn().expect("spawn sleep");
        let pid = child.id().expect("sleep pid");
        terminate_process(Some(pid)).await;
        let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .expect("sleep should exit after group kill")
            .expect("wait sleep");
        assert!(!status.success());
    }

    #[tokio::test]
    async fn ytdlp_blocks_publication_until_cancelled_child_exits() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo $$ > \"$1\"; exec sleep 60", "yt-dlp"])
            .arg(&pid_file);
        let run = tokio::spawn(async move {
            run_ytdlp(cmd, Duration::from_secs(60), &CancellationToken::new()).await
        });
        let pid: i32 = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Ok(pid) = std::fs::read_to_string(&pid_file) {
                    if let Ok(pid) = pid.trim().parse() {
                        break pid;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(try_lock_ytdlp_for_publish().is_none());
        run.abort();
        assert!(run.await.unwrap_err().is_cancelled());
        let _publish = tokio::time::timeout(Duration::from_secs(15), YTDLP_BINARY.write())
            .await
            .unwrap();
        // SAFETY: Signal 0 checks whether the known child PID is still present.
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH)
        );
    }
}
pub(crate) fn ffmpeg(program: &Path) -> Command {
    ffmpeg_threaded(program, Some(1))
}
/// `None` lets FFmpeg size filter threads to the host; `Some(n)` caps them (RAM-bound hosts).
pub(crate) fn ffmpeg_threaded(program: &Path, filter_threads: Option<u32>) -> Command {
    let mut c = Command::new(program);
    c.args(["-y", "-hide_banner", "-loglevel", "error", "-nostdin"]);
    if let Some(n) = filter_threads.filter(|n| *n > 0) {
        let n = n.to_string();
        c.args(["-filter_threads", &n, "-filter_complex_threads", &n]);
    }
    c
}
/// `FFMPEG_FILTER_THREADS`: unset/invalid keeps `default`, `0`/`auto` means FFmpeg auto, `N` caps at N.
pub fn filter_threads_from_env(default: Option<u32>) -> Option<u32> {
    parse_filter_threads(env::var("FFMPEG_FILTER_THREADS").ok().as_deref(), default)
}
fn parse_filter_threads(value: Option<&str>, default: Option<u32>) -> Option<u32> {
    match value.map(str::trim) {
        Some(v) if v == "0" || v.eq_ignore_ascii_case("auto") => None,
        Some(v) => v.parse::<u32>().ok().map_or(default, Some),
        None => default,
    }
}
/// Temporary files that are decoded again right away: speed over size.
pub(crate) fn video_encoder_intermediate(cmd: &mut Command) {
    cmd.args([
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "ultrafast",
        "-crf",
        "18",
    ]);
}
pub(crate) fn video_encoder(cmd: &mut Command, encoder: &str, crf: &str) {
    cmd.args(["-c:v", encoder, "-pix_fmt", "yuv420p"]);
    if encoder == "libx264" {
        cmd.args(["-preset", "veryfast", "-crf", crf]);
    } else if encoder == "h264_videotoolbox" {
        cmd.args(["-b:v", "6M", "-allow_sw", "1"]);
    }
}
/// H.264 stream parameters a short segment must match to be stream-copy concatenated.
/// `headers` is the avcC hash: equal hashes mean one SPS/PPS decodes both files.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CopyableVideo {
    pub width: u32,
    pub height: u32,
    pub profile: Option<String>,
    pub frame_rate: String,
    pub timescale: u32,
    pub color: Vec<(&'static str, String)>,
    pub headers: String,
}
/// `None` when the clip is not CFR yuv420p H.264 with square pixels, so callers re-encode.
pub(crate) async fn probe_copyable_video(
    program: &Path,
    path: &Path,
    cancel: &CancellationToken,
) -> Result<Option<CopyableVideo>> {
    let output = run(
        Command::new(program)
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_data_hash",
                "md5",
                "-show_entries",
                "stream=codec_name,profile,pix_fmt,width,height,time_base,r_frame_rate,avg_frame_rate,sample_aspect_ratio,color_range,color_space,color_transfer,color_primaries,extradata_hash",
                "-of",
                "json",
            ])
            .arg(path),
        Duration::from_secs(20),
        cancel,
    )
    .await?;
    let info: Value = serde_json::from_slice(&output.stdout)?;
    Ok(copyable_video(&info["streams"][0]))
}
fn copyable_video(v: &Value) -> Option<CopyableVideo> {
    let rate = |key: &str| {
        let (a, b) = v[key].as_str()?.split_once('/')?;
        let (a, b) = (a.parse::<f64>().ok()?, b.parse::<f64>().ok()?);
        (b > 0.).then(|| a / b).filter(|n| (1. ..=240.).contains(n))
    };
    let (r, avg) = (rate("r_frame_rate")?, rate("avg_frame_rate")?);
    let timescale = v["time_base"]
        .as_str()?
        .strip_prefix("1/")?
        .parse::<u32>()
        .ok()
        .filter(|n| *n > 0)?;
    let sar = v["sample_aspect_ratio"].as_str().unwrap_or("1:1");
    let dim = |key: &str| {
        v[key]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| *n > 0)
    };
    (v["codec_name"] == "h264"
        && v["pix_fmt"] == "yuv420p"
        && (avg - r).abs() / r < 0.01
        && matches!(sar, "1:1" | "0:1"))
    .then(|| {
        Some(CopyableVideo {
            width: dim("width")?,
            height: dim("height")?,
            profile: v["profile"]
                .as_str()
                .and_then(|p| match p {
                    "Constrained Baseline" | "Baseline" => Some("baseline"),
                    "Main" => Some("main"),
                    "High" => Some("high"),
                    _ => None,
                })
                .map(Into::into),
            frame_rate: v["r_frame_rate"].as_str()?.to_owned(),
            timescale,
            color: [
                ("-color_range", "color_range"),
                ("-colorspace", "color_space"),
                ("-color_trc", "color_transfer"),
                ("-color_primaries", "color_primaries"),
            ]
            .into_iter()
            .filter_map(|(flag, key)| Some((flag, v[key].as_str()?.to_owned())))
            .filter(|(_, value)| value != "unknown")
            .collect(),
            headers: v["extradata_hash"].as_str()?.to_owned(),
        })
    })
    .flatten()
}
/// Encode settings for a short segment that will be stream-copied next to `target`.
/// CRF 23 matches `render_window`: x264 writes the CRF into the PPS.
pub(crate) fn video_encoder_matching(cmd: &mut Command, encoder: &str, target: &CopyableVideo) {
    video_encoder(cmd, encoder, "23");
    if let Some(profile) = &target.profile {
        cmd.args(["-profile:v", profile]);
    }
    for (flag, value) in &target.color {
        cmd.args([*flag, value.as_str()]);
    }
    cmd.args(["-r", &target.frame_rate])
        .args(["-video_track_timescale", &target.timescale.to_string()]);
}
/// Joins header-identical H.264 files with `-c:v copy`. `audio` adds inputs
/// (from index 1) and returns a graph ending in `[a]`; the result is probed
/// against `expect` = (width, height, duration) so callers can fall back to a re-encode.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn concat_video_copy(
    program: &Path,
    ffprobe: &Path,
    files: &[&Path],
    audio: impl FnOnce(&mut Command) -> String,
    audio_bitrate: &str,
    expect: (u32, u32, f64),
    out: &Path,
    filter_threads: Option<u32>,
    cancel: &CancellationToken,
) -> Result<()> {
    let mut list = String::from("ffconcat version 1.0\n");
    for file in files {
        // Same Windows normalization as `pipeline::escape_filter_option`;
        // a line break would end the ffconcat directive early.
        let file = file.canonicalize()?.to_string_lossy().into_owned();
        let file = if cfg!(windows) {
            file.replace('\\', "/")
        } else {
            file
        };
        let file = file.strip_prefix("//?/").unwrap_or(&file);
        if file.contains(['\r', '\n']) {
            bail!("concat input path contains a line break: {file:?}");
        }
        list.push_str(&format!("file '{}'\n", file.replace('\'', r"'\''")));
    }
    let dir = out
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let list_file = tempfile::Builder::new()
        .prefix(".concat-")
        .suffix(".ffconcat")
        .tempfile_in(dir)?;
    std::fs::write(list_file.path(), list)?;
    let mut cmd = ffmpeg_threaded(program, filter_threads);
    cmd.args(["-f", "concat", "-safe", "0", "-i"])
        .arg(list_file.path());
    let graph = audio(&mut cmd);
    cmd.args([
        "-filter_complex",
        &graph,
        "-map",
        "0:v:0",
        "-map",
        "[a]",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        audio_bitrate,
        "-movflags",
        "+faststart",
        "-sn",
        "-f",
        "mp4",
    ])
    .arg(out);
    run(&mut cmd, Duration::from_secs(300), cancel).await?;
    let got = probe_media_cancel(ffprobe, out, cancel).await?;
    let (w, h, duration) = expect;
    if !got.has_audio || (got.width, got.height) != (w, h) || (got.duration - duration).abs() > 0.15
    {
        bail!("stream copy produced {got:?}, expected {w}x{h} for {duration:.3}s");
    }
    Ok(())
}
pub(crate) fn silence(cmd: &mut Command, duration: f64) {
    cmd.args([
        "-f",
        "lavfi",
        "-t",
        &format!("{duration:.3}"),
        "-i",
        "anullsrc=r=44100:cl=stereo",
    ]);
}
pub(crate) fn audio_filter(src: &str, dst: &str, dur: f64, fade: &str) -> String {
    format!("[{src}]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,{fade}apad=whole_dur={dur:.3},atrim=end={dur:.3},asetpts=PTS-STARTPTS[{dst}]")
}
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MediaInfo {
    pub width: u32,
    pub height: u32,
    pub display_width: u32,
    pub display_height: u32,
    pub fps: f64,
    pub duration: f64,
    pub has_audio: bool,
}

/// Computes canonical even square-pixel presentation dimensions matching FFmpeg's
/// auto-rotation followed by `scale=w='max(2,2*floor(iw*sar/2))':h='max(2,2*floor(ih/2))'`.
pub(crate) fn canonical_display_dimensions(
    coded_w: u32,
    coded_h: u32,
    sar_num: f64,
    sar_den: f64,
    rotation_deg: i32,
) -> (u32, u32) {
    let swapped = rotation_deg.rem_euclid(180) == 90;
    let (rot_w, rot_h) = if swapped {
        (coded_h as f64, coded_w as f64)
    } else {
        (coded_w as f64, coded_h as f64)
    };
    let sar = if sar_num > 0.0 && sar_den > 0.0 {
        if swapped {
            sar_den / sar_num
        } else {
            sar_num / sar_den
        }
    } else {
        1.0
    };
    let dw = (((rot_w * sar) / 2.0).floor() * 2.0).max(2.0) as u32;
    let dh = ((rot_h / 2.0).floor() * 2.0).max(2.0) as u32;
    (dw, dh)
}

fn parse_sar(raw: Option<&str>) -> (f64, f64) {
    let Some(s) = raw else { return (1.0, 1.0) };
    let Some((a, b)) = s.split_once(':') else {
        return (1.0, 1.0);
    };
    match (a.parse::<f64>(), b.parse::<f64>()) {
        (Ok(n), Ok(d)) if n > 0.0 && d > 0.0 => (n, d),
        _ => (1.0, 1.0),
    }
}

fn parse_rotation(video: &Value) -> i32 {
    if let Some(r) = video["tags"]["rotate"]
        .as_str()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .or_else(|| video["tags"]["rotate"].as_f64())
    {
        return r.round() as i32;
    }
    if let Some(list) = video["side_data_list"].as_array() {
        for item in list {
            if let Some(r) = item["rotation"]
                .as_f64()
                .or_else(|| item["rotation"].as_str().and_then(|s| s.trim().parse::<f64>().ok()))
            {
                return r.round() as i32;
            }
        }
    }
    0
}
pub async fn probe_media(program: impl AsRef<Path>, path: impl AsRef<Path>) -> Result<MediaInfo> {
    probe_media_cancel(program.as_ref(), path.as_ref(), &CancellationToken::new()).await
}
pub(crate) async fn probe_media_cancel(
    program: &Path,
    path: &Path,
    cancel: &CancellationToken,
) -> Result<MediaInfo> {
    probe_media_with_headers(program, path, None, cancel).await
}
pub(crate) async fn probe_media_with_headers(
    program: &Path,
    path: &Path,
    http_headers: Option<&str>,
    cancel: &CancellationToken,
) -> Result<MediaInfo> {
    let mut cmd = Command::new(program);
    cmd.args([
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate,duration:stream_tags=rotate:stream_side_data=rotation:format=duration",
        "-of",
        "json",
    ]);
    if let Some(headers) = http_headers.filter(|h| !h.is_empty()) {
        cmd.args(["-protocol_whitelist", "http,https,tcp,tls", "-headers", headers]);
    }
    cmd.arg(path);
    let output = run(&mut cmd, Duration::from_secs(20), cancel).await?;
    let info: Value = serde_json::from_slice(&output.stdout)?;
    let streams = info["streams"]
        .as_array()
        .ok_or_else(|| anyhow!("tanpa stream video"))?;
    let video = streams
        .iter()
        .find(|s| s["codec_type"] == "video")
        .ok_or_else(|| anyhow!("tanpa stream video"))?;
    let duration = crate::models::number(&video["duration"])
        .filter(|n| *n > 0.)
        .or_else(|| crate::models::number(&info["format"]["duration"]).filter(|n| *n > 0.))
        .ok_or_else(|| anyhow!("durasi tidak terbaca"))?;
    let dimension = |key: &str| {
        video[key]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| *n > 0)
            .ok_or_else(|| anyhow!("dimensi tidak terbaca"))
    };
    let rate = |key: &str| {
        let s = video[key].as_str()?;
        let f = |s: &str| s.parse::<f64>().ok();
        let n = if let Some((a, b)) = s.split_once('/') {
            f(a)? / f(b)?
        } else {
            f(s)?
        };
        (1. ..=240.).contains(&n).then_some(n)
    };
    let width = dimension("width")?;
    let height = dimension("height")?;
    let (sar_num, sar_den) = parse_sar(video["sample_aspect_ratio"].as_str());
    let rotation = parse_rotation(video);
    let (display_width, display_height) =
        canonical_display_dimensions(width, height, sar_num, sar_den, rotation);
    Ok(MediaInfo {
        width,
        height,
        display_width,
        display_height,
        fps: rate("avg_frame_rate")
            .or_else(|| rate("r_frame_rate"))
            .unwrap_or(30.),
        duration,
        has_audio: streams.iter().any(|s| s["codec_type"] == "audio"),
    })
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct ProbedMediaTiming {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub video_time_base: (u32, u32),
    pub first_video_pts: i64,
    pub end_video_pts: i64,
    pub nominal_video_step_pts: i64,
    pub format_start_us: i64,
    pub has_audio: bool,
    pub audio_bounds_sec: Option<(f64, f64)>,
}

fn parse_rational_u32(raw: &str) -> Option<(u32, u32)> {
    let (num, den) = raw.trim().split_once('/')?;
    let num = num.parse::<u32>().ok().filter(|n| *n > 0)?;
    let den = den.parse::<u32>().ok().filter(|n| *n > 0)?;
    Some((num, den))
}

fn supported_timing_container(format_name: Option<&str>) -> bool {
    let Some(name) = format_name else {
        return false;
    };
    name.split(',').map(str::trim).any(|token| {
        matches!(
            token.to_ascii_lowercase().as_str(),
            "mp4" | "mov" | "matroska" | "webm"
        )
    })
}

fn verify_packet_timeline(
    mut pkts: Vec<(i64, i64)>,
    tb: (u32, u32),
    default_step_pts: i64,
    strict_unique: bool,
) -> Option<(i64, i64, i64)> {
    if pkts.is_empty() {
        return None;
    }
    pkts.sort_by_key(|p| p.0);
    let mut deltas = Vec::with_capacity(pkts.len().saturating_sub(1));
    for pair in pkts.windows(2) {
        let step = pair[1].0.checked_sub(pair[0].0)?;
        if (strict_unique && step <= 0) || (!strict_unique && step < 0) {
            return None;
        }
        if step > 0 {
            deltas.push(step);
        }
    }
    deltas.sort_unstable();
    let nominal_step = deltas
        .get(deltas.len() / 2)
        .copied()
        .unwrap_or_else(|| default_step_pts.max(1))
        .max(1);
    let ticks_per_sec = (f64::from(tb.1) / f64::from(tb.0)).round() as i64;
    let max_unexplained_gap = (ticks_per_sec / 2).max(nominal_step.saturating_mul(4));
    let max_raw_step = (ticks_per_sec.saturating_mul(2)).max(nominal_step.saturating_mul(16));
    for pair in pkts.windows(2) {
        let step = pair[1].0 - pair[0].0;
        if step > max_raw_step {
            return None;
        }
        let expected_dur = if pair[0].1 > 0 {
            pair[0].1
        } else {
            nominal_step
        };
        let expected_next = pair[0].0.checked_add(expected_dur)?;
        if (pair[1].0 - expected_next).abs() > max_unexplained_gap {
            return None;
        }
    }
    let first_pts = pkts[0].0;
    let (last_pts, last_dur) = pkts[pkts.len() - 1];
    let tail = if last_dur > 0 { last_dur } else { nominal_step };
    let end_pts = last_pts.checked_add(tail.max(1))?;
    if end_pts <= first_pts {
        return None;
    }
    Some((first_pts, end_pts, nominal_step))
}

pub(crate) async fn probe_media_timing_cancel(
    program: &Path,
    path: &Path,
    cancel: &CancellationToken,
) -> Result<Option<ProbedMediaTiming>> {
    if cancel.is_cancelled() {
        bail!("job cancelled");
    }
    let header_out = match run(
        Command::new(program)
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=index,codec_type,width,height,time_base,avg_frame_rate,r_frame_rate:format=format_name,start_time",
                "-of",
                "json",
            ])
            .arg(path),
        Duration::from_secs(20),
        cancel,
    )
    .await
    {
        Ok(out) => out,
        Err(err) if cancel.is_cancelled() || err.to_string().contains("job cancelled") => {
            bail!("job cancelled")
        }
        Err(_) => return Ok(None),
    };
    let Ok(info) = serde_json::from_slice::<Value>(&header_out.stdout) else {
        return Ok(None);
    };
    if !supported_timing_container(info["format"]["format_name"].as_str()) {
        return Ok(None);
    }
    let Some(streams) = info["streams"].as_array() else {
        return Ok(None);
    };
    let Some(video) = streams.iter().find(|s| s["codec_type"] == "video") else {
        return Ok(None);
    };
    let dim = |key: &str| {
        video[key]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| *n > 0)
    };
    let (Some(width), Some(height)) = (dim("width"), dim("height")) else {
        return Ok(None);
    };
    let Some(v_idx) = video["index"].as_u64() else {
        return Ok(None);
    };
    let Some(video_tb) = video["time_base"].as_str().and_then(parse_rational_u32) else {
        return Ok(None);
    };
    let rate = |key: &str| {
        let s = video[key].as_str()?;
        let n = if let Some((a, b)) = s.split_once('/') {
            a.parse::<f64>().ok()? / b.parse::<f64>().ok()?
        } else {
            s.parse::<f64>().ok()?
        };
        (1. ..=240.).contains(&n).then_some(n)
    };
    let fps = rate("avg_frame_rate")
        .or_else(|| rate("r_frame_rate"))
        .unwrap_or(30.);
    let audio_stream = streams.iter().find(|s| s["codec_type"] == "audio");
    let audio_spec = match audio_stream {
        Some(a) => {
            let Some(idx) = a["index"].as_u64() else {
                return Ok(None);
            };
            let Some(tb) = a["time_base"].as_str().and_then(parse_rational_u32) else {
                return Ok(None);
            };
            Some((idx, tb))
        }
        None => None,
    };

    let pkt_out = match run(
        Command::new(program)
            .args([
                "-v",
                "error",
                "-show_entries",
                "packet=codec_type,stream_index,pts,duration,flags",
                "-of",
                "csv=p=0",
            ])
            .arg(path),
        Duration::from_secs(30),
        cancel,
    )
    .await
    {
        Ok(out) => out,
        Err(err) if cancel.is_cancelled() || err.to_string().contains("job cancelled") => {
            bail!("job cancelled")
        }
        Err(_) => return Ok(None),
    };

    let mut v_pkts = Vec::new();
    let mut a_pkts = Vec::new();
    let pkt_text = String::from_utf8_lossy(&pkt_out.stdout);
    for raw_line in pkt_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split(',');
        let (Some(_kind), Some(idx_s), Some(pts_s), Some(dur_s), Some(flags)) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            return Ok(None);
        };
        if flags.contains('D') {
            continue;
        }
        let Ok(idx) = idx_s.trim().parse::<u64>() else {
            return Ok(None);
        };
        if idx == v_idx {
            let Ok(pts) = pts_s.trim().parse::<i64>() else {
                return Ok(None);
            };
            let dur = dur_s.trim().parse::<i64>().unwrap_or(0).max(0);
            v_pkts.push((pts, dur));
        } else if let Some((a_idx, _)) = audio_spec {
            if idx == a_idx {
                let Ok(pts) = pts_s.trim().parse::<i64>() else {
                    return Ok(None);
                };
                let dur = dur_s.trim().parse::<i64>().unwrap_or(0).max(0);
                a_pkts.push((pts, dur));
            }
        }
    }

    let default_v_step =
        ((f64::from(video_tb.1) / (f64::from(video_tb.0) * fps)).round() as i64).max(1);
    let Some((first_video_pts, end_video_pts, nominal_video_step_pts)) =
        verify_packet_timeline(v_pkts, video_tb, default_v_step, true)
    else {
        return Ok(None);
    };

    let audio_bounds_sec = if let Some((_, a_tb)) = audio_spec {
        let default_a_step =
            ((f64::from(a_tb.1) * 0.023 / f64::from(a_tb.0)).round() as i64).max(1);
        let Some((first_a, end_a, _)) = verify_packet_timeline(a_pkts, a_tb, default_a_step, false)
        else {
            return Ok(None);
        };
        let scale = f64::from(a_tb.0) / f64::from(a_tb.1);
        Some((first_a as f64 * scale, end_a as f64 * scale))
    } else {
        None
    };

    let v_scale = f64::from(video_tb.0) / f64::from(video_tb.1);
    let min_stream_sec = (first_video_pts as f64 * v_scale)
        .min(audio_bounds_sec.map_or(f64::INFINITY, |(a_start, _)| a_start));
    let fmt_start_sec = crate::models::number(&info["format"]["start_time"])
        .filter(|n| n.is_finite())
        .unwrap_or(min_stream_sec);
    let format_start_us = (fmt_start_sec * 1_000_000.0).round() as i64;

    Ok(Some(ProbedMediaTiming {
        width,
        height,
        fps,
        video_time_base: video_tb,
        first_video_pts,
        end_video_pts,
        nominal_video_step_pts,
        format_start_us,
        has_audio: audio_spec.is_some(),
        audio_bounds_sec,
    }))
}

#[cfg(test)]
mod tests {
    use super::allow_http_chunk;
    use serde_json::json;

    fn args(cmd: &super::Command) -> Vec<String> {
        cmd.as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn filter_threads_flags_follow_the_setting() {
        let p = std::path::Path::new("ffmpeg");
        let auto = args(&super::ffmpeg_threaded(p, None));
        assert!(!auto.iter().any(|a| a.contains("filter")));
        assert_eq!(auto, args(&super::ffmpeg_threaded(p, Some(0))));
        let one = args(&super::ffmpeg(p)).join(" ");
        assert!(one.ends_with("-filter_threads 1 -filter_complex_threads 1"));
        let four = args(&super::ffmpeg_threaded(p, Some(4))).join(" ");
        assert!(four.ends_with("-filter_threads 4 -filter_complex_threads 4"));
    }

    #[test]
    fn filter_threads_env_parsing() {
        use super::parse_filter_threads as parse;
        assert_eq!(parse(None, Some(1)), Some(1));
        assert_eq!(parse(None, None), None);
        assert_eq!(parse(Some("0"), Some(1)), None);
        assert_eq!(parse(Some(" Auto "), Some(1)), None);
        assert_eq!(parse(Some("4"), None), Some(4));
        assert_eq!(parse(Some("lots"), Some(1)), Some(1));
        assert_eq!(parse(Some("-2"), None), None);
    }

    #[test]
    fn copyable_video_requires_cfr_h264_yuv420p() {
        let ok = json!({"codec_name":"h264","profile":"High","pix_fmt":"yuv420p","width":1080,"height":1920,
            "time_base":"1/15360","r_frame_rate":"30/1","avg_frame_rate":"30/1","sample_aspect_ratio":"1:1",
            "color_space":"bt709","color_range":"unknown","extradata_hash":"MD5:ab"});
        let info = super::copyable_video(&ok).unwrap();
        assert_eq!(
            (info.width, info.timescale, info.profile.as_deref()),
            (1080, 15360, Some("high"))
        );
        assert_eq!(info.color, vec![("-colorspace", "bt709".to_owned())]);
        let mut no_sar = ok.clone();
        no_sar
            .as_object_mut()
            .unwrap()
            .remove("sample_aspect_ratio");
        assert!(super::copyable_video(&no_sar).is_some());
        for (key, bad) in [
            ("codec_name", json!("hevc")),
            ("pix_fmt", json!("yuv444p")),
            ("avg_frame_rate", json!("24/1")),
            ("time_base", json!("1001/30000")),
            ("sample_aspect_ratio", json!("4:3")),
        ] {
            let mut v = ok.clone();
            v[key] = bad;
            assert!(
                super::copyable_video(&v).is_none(),
                "{key} should block stream copy"
            );
        }
    }

    #[cfg(unix)]
    use super::{apply_system_ca_bundle, Command};
    #[cfg(unix)]
    use std::ffi::{OsStr, OsString};

    #[cfg(unix)]
    const TEST_BUNDLE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");

    #[cfg(unix)]
    #[test]
    fn sets_system_ca_bundle_when_unset_or_empty() {
        for value in [None, Some(OsString::new())] {
            let mut cmd = Command::new("ffmpeg");
            if let Some(value) = &value {
                cmd.env("SSL_CERT_FILE", value).env("SSL_CERT_DIR", value);
            }
            apply_system_ca_bundle(&mut cmd, |_| value.clone(), &[TEST_BUNDLE]);
            assert!(cmd.as_std().get_envs().any(|(name, value)| {
                name == "SSL_CERT_FILE" && value == Some(OsStr::new(TEST_BUNDLE))
            }));
        }
    }

    #[cfg(unix)]
    #[test]
    fn preserves_custom_ca_configuration() {
        let custom = OsStr::new("/custom-ca");
        for key in ["SSL_CERT_FILE", "SSL_CERT_DIR"] {
            let mut cmd = Command::new("ffmpeg");
            apply_system_ca_bundle(
                &mut cmd,
                |name| (name == key).then(|| custom.into()),
                &[TEST_BUNDLE],
            );
            assert_eq!(cmd.as_std().get_envs().next(), None);

            cmd.env(key, custom);
            apply_system_ca_bundle(&mut cmd, |_| None, &[TEST_BUNDLE]);
            assert!(cmd
                .as_std()
                .get_envs()
                .eq([(OsStr::new(key), Some(custom))]));
        }
    }

    #[test]
    fn http_chunk_only_for_progressive_http() {
        assert!(allow_http_chunk(&json!({"protocol": "https"})));
        assert!(allow_http_chunk(&json!({"protocol": "http"})));
        assert!(allow_http_chunk(&json!({"protocol": "https+https"})));
        assert!(allow_http_chunk(&json!({
            "requested_formats": [{"protocol": "https"}, {"protocol": "http"}]
        })));
        assert!(!allow_http_chunk(
            &json!({"protocol": "http_dash_segments"})
        ));
        assert!(!allow_http_chunk(&json!({"protocol": "m3u8"})));
        assert!(!allow_http_chunk(&json!({"protocol": "m3u8_native"})));
        assert!(!allow_http_chunk(&json!({"protocol": "https+m3u8"})));
        assert!(!allow_http_chunk(&json!({
            "requested_formats": [{"protocol": "https"}, {"protocol": "http_dash_segments"}]
        })));
        assert!(!allow_http_chunk(&json!({
            "protocol": "https",
            "requested_formats": [{"vcodec": "avc1"}]
        })));
        assert!(!allow_http_chunk(&json!({})));
    }
}
