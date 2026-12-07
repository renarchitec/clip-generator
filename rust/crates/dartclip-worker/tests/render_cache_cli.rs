#[cfg(unix)]
#[test]
fn cross_process_worker_job_reuses_render_source_cache_on_watermark_change_and_keeps_stdout_jsonl()
{
    use serde_json::{json, Value};
    use std::{
        fs,
        io::Write,
        os::unix::fs::PermissionsExt,
        path::PathBuf,
        process::{Command, Stdio},
    };

    let Some(ffmpeg_bin) = [
        "ffmpeg",
        "/opt/homebrew/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|p| {
        Command::new(p)
            .arg("-version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }) else {
        return;
    };
    let Some(ffprobe_bin) = [
        "ffprobe",
        "/opt/homebrew/bin/ffprobe",
        "/usr/local/bin/ffprobe",
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|p| {
        Command::new(p)
            .arg("-version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }) else {
        return;
    };

    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let clips = dir.path().join("clips");
    let work = dir.path().join("work");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(clips.join("watermarks")).unwrap();
    fs::create_dir_all(&work).unwrap();

    let src_mp4 = dir.path().join("fixture.mp4");
    assert!(Command::new(&ffmpeg_bin)
        .args([
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=red:s=320x568:r=30:d=3",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=44100:duration=3",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
        ])
        .arg(&src_mp4)
        .status()
        .unwrap()
        .success());

    let wm_png = clips.join("watermarks/logo.png");
    assert!(Command::new(&ffmpeg_bin)
        .args([
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=green:s=64x64:d=0.1",
            "-frames:v",
            "1",
        ])
        .arg(&wm_png)
        .status()
        .unwrap()
        .success());

    let cookies = dir.path().join("user-cookies.txt");
    fs::write(
        &cookies,
        "# Netscape HTTP Cookie File\nSID=secret-cookie-token-xyz\n",
    )
    .unwrap();
    fs::set_permissions(&cookies, fs::Permissions::from_mode(0o600)).unwrap();

    let downloads_log = dir.path().join("ytdlp-downloads.log");
    let ytdlp_bin = dir.path().join("yt-dlp");
    fs::write(
        &ytdlp_bin,
        format!(
            r#"#!/bin/sh
all_args="$*"
ffmpeg=""
section=""
out=""
skip=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -j) printf '%s\n' '{{"protocol":"https","live_status":"not_live","duration":3.0}}'; exit 0;;
    --skip-download) skip=1; shift;;
    --ffmpeg-location) ffmpeg="$2"; shift 2;;
    --download-sections) section="$2"; shift 2;;
    -o) out="$2"; shift 2;;
    *) shift;;
  esac
done
[ -n "$ffmpeg" ] || ffmpeg="{ff}"
if [ -n "$skip" ]; then
  printf '%s\n' '{{"protocol":"https","live_status":"not_live","duration":3.0}}'
  exit 0
fi
printf '%s\n' "$all_args" >> "{log}"
dest="${{out%.*}}.mp4"
if [ -n "$section" ]; then
  start=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
  end=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
  "$ffmpeg" -y -v error -ss "$start" -to "$end" -i "{src}" -c:v libx264 -pix_fmt yuv420p -c:a aac "$dest"
else
  cp "{src}" "$dest"
fi
"#,
            ff = ffmpeg_bin.display(),
            log = downloads_log.display(),
            src = src_mp4.display(),
        ),
    )
    .unwrap();
    fs::set_permissions(&ytdlp_bin, fs::Permissions::from_mode(0o755)).unwrap();

    let fonts_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .map(|p| p.join("worker/fonts"))
        .find(|p| p.join("Montserrat-Bold.ttf").is_file())
        .expect("worker/fonts");

    let worker_bin = env!("CARGO_BIN_EXE_dartclip-worker");
    let run_worker = |job_id: &str, wm_x: f64, wm_y: f64| -> (Vec<Value>, String) {
        let payload = json!({
            "jobId": job_id,
            "url": "https://example.test/watch?v=secret-source-id",
            "editorSourceCacheScope": "workspace:secret-user-42",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 0.5, "end": 2.0, "title": "CLI Clip"}],
            "watermark": {
                "filePath": "watermarks/logo.png",
                "x": wm_x,
                "y": wm_y,
                "scale": 0.2,
                "opacity": 0.9
            }
        });
        let mut child = Command::new(worker_bin)
            .args([
                "--task",
                "job",
                "--payload-stdin",
                "--clips-dir",
                clips.to_str().unwrap(),
                "--fonts-dir",
                fonts_dir.to_str().unwrap(),
            ])
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", home.join(".config"))
            .env("YTDLP_NO_CONFIG", "1")
            .env("TEMP_ROOT", &work)
            .env("MIN_FREE_GB", "0")
            .env("FFMPEG_BIN", &ffmpeg_bin)
            .env("FFPROBE_BIN", &ffprobe_bin)
            .env("YTDLP_BIN", &ytdlp_bin)
            .env("YTDLP_COOKIES_FILE", &cookies)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(&payload).unwrap())
            .unwrap();
        let out = child.wait_with_output().unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        assert!(out.status.success(), "worker failed: {stderr}");
        let events: Vec<Value> = String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).expect("stdout must be pure JSONL"))
            .collect();
        (events, stderr)
    };

    let (events_1, stderr_1) = run_worker("cli-cold", 0.10, 0.10);
    assert!(events_1.iter().any(|e| e["type"] == "result"));
    assert!(
        stderr_1.contains("[render-source-cache] event=miss"),
        "{stderr_1}"
    );
    assert!(
        stderr_1.contains("[render-source-cache] event=store"),
        "{stderr_1}"
    );
    for secret in [
        "secret-source-id",
        "secret-user-42",
        "secret-cookie-token-xyz",
        "user-cookies.txt",
    ] {
        assert!(
            !stderr_1.contains(secret),
            "stderr leaked {secret}: {stderr_1}"
        );
    }
    assert_eq!(
        fs::read_to_string(&downloads_log).unwrap().lines().count(),
        1
    );

    let (events_2, stderr_2) = run_worker("cli-warm", 0.80, 0.85);
    assert!(events_2.iter().any(|e| e["type"] == "result"));
    assert!(
        stderr_2.contains("[render-source-cache] event=hit"),
        "{stderr_2}"
    );
    assert_eq!(
        fs::read_to_string(&downloads_log).unwrap().lines().count(),
        1,
        "second worker process must reuse persisted .render-source-cache/v1 without re-downloading"
    );
}
