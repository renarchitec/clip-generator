use anyhow::{anyhow, bail, Context, Result};
use serde_json::Value;
use std::{
    env,
    path::{Path, PathBuf},
    process::{Output, Stdio},
    time::Duration,
};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolPaths {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
    pub ytdlp: PathBuf,
}
impl ToolPaths {
    pub fn resolve(data_dir: impl AsRef<Path>) -> Result<Self> {
        let d = data_dir.as_ref();
        Ok(Self {
            ffmpeg: resolve_tool(d, "ffmpeg", "FFMPEG_BIN")?,
            ffprobe: resolve_tool(d, "ffprobe", "FFPROBE_BIN")?,
            ytdlp: resolve_tool(d, "yt-dlp", "YTDLP_BIN")?,
        })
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
    let option = if tool == "yt-dlp" {
        "--version"
    } else {
        "-version"
    };
    run(
        Command::new(&p).arg(option),
        Duration::from_secs(10),
        &CancellationToken::new(),
    )
    .await?;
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
    let child = cmd.spawn().with_context(|| format!("could not run {name}"))?;
    let pid = child.id();
    let wait = child.wait_with_output();
    tokio::pin!(wait);
    let output = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            terminate_process(pid).await;
            let _ = tokio::time::timeout(Duration::from_secs(5), &mut wait).await;
            bail!("job cancelled");
        }
        res = tokio::time::timeout(timeout, &mut wait) => match res {
            Ok(output) => output.with_context(|| format!("could not run {name}"))?,
            Err(_) => {
                terminate_process(pid).await;
                let stderr_tail = match tokio::time::timeout(Duration::from_secs(5), &mut wait).await
                {
                    Ok(Ok(output)) => stderr_tail(&output.stderr),
                    _ => String::new(),
                };
                if stderr_tail.is_empty() {
                    bail!("{name}: timed out after {}s", timeout.as_secs());
                }
                bail!(
                    "{name}: timed out after {}s; stderr: {stderr_tail}",
                    timeout.as_secs()
                );
            }
        },
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("{name} ({}): {}", output.status, stderr.trim());
    }
    Ok(output)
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
    if let Some(path) = env::var_os("YTDLP_COOKIES_FILE").filter(|p| !p.is_empty()) {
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
    let mut cmd = Command::new(ytdlp);
    apply_cookies(&mut cmd);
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
    match run(&mut cmd, Duration::from_secs(20), cancel).await {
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
}
pub(crate) fn ffmpeg(program: &Path) -> Command {
    let mut c = Command::new(program);
    c.args([
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-filter_threads",
        "1",
        "-filter_complex_threads",
        "1",
    ]);
    c
}
pub(crate) fn video_encoder(cmd: &mut Command, encoder: &str, crf: &str) {
    cmd.args(["-c:v", encoder, "-pix_fmt", "yuv420p"]);
    if encoder == "libx264" {
        cmd.args(["-preset", "veryfast", "-crf", crf]);
    } else if encoder == "h264_videotoolbox" {
        cmd.args(["-b:v", "6M", "-allow_sw", "1"]);
    }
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
    pub fps: f64,
    pub duration: f64,
    pub has_audio: bool,
}
pub async fn probe_media(program: impl AsRef<Path>, path: impl AsRef<Path>) -> Result<MediaInfo> {
    probe_media_cancel(program.as_ref(), path.as_ref(), &CancellationToken::new()).await
}
pub(crate) async fn probe_media_cancel(
    program: &Path,
    path: &Path,
    cancel: &CancellationToken,
) -> Result<MediaInfo> {
    let output=run(Command::new(program).args(["-v","error","-show_entries","stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration:format=duration","-of","json"]).arg(path),Duration::from_secs(20),cancel).await?;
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
    Ok(MediaInfo {
        width: dimension("width")?,
        height: dimension("height")?,
        fps: rate("avg_frame_rate")
            .or_else(|| rate("r_frame_rate"))
            .unwrap_or(30.),
        duration,
        has_audio: streams.iter().any(|s| s["codec_type"] == "audio"),
    })
}

#[cfg(test)]
mod tests {
    use super::allow_http_chunk;
    use serde_json::json;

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
