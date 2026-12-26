use dartclip_core::{
    hook_thumbnail::{
        extract_cover_frame, prepend_hook_intro, render_hook_layers, render_hook_thumbnail,
        IntroLayers,
    },
    models::{
        AspectRatio, CaptionStyle, EditorSourceRequest, HookMotion, HookMotionPreset, HookTemplate,
        JobData, Moment, ReframeMode, Watermark, WatermarkChromaKey,
    },
    pipeline::{CancellationToken, Pipeline, PipelineConfig, RenderOptions},
    subtitles::parse_vtt,
    tools::{ensure_tool_installed, probe_media, ToolPaths},
};
use image::{Rgb, RgbImage, Rgba, RgbaImage};
use serde_json::Value;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    path::{Path, PathBuf},
    process::{Command, Output},
};

fn execute(cmd: &mut Command) -> Output {
    let out = cmd
        .output()
        .unwrap_or_else(|e| panic!("cannot run {cmd:?}: {e}"));
    assert!(
        out.status.success(),
        "failed {cmd:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    out
}
fn ffmpeg(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    cmd.args([
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-filter_threads",
        "1",
        "-filter_complex_threads",
        "1",
    ]);
    cmd
}
async fn tools(dir: &Path) -> ToolPaths {
    ToolPaths {
        ffmpeg: ensure_tool_installed(dir, "ffmpeg")
            .await
            .expect("FFmpeg with libx264 and libass is required"),
        ffprobe: ensure_tool_installed(dir, "ffprobe")
            .await
            .expect("ffprobe is required"),
        ytdlp: PathBuf::from("yt-dlp"),
    }
}
fn fonts() -> PathBuf {
    let crate_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    // The mirrored verification workspace may be nested under the real crate.
    crate_dir
        .ancestors()
        .map(|p| p.join("worker/fonts"))
        .find(|p| p.join("Montserrat-Bold.ttf").is_file())
        .expect("worker/fonts/Montserrat-Bold.ttf")
}
fn make_source(ff: &Path, output: &Path) {
    execute(
        ffmpeg(ff)
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=480x270:rate=10:duration=2.4",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=880:sample_rate=48000:duration=2.4",
                "-af",
                "volume=0.2",
                "-c:v",
                "libx264",
                "-threads",
                "2",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(output),
    );
}
fn frame(tools: &ToolPaths, video: &Path, at: &str) -> RgbImage {
    let out = execute(
        ffmpeg(&tools.ffmpeg)
            .args(["-ss", at, "-i"])
            .arg(video)
            .args([
                "-frames:v",
                "1",
                "-c:v",
                "png",
                "-threads",
                "1",
                "-f",
                "image2pipe",
                "pipe:1",
            ]),
    );
    image::load_from_memory(&out.stdout).unwrap().to_rgb8()
}
#[cfg(unix)]
fn ytdlp_fixture_cp(dir: &Path, source: &Path) -> PathBuf {
    let ytdlp = dir.join("yt-dlp");
    std::fs::write(
        &ytdlp,
        format!(
            r#"#!/bin/sh
ffmpeg=""
section=""
out=""
skip=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -j) printf '%s\n' '{{"protocol":"https"}}'; exit 0;;
    --skip-download) skip=1; shift;;
    --ffmpeg-location) ffmpeg="$2"; shift 2;;
    --download-sections) section="$2"; shift 2;;
    -o) out="$2"; shift 2;;
    *) shift;;
  esac
done
[ -n "$ffmpeg" ] || ffmpeg=ffmpeg
dest="${{out%.*}}.mp4"
src="{}"
if [ -n "$skip" ]; then
  if [ -n "$out" ] && [ -f "${{src%.*}}.vtt" ]; then
    cp "${{src%.*}}.vtt" "${{out%.*}}.en.vtt"
  fi
  exit 0
fi
if [ -n "$section" ]; then
  start=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
  end=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
  "$ffmpeg" -y -ss "$start" -to "$end" -i "$src" -c:v libx264 -pix_fmt yuv420p -c:a aac "$dest"
else
  cp "$src" "$dest"
fi
"#,
            source.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ytdlp, std::fs::Permissions::from_mode(0o755)).unwrap();
    ytdlp
}

fn assert_rgb(img: &RgbImage, x: u32, y: u32, want: [u8; 3]) {
    let Rgb(actual) = *img.get_pixel(x, y);
    assert!(
        actual.iter().zip(want).all(|(a, b)| a.abs_diff(b) <= 28),
        "at ({x}, {y}): wanted {want:?}, got {actual:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn split_cut_sections_keep_absolute_captions_and_hold_capped_secondary_audio() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut tools = tools(root).await;
    let primary = root.join("primary.mp4");
    let secondary = root.join("secondary.mp4");
    for (path, colors, audio) in [
        (
            &primary,
            ["red", "lime", "yellow", "blue"],
            "anullsrc=r=44100:cl=stereo",
        ),
        (
            &secondary,
            ["red", "lime", "magenta", "cyan"],
            "sine=frequency=660:sample_rate=44100",
        ),
    ] {
        let mut cmd = ffmpeg(&tools.ffmpeg);
        for color in colors {
            cmd.args([
                "-f",
                "lavfi",
                "-i",
                &format!("color={color}:s=320x180:r=30:d=1"),
            ]);
        }
        cmd.args([
            "-f",
            "lavfi",
            "-i",
            audio,
            "-filter_complex",
            "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]",
            "-map",
            "[v]",
            "-map",
            "4:a",
            "-t",
            "4",
            "-c:v",
            "libx264",
            "-c:a",
            "aac",
        ])
        .arg(path);
        execute(&mut cmd);
    }
    std::fs::write(
        primary.with_extension("vtt"),
        concat!(
            "WEBVTT\n\n",
            "00:01.240 --> 00:01.500\nFirst line\n\n",
            "00:02.200 --> 00:02.750\nRemoved line\n\n",
            "00:03.180 --> 00:03.640\nSecond line\n",
        ),
    )
    .unwrap();
    tools.ytdlp = ytdlp_fixture_cp(root, &primary);
    let mut config = PipelineConfig::new(tools.clone(), root);
    config.font_dir = Some(fonts());
    let pipeline = Pipeline::new(config);
    let job = JobData::from_json(serde_json::json!({
        "jobId":"split-independent", "url":"https://example.test/primary.mp4", "mode":"manual",
        "captions":true, "transcriptSource":"youtube", "hookBanner":true, "hookText":"Split track test",
        "hookDisplayMode":"live_overlay", "hookOverlayDuration":0.3, "normalizeAudio":false,
        "captionStyle":{"preset":"custom","positionY":0.32},
        "splitScreen":{
            "enabled":true, "ratio":"50:50", "secondaryVolume":1, "matchMode":"sequential",
            "clips":[{"id":"broll","kind":"upload","mediaId":"secondary","filePath":"secondary.mp4"}],
        },
        "ranges":[{
            "start":1.2, "end":3.8,
            "primarySegments":[{"startSec":1.2,"endSec":1.8},{"startSec":3.1,"endSec":3.8}],
            "splitTimeline":[
                {"atStart":0,"atEnd":0.4,"clipId":"broll","sourceStartSec":0.2,"sourceEndSec":0.45},
                {"atStart":0.4,"atEnd":1,"clipId":"broll","sourceStartSec":2.75,"sourceEndSec":2.99},
            ],
        }],
    })).unwrap();
    let result = pipeline
        .run_job(&job, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    let clip = &result.clips[0];
    assert_eq!((clip.start, clip.end), (1.2, 2.5));
    assert_eq!(clip.title, "First line");
    assert_eq!(clip.transcript.as_deref(), Some("First line Second line"));
    let out = root.join(&job.job_id).join(&clip.file);
    let info = probe_media(&tools.ffprobe, &out).await.unwrap();
    assert!(
        info.has_audio && (info.duration - 1.3).abs() < 0.08,
        "{info:?}"
    );
    assert_eq!(sample_rate(&tools, &out), "44100");
    assert!(dartclip_core::hook_thumbnail::poster_path(&out).is_file());

    let start = frame(&tools, &out, "0.10");
    assert_rgb(&start, 70, 750, [0, 255, 0]);
    assert_rgb(&start, 70, 1250, [255, 0, 0]);
    let second = frame(&tools, &out, "0.90");
    assert_rgb(&second, 70, 750, [0, 0, 255]);
    assert_rgb(&second, 70, 1250, [255, 0, 255]);
    let tail = frame(&tools, &out, "1.20");
    assert_rgb(&tail, 70, 1250, [255, 0, 255]);
    let caption_pixels = |img: &RgbImage| {
        img.enumerate_pixels()
            .filter(|(x, y, p)| {
                (200..880).contains(x)
                    && (500..680).contains(y)
                    && p.0.iter().all(|&channel| channel > 220)
            })
            .count()
    };
    assert!(caption_pixels(&second) > 100);
    assert!(caption_pixels(&tail) < 20);

    let peak = |at| {
        let output = execute(
            ffmpeg(&tools.ffmpeg)
                .args(["-ss", at, "-i"])
                .arg(&out)
                .args(["-t", "0.12", "-vn", "-ac", "1", "-f", "s16le", "pipe:1"]),
        );
        output
            .stdout
            .chunks_exact(2)
            .map(|sample| i16::from_le_bytes([sample[0], sample[1]]).unsigned_abs())
            .max()
            .unwrap()
    };
    assert!(peak("0.08") > 300);
    assert!(peak("0.45") > 300);
    assert!(peak("0.82") < 10);
    assert!(peak("1.12") < 10);
}

fn sample_rate(tools: &ToolPaths, path: &Path) -> String {
    let out = execute(
        Command::new(&tools.ffprobe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=sample_rate",
                "-of",
                "json",
            ])
            .arg(path),
    );
    serde_json::from_slice::<Value>(&out.stdout).unwrap()["streams"][0]["sample_rate"]
        .as_str()
        .unwrap()
        .into()
}
fn mean_volume(tools: &ToolPaths, path: &Path) -> f64 {
    let output = execute(
        ffmpeg(&tools.ffmpeg)
            .args(["-loglevel", "info", "-i"])
            .arg(path)
            .args(["-vn", "-af", "volumedetect", "-f", "null", "-"]),
    );
    String::from_utf8_lossy(&output.stderr)
        .lines()
        .find_map(|l| {
            l.split_once("mean_volume: ")
                .and_then(|(_, v)| v.split_whitespace().next()?.parse().ok())
        })
        .expect("mean volume")
}
#[tokio::test]
async fn center_crop_renders_wide_to_portrait_and_portrait_to_square() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    let t = tools(p).await;
    let pipe = Pipeline::new(PipelineConfig::new(t.clone(), p));
    let cancel = CancellationToken::new();
    for (name, size, aspect_ratio, border_box) in [
        (
            "wide",
            "320x180",
            AspectRatio::Portrait,
            "x=0:y=0:w=48:h=ih",
        ),
        ("tall", "180x320", AspectRatio::Square, "x=0:y=0:w=iw:h=48"),
    ] {
        let source = p.join(format!("{name}-source.mp4"));
        let output = p.join(format!("{name}-crop.mp4"));
        let fixture = format!("color=c=red:s={size}:r=5:d=0.6,drawbox={border_box}:c=blue:t=fill");
        execute(
            ffmpeg(&t.ffmpeg)
                .args(["-f", "lavfi", "-i", &fixture, "-c:v", "libx264"])
                .arg(&source),
        );
        pipe.render_one(
            &source,
            &Moment {
                start: 0.,
                end: 0.6,
                ..Default::default()
            },
            &[],
            &output,
            &RenderOptions {
                aspect_ratio,
                ..Default::default()
            },
            &cancel,
        )
        .await
        .unwrap();
        let img = frame(&t, &output, "0");
        let (w, h) = img.dimensions();
        assert_eq!((w, h), aspect_ratio.output_size());
        // The blue border would still be visible if the crop were anchored at the top or left.
        assert_rgb(&img, 0, 0, [255, 0, 0]);
        assert_rgb(&img, w - 1, h - 1, [255, 0, 0]);
    }
}

#[tokio::test]
async fn live_hook_renders_on_the_original_timeline_and_legacy_keeps_the_intro() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let tools = tools(root).await;
    std::fs::create_dir(root.join("media")).unwrap();
    let source = root.join("media/input.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=green:size=180x320:rate=10:duration=5",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=5",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&source),
    );
    let pipeline = Pipeline::new(PipelineConfig::new(tools.clone(), root));
    let cancel = CancellationToken::new();
    let legacy = serde_json::json!({
        "jobId": "legacy", "mode": "manual",
        "primarySource": {"kind": "upload", "filePath": "media/input.mp4"},
        "ranges": [{"start": 0, "end": 5, "hookText": "Watch the left foot"}],
        "hookBanner": true, "hookTemplate": "paper_cut", "captions": false, "normalizeAudio": false,
    });
    let mut live = legacy.clone();
    live["jobId"] = serde_json::json!("live");
    live["hookDisplayMode"] = serde_json::json!("live_overlay");
    live["hookOverlayDuration"] = serde_json::json!(2.5);
    live["hookMotion"] = serde_json::json!({"entrance": "slide", "exit": "fade"});
    live["workspaceContext"] = serde_json::json!({
        "microPromptBadge": {"presetId": "debate", "enabled": false}
    });
    live["ranges"][0]["microPromptBadge"] = serde_json::json!({
        "presetId": "rating", "enabled": true, "text": "Rate it 1–10"
    });
    for payload in [legacy, live] {
        let job = JobData::from_json(payload).unwrap();
        pipeline
            .run_job(&job, &cancel, |_| std::future::ready(()))
            .await
            .unwrap();
    }
    let legacy = root.join("legacy/clip-01.mp4");
    let live = root.join("live/clip-01.mp4");
    for (clip, expected) in [(&legacy, 5.9), (&live, 5.)] {
        let media = probe_media(&tools.ffprobe, clip).await.unwrap();
        assert!(
            (media.duration - expected).abs() < 0.12,
            "{clip:?} {media:?}"
        );
        assert!(media.has_audio);
    }
    let first_audio_peak = |clip: &Path| {
        let pcm = execute(
            ffmpeg(&tools.ffmpeg)
                .arg("-i")
                .arg(clip)
                .args(["-t", "0.20", "-vn", "-f", "s16le", "pipe:1"]),
        )
        .stdout;
        pcm.chunks_exact(2)
            .map(|s| i16::from_le_bytes([s[0], s[1]]).unsigned_abs())
            .max()
            .unwrap()
    };
    assert!(first_audio_peak(&live) > 100);
    assert_eq!(first_audio_peak(&legacy), 0);

    let changed = |img: &RgbImage, top: f64, bottom: f64| {
        img.enumerate_pixels()
            .filter(|(_, y, p)| {
                (top..bottom).contains(&(*y as f64 / img.height() as f64))
                    && (p[0] > 40 || p[1].abs_diff(128) > 25 || p[2] > 40)
            })
            .count()
    };
    let cover = image::open(root.join("live/clip-01.mp4.hook.png"))
        .unwrap()
        .to_rgb8();
    assert!(changed(&cover, 0.15, 0.28) > 500);
    assert_eq!(changed(&cover, 0.0, 0.14), 0);
    assert_eq!(changed(&cover, 0.29, 1.0), 0);
    let middle = frame(&tools, &live, "3.0");
    assert_eq!(changed(&middle, 0.15, 0.28), 0);
    assert!(changed(&middle, 0.62, 0.73) > 500);
    assert_eq!(changed(&middle, 0.74, 1.0), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn editor_source_preview_matches_trimmed_manual_facecam_render() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    let mut t = tools(p).await;
    let source = p.join("original.mp4");
    let fixture = "color=c=blue:s=320x180:r=10:d=2,drawbox=x=16:y=18:w=96:h=72:c=red:t=fill:enable='gte(t,0.5)',drawbox=x=176:y=72:w=112:h=90:c=lime:t=fill:enable='gte(t,0.5)'";
    execute(
        ffmpeg(&t.ffmpeg)
            .args(["-f", "lavfi", "-i", fixture, "-c:v", "libx264"])
            .arg(&source),
    );

    t.ytdlp = ytdlp_fixture_cp(p, &source);
    let preview_rel = "editor-preview/source.mp4";
    std::fs::create_dir_all(p.join("editor-preview")).unwrap();
    // Direct path fails (fixture `-j` has no URL), so this exercises the section fallback.
    let ff_log = p.join("ffmpeg.log");
    let ff_wrap = p.join("ffmpeg-logged");
    std::fs::write(
        &ff_wrap,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{}\"\nexec \"{}\" \"$@\"\n",
            ff_log.display(),
            t.ffmpeg.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ff_wrap, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut logged = t.clone();
    logged.ffmpeg = ff_wrap;
    let config = PipelineConfig::new(logged, p);
    let pipe = Pipeline::new(config);
    let cancel = CancellationToken::new();
    let editor_result = pipe
        .run_editor_source(
            &EditorSourceRequest {
                url: "https://example.test/original.mp4".into(),
                start_sec: 0.5,
                end_sec: 1.5,
                segments: None,
                editor_source_cache_scope: None,
                out_path: preview_rel.into(),
            },
            &cancel,
        )
        .await
        .unwrap();

    assert!(
        (editor_result.duration_sec - 1.0).abs() < 0.12,
        "duration {}",
        editor_result.duration_sec
    );
    assert!(editor_result.width <= 1280 && editor_result.height <= 720);
    // One encode total (the fixture's section cut); the fallback remuxes it instead of re-encoding.
    let ff_calls = std::fs::read_to_string(&ff_log).unwrap();
    assert_eq!(
        ff_calls.lines().filter(|l| l.contains("libx264")).count(),
        1,
        "{ff_calls}"
    );
    assert!(!ff_calls.contains("medium"), "{ff_calls}");
    assert!(
        ff_calls
            .lines()
            .any(|l| l.contains("-c copy") && l.contains("+faststart")),
        "{ff_calls}"
    );
    let preview_abs = p.join(preview_rel);
    let v_start = execute(
        Command::new(&t.ffprobe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=start_time",
                "-of",
                "csv=p=0",
            ])
            .arg(&preview_abs),
    );
    let v_start: f64 = String::from_utf8_lossy(&v_start.stdout)
        .trim()
        .parse()
        .unwrap();
    assert!(v_start.abs() <= 0.05, "video start {v_start}");
    let golden = p.join("editor-preview/golden.mp4");
    execute(
        ffmpeg(&t.ffmpeg)
            .args([
                "-ss",
                "0.5",
                "-to",
                "1.5",
                "-i",
            ])
            .arg(&source)
            .args([
                "-vf",
                "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p,setsar=1",
                "-c:v",
                "libx264",
                "-an",
            ])
            .arg(&golden),
    );
    let img_editor = frame(&t, &preview_abs, "0.35");
    let img_golden = frame(&t, &golden, "0.35");
    assert_eq!(img_editor.dimensions(), img_golden.dimensions());
    for y in [20, img_editor.height() / 3, img_editor.height() * 2 / 3] {
        for x in [20, img_editor.width() / 2, img_editor.width() - 21] {
            let a = *img_editor.get_pixel(x, y);
            let b = *img_golden.get_pixel(x, y);
            assert!(
                a.0.iter().zip(b.0).all(|(l, r)| l.abs_diff(r) <= 32),
                "editor preview drift at ({x},{y}): {:?} vs {:?}",
                a,
                b
            );
        }
    }

    let layout = serde_json::json!({
        "facecam": {"x": 0.05, "y": 0.1, "w": 0.3, "h": 0.4},
        "content": {"x": 0.55, "y": 0.4, "w": 0.35, "h": 0.5},
        "ratio": 0.3,
        "swap": false,
    });
    let full_job = serde_json::json!({
        "jobId": "full-parity",
        "primarySource": { "kind": "upload", "filePath": "original.mp4" },
        "mode": "manual",
        "captions": false,
        "ranges": [{"start": 0.5, "end": 1.5, "title": "Title"}],
        "facecamLayout": layout,
    });
    let job = JobData::from_json(full_job).unwrap();
    let full_render = pipe.run_job(&job, &cancel, |_| async {}).await.unwrap();
    let full_out = p.join(&job.job_id).join(&full_render.clips[0].file);
    let img_full = frame(&t, &full_out, "0.35");
    assert_rgb(&img_full, 100, 566, [255, 0, 0]);
    assert_rgb(&img_full, 100, 586, [0, 255, 0]);
}

#[tokio::test]
async fn manual_range_renders_original_source_with_hook_and_custom_facecam() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    let t = tools(p).await;
    let source = p.join("original.mp4");
    let fixture = "color=c=blue:s=320x180:r=10:d=2,drawbox=x=16:y=18:w=96:h=72:c=red:t=fill:enable='gte(t,0.5)',drawbox=x=176:y=72:w=112:h=90:c=lime:t=fill:enable='gte(t,0.5)'";
    execute(
        ffmpeg(&t.ffmpeg)
            .args(["-f", "lavfi", "-i", fixture, "-c:v", "libx264"])
            .arg(&source),
    );
    let mut config = PipelineConfig::new(t.clone(), p);
    config.font_dir = Some(fonts());
    let pipe = Pipeline::new(config);
    let cancel = CancellationToken::new();
    let mut payload = serde_json::json!({
        "jobId": "custom-layout",
        "primarySource": { "kind": "upload", "filePath": "original.mp4" },
        "mode": "manual",
        "captions": false,
        "hookBanner": true,
        "hookText": "Custom hook!",
        "twoSpeakers": true,
        "ranges": [{"start": 0.5, "end": 1.5, "title": "Title fallback", "hookText": "Old hook"}],
        "facecamLayout": {
            "facecam": {"x": 0.05, "y": 0.1, "w": 0.3, "h": 0.4},
            "content": {"x": 0.55, "y": 0.4, "w": 0.35, "h": 0.5},
            "ratio": 0.3,
            "swap": false,
        },
    });
    let job = JobData::from_json(payload.clone()).unwrap();
    let first = pipe.run_job(&job, &cancel, |_| async {}).await.unwrap();
    let clip = &first.clips[0];
    assert_eq!(first.clips.len(), 1);
    assert_eq!((clip.start, clip.end), (0.5, 1.5));
    assert_eq!(clip.hook_text.as_deref(), Some("Custom hook!"));
    let first_dir = p.join(&job.job_id);
    let poster = first_dir.join(format!("{}.hook.png", clip.file));
    assert!(poster.is_file());
    let output = first_dir.join(&clip.file);
    let img = frame(&t, &output, "0.9");
    assert_eq!(img.dimensions(), (1080, 1920));
    assert_rgb(&img, 100, 566, [255, 0, 0]);
    assert_rgb(&img, 100, 586, [0, 255, 0]);

    payload["jobId"] = "custom-layout-swapped".into();
    payload["hookText"] = "".into();
    payload["ranges"][0]["end"] = 0.8.into();
    payload["facecamLayout"]["swap"] = true.into();
    let job = JobData::from_json(payload).unwrap();
    let second = pipe.run_job(&job, &cancel, |_| async {}).await.unwrap();
    let clip = &second.clips[0];
    let job_dir = p.join(&job.job_id);
    assert!(!job_dir.join(format!("{}.hook.png", clip.file)).exists());
    let output_swapped = job_dir.join(&clip.file);
    let meta = probe_media(&t.ffprobe, &output_swapped).await.unwrap();
    assert!((meta.duration - 0.3).abs() < 0.05, "{}", meta.duration);
    let img = frame(&t, &output_swapped, "0");
    assert_eq!(img.dimensions(), (1080, 1920));
    assert_rgb(&img, 100, 1334, [0, 255, 0]);
    assert_rgb(&img, 100, 1354, [255, 0, 0]);
    assert!(output.is_file());
    assert!(poster.is_file());
}

#[tokio::test]
async fn portrait_render_burns_positioned_word_pop_and_ten_watermarks_with_loudnorm() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    let t = tools(p).await;
    let src = p.join("source.mp4");
    make_source(&t.ffmpeg, &src);
    let logo = p.join("logo.png");
    RgbaImage::from_pixel(20, 20, Rgba([235, 30, 15, 255]))
        .save(&logo)
        .unwrap();
    let green = p.join("green.mp4");
    execute(ffmpeg(&t.ffmpeg).args(["-f","lavfi","-i","color=c=0x00ff00:s=100x100:r=10:d=0.3,drawbox=x=35:y=35:w=30:h=30:c=0xff00ff:t=fill","-c:v","libx264","-pix_fmt","yuv420p","-threads","2"]).arg(&green));
    let cues = parse_vtt(
        "WEBVTT\n\n00:00.200 --> 00:02.000\n<00:00.200><c>Pop</c> <00:00.850><c>now!</c>\n",
        true,
    );
    let style = CaptionStyle {
        preset: "custom".into(),
        position_y: Some(0.27),
        ..CaptionStyle::default()
    };
    let mut config = PipelineConfig::new(t.clone(), p);
    config.font_dir = Some(fonts());
    let pipeline = Pipeline::new(config);
    let mut options = RenderOptions {
        reframe: ReframeMode::BlackBars,
        caption_style: Some(style),
        watermarks: vec![
            (
                Watermark {
                    file_path: "logo.png".into(),
                    x: 0.2,
                    y: 0.12,
                    scale: 0.14,
                    ..Default::default()
                },
                logo.clone(),
            ),
            (
                Watermark {
                    file_path: "green.mp4".into(),
                    x: 0.8,
                    y: 0.12,
                    scale: 0.17,
                    chroma_key: Some(WatermarkChromaKey {
                        enabled: true,
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                green,
            ),
        ],
        normalize_audio: true,
        ..Default::default()
    };
    options.watermarks.extend((1..=8).map(|index| {
        (
            Watermark {
                file_path: "logo.png".into(),
                x: index as f64 / 9.,
                y: 0.9,
                scale: 0.05,
                ..Default::default()
            },
            logo.clone(),
        )
    }));
    let out = p.join("portrait.mp4");
    let moment = Moment {
        start: 0.,
        end: 2.,
        ..Default::default()
    };
    pipeline
        .render_one(
            &src,
            &moment,
            &cues,
            &out,
            &options,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
    let meta = probe_media(&t.ffprobe, &out).await.unwrap();
    assert_eq!((meta.width, meta.height), (1080, 1920));
    assert!(meta.has_audio);
    assert!((meta.duration - 2.).abs() < 0.15);
    let first = frame(&t, &out, "0.300");
    let second = frame(&t, &out, "0.900");
    // The second timestamp is past the 0.3s video watermark asset: it had to loop.
    for f in [&first, &second] {
        assert_rgb(f, 216, 230, [235, 30, 15]);
        assert_rgb(f, 864, 230, [255, 0, 255]);
        assert_rgb(f, 807, 172, [0, 0, 0]);
        for index in 1..=8 {
            assert_rgb(f, index * 120, 1728, [235, 30, 15]);
        }
    }
    let yellow_center = |f: &RgbImage| {
        let points: Vec<_> = f
            .enumerate_pixels()
            .filter(|(x, y, p)| {
                (310..770).contains(x)
                    && (455..585).contains(y)
                    && p[0] > 155
                    && p[1] > 155
                    && p[2] < 100
            })
            .map(|(x, _, _)| x as usize)
            .collect();
        assert!(points.len() > 100, "no yellow subtitle at position_y");
        points.iter().sum::<usize>() / points.len()
    };
    assert!(
        yellow_center(&second) > yellow_center(&first) + 45,
        "active word highlight did not advance"
    );
    assert_eq!(sample_rate(&t, &out), "44100");
    assert!(mean_volume(&t, &out) > mean_volume(&t, &src) + 10.);
}

#[tokio::test]
async fn hook_thumbnail_and_zoom_intro_extend_video_with_valid_audio() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    let t = tools(p).await;
    let src = p.join("source.mp4");
    make_source(&t.ffmpeg, &src);
    let cover = p.join("cover.png");
    let thumb = p.join("hook.png");
    let out = p.join("with-intro.mp4");
    extract_cover_frame(&t.ffmpeg, &src, 0., 2.4, &cover)
        .await
        .unwrap();
    render_hook_thumbnail(
        &cover,
        "Wait for the Twist",
        480,
        270,
        Some((0.51, 0.40)),
        fonts(),
        &thumb,
    )
    .unwrap();
    let thumbnail = image::open(&thumb).unwrap().to_rgb8();
    assert_eq!(thumbnail.dimensions(), (480, 270));
    assert!(
        thumbnail.pixels().filter(|p| p.0 == [250, 204, 21]).count() > 100,
        "missing pill/gold typography"
    );
    assert!(
        thumbnail.pixels().filter(|p| p.0 == [255; 3]).count() > 25,
        "missing white typography"
    );
    let before = probe_media(&t.ffprobe, &src).await.unwrap();
    prepend_hook_intro(
        &t.ffmpeg,
        &t.ffprobe,
        &src,
        &thumb,
        480,
        270,
        &out,
        HookMotion::default(),
        None,
    )
    .await
    .unwrap();
    let after = probe_media(&t.ffprobe, &out).await.unwrap();
    assert_eq!((after.width, after.height), (480, 270));
    assert!(after.has_audio);
    assert!(
        (after.duration - before.duration - 0.9).abs() < 0.15,
        "before {before:?}; after {after:?}"
    );
    assert_eq!(sample_rate(&t, &out), "44100");
    let intro = frame(&t, &out, "0.200");
    assert!(
        intro
            .pixels()
            .filter(|p| p[0] > 160 && (125..=240).contains(&p[1]) && p[2] < 100)
            .count()
            > 100
    );
}

#[tokio::test]
async fn keyed_hook_motion_moves_text_while_the_frame_holds_still() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    let t = tools(p).await;
    let src = p.join("source.mp4");
    make_source(&t.ffmpeg, &src);
    let cover = p.join("cover.png");
    let (bg, text) = (p.join("bg.png"), p.join("text.png"));
    extract_cover_frame(&t.ffmpeg, &src, 0., 2.4, &cover)
        .await
        .unwrap();
    for (i, template) in [HookTemplate::Editorial, HookTemplate::PaperCut]
        .into_iter()
        .enumerate()
    {
        let thumb = p.join(format!("hook-{i}.png"));
        let out = p.join(format!("motion-{i}.mp4"));
        let layers = IntroLayers {
            background: &bg,
            text: &text,
        };
        render_hook_layers(
            &cover,
            "Wait for the Twist",
            480,
            270,
            None,
            fonts(),
            template,
            &thumb,
            layers,
        )
        .unwrap();
        // The accent rule lives on the animated text layer, never the still background.
        if template == HookTemplate::Editorial {
            let bgi = image::open(&bg).unwrap().to_rgba8();
            let txt = image::open(&text).unwrap().to_rgba8();
            let gold = |p: &image::Rgba<u8>| p.0[..3] == [250, 204, 21];
            let (bg_gold, txt_gold) = (
                bgi.pixels().filter(|p| gold(p)).count(),
                txt.pixels().filter(|p| p[3] > 250 && gold(p)).count(),
            );
            assert_eq!(
                bg_gold, 0,
                "accent rule still painted on background: {bg_gold}"
            );
            assert!(
                txt_gold > 50,
                "accent rule missing from text layer: {txt_gold}"
            );
        }
        let motion = HookMotion {
            entrance: HookMotionPreset::Slide,
            exit: HookMotionPreset::Fade,
        };
        prepend_hook_intro(
            &t.ffmpeg,
            &t.ffprobe,
            &src,
            &thumb,
            480,
            270,
            &out,
            motion,
            Some(layers),
        )
        .await
        .unwrap();
        let early = frame(&t, &out, "0.050");
        let hold = frame(&t, &out, "0.450");
        let poster = image::open(&thumb).unwrap().to_rgb8();
        let diff = |a: &RgbImage, b: &RgbImage, x0: u32, y0: u32, x1: u32, y1: u32| {
            let mut sum = 0u64;
            for y in y0..y1 {
                for x in x0..x1 {
                    // Luma only: yuv420p subsampling smears chroma on the test pattern.
                    let luma = |p: &Rgb<u8>| {
                        (299 * p[0] as u64 + 587 * p[1] as u64 + 114 * p[2] as u64) / 1000
                    };
                    sum += luma(a.get_pixel(x, y)).abs_diff(luma(b.get_pixel(x, y)));
                }
            }
            sum as f64 / ((x1 - x0) * (y1 - y0)) as f64
        };
        // Corners are frame/background only: they never move or fade.
        assert!(
            diff(&early, &hold, 0, 0, 40, 30) < 3.,
            "{template:?} top-left moved"
        );
        assert!(
            diff(&early, &hold, 440, 240, 480, 270) < 3.,
            "{template:?} bottom-right moved"
        );
        // The headline is mid-slide early on and settles on the poster at the hold.
        assert!(
            diff(&early, &hold, 120, 100, 360, 170) > 6.,
            "{template:?} text did not move"
        );
        let settled = diff(&hold, &poster, 60, 40, 420, 230);
        if let Ok(dump) = std::env::var("HOOK_MOTION_DUMP") {
            for (name, img) in [("early", &early), ("hold", &hold), ("poster", &poster)] {
                img.save(Path::new(&dump).join(format!("{template:?}-{name}.png")))
                    .unwrap();
            }
            std::fs::copy(
                &text,
                Path::new(&dump).join(format!("{template:?}-text.png")),
            )
            .unwrap();
            std::fs::copy(&bg, Path::new(&dump).join(format!("{template:?}-bg.png"))).unwrap();
        }
        // The encoded test pattern differs from the PNG everywhere; the
        // still corner gives that noise floor.
        let noise = diff(&hold, &poster, 0, 0, 40, 30);
        let moving = diff(&early, &poster, 60, 40, 420, 230);
        assert!(
            settled < noise + 3. && settled + 3. < moving,
            "{template:?} hold differs from poster: {settled} vs moving {moving}"
        );
    }
}

#[tokio::test]
async fn broken_watermark_falls_back_and_silent_outro_concats() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    let t = tools(p).await;
    let video = p.join("source.mp4");
    let outro = p.join("silent.mp4");
    let bad = p.join("broken.png");
    let rendered = p.join("render.mp4");
    std::fs::write(&bad, b"not a PNG").unwrap();
    make_source(&t.ffmpeg, &video);
    execute(
        ffmpeg(&t.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=100x150:rate=10:duration=0.6",
                "-c:v",
                "libx264",
                "-an",
            ])
            .arg(&outro),
    );
    let mut config = PipelineConfig::new(t.clone(), p);
    config.render_timeout = std::time::Duration::from_secs(8);
    let pipe = Pipeline::new(config);
    let cancel = CancellationToken::new();
    pipe.render_one(
        &video,
        &Moment {
            start: 0.,
            end: 0.7,
            ..Default::default()
        },
        &[],
        &rendered,
        &RenderOptions {
            reframe: ReframeMode::BlurredFill,
            watermarks: vec![(
                Watermark {
                    file_path: "broken.png".into(),
                    ..Default::default()
                },
                bad,
            )],
            ..Default::default()
        },
        &cancel,
    )
    .await
    .unwrap();
    let before = probe_media(&t.ffprobe, &rendered).await.unwrap();
    pipe.append_outro(&rendered, &outro, &rendered, &cancel)
        .await
        .unwrap();
    let after = probe_media(&t.ffprobe, &rendered).await.unwrap();
    assert_eq!((after.width, after.height), (1080, 1920));
    assert!(after.has_audio);
    assert!((after.duration - before.duration - 0.6).abs() < 0.15);
}

#[cfg(unix)]
#[tokio::test]
async fn direct_editor_preview_starts_on_the_requested_frame_and_audio_in_one_encode() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let tools = tools(root).await;
    let input = root.join("long-gop.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=blue:s=960x800:r=25:d=2,drawbox=c=red:t=fill:enable='gte(t,1)'",
                "-f",
                "lavfi",
                "-i",
                "aevalsrc='0.6*sin(2*PI*if(lt(t,1),440,880)*t)':s=48000:d=2",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-g",
                "250",
                "-sc_threshold",
                "0",
                "-c:a",
                "aac",
                "-movflags",
                "+faststart",
            ])
            .arg(&input),
    );
    let content = Arc::new(std::fs::read(&input).unwrap());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/source.mp4", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let content = content.clone();
            tokio::spawn(async move {
                let mut stream = BufReader::new(stream);
                let mut start = 0;
                let mut end = content.len() - 1;
                let mut partial = false;
                loop {
                    let mut line = String::new();
                    if stream.read_line(&mut line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    if line.trim().is_empty() {
                        break;
                    }
                    let line = line.to_ascii_lowercase();
                    if let Some((from, to)) = line
                        .trim()
                        .strip_prefix("range: bytes=")
                        .and_then(|value| value.split_once('-'))
                    {
                        start = from.parse().unwrap();
                        end = to.parse::<usize>().unwrap_or(end).min(end);
                        partial = true;
                    }
                }
                if start > end {
                    return;
                }
                let status = if partial {
                    "206 Partial Content"
                } else {
                    "200 OK"
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nConnection: close\r\nAccept-Ranges: bytes\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{}\r\n\r\n",
                    end - start + 1, content.len(),
                );
                let stream = stream.get_mut();
                if stream.write_all(response.as_bytes()).await.is_ok() {
                    let _ = stream.write_all(&content[start..=end]).await;
                }
            });
        }
    });

    let mut config_tools = tools.clone();
    config_tools.ytdlp = root.join("yt-dlp");
    let json = serde_json::json!({
        "requested_formats": [
            {"url":url,"protocol":"http"},
            {"url":url,"protocol":"http"}
        ]
    });
    std::fs::write(&config_tools.ytdlp, format!("#!/bin/sh\ncase \" $* \" in *\" -j \"*720*) printf '%s\\n' '{json}' ;; *) exit 1 ;; esac\n")).unwrap();
    config_tools.ffmpeg = root.join("count-ffmpeg");
    let calls = root.join("encode-calls");
    std::fs::write(
        &config_tools.ffmpeg,
        format!(
            "#!/bin/sh\nprintf 'encode\\n' >> '{}'\nexec '{}' \"$@\"\n",
            calls.display(),
            tools.ffmpeg.display()
        ),
    )
    .unwrap();
    for path in [&config_tools.ytdlp, &config_tools.ffmpeg] {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let preview = Pipeline::new(PipelineConfig::new(config_tools, root))
        .run_editor_source(
            &EditorSourceRequest {
                url: "https://example.test/video".into(),
                start_sec: 1.,
                end_sec: 1.8,
                segments: None,
                editor_source_cache_scope: None,
                out_path: "preview.mp4".into(),
            },
            &CancellationToken::new(),
        )
        .await
        .unwrap();
    server.abort();

    assert_eq!(std::fs::read_to_string(&calls).unwrap(), "encode\n");
    assert_eq!(preview.height, 720);
    assert!((preview.duration_sec - 0.8).abs() < 0.05);
    let output = root.join(preview.file);
    let first = frame(&tools, &output, "0");
    assert_rgb(&first, first.width() / 2, first.height() / 2, [255, 0, 0]);
    let bytes = std::fs::read(&output).unwrap();
    let atom = |tag: &[u8]| bytes.windows(4).position(|window| window == tag).unwrap();
    assert!(atom(b"moov") < atom(b"mdat"));

    let streams = execute(
        Command::new(&tools.ffprobe)
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=codec_name,pix_fmt,start_time",
                "-of",
                "json",
            ])
            .arg(&output),
    );
    let probe: serde_json::Value = serde_json::from_slice(&streams.stdout).unwrap();
    assert_eq!(probe["streams"][0]["codec_name"], "h264");
    assert_eq!(probe["streams"][0]["pix_fmt"], "yuv420p");
    assert_eq!(probe["streams"][1]["codec_name"], "aac");
    for stream in probe["streams"].as_array().unwrap() {
        assert!(
            stream["start_time"]
                .as_str()
                .unwrap()
                .parse::<f64>()
                .unwrap()
                .abs()
                < 0.03
        );
    }
    let decoded = execute(ffmpeg(&tools.ffmpeg).arg("-i").arg(output).args([
        "-vn", "-t", "0.12", "-ar", "8000", "-ac", "1", "-f", "s16le", "pipe:1",
    ]));
    let samples: Vec<_> = decoded
        .stdout
        .chunks_exact(2)
        .map(|bytes| i16::from_le_bytes([bytes[0], bytes[1]]))
        .collect();
    let crossings = samples
        .windows(2)
        .filter(|pair| pair[0] <= 0 && pair[1] > 0)
        .count();
    assert!(
        crossings > 85,
        "expected the 880 Hz section at t=0, got {crossings} crossings"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn rendered_url_job_seeds_owner_scoped_primary_and_broll_previews() {
    use dartclip_core::editor_source_cache::{fingerprint, CACHE_DIRECTORY};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut tools = tools(root).await;
    let input = root.join("original.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=red:s=320x180:r=25:d=3",
                "-c:v",
                "libx264",
            ])
            .arg(&input),
    );
    tools.ytdlp = ytdlp_fixture_cp(root, &input);
    let primary = "https://example.test/primary";
    let secondary = "https://example.test/broll";
    let scope = "workspace:owner";
    let job = JobData::from_json(serde_json::json!({
        "jobId":"seeded", "url":primary, "editorSourceCacheScope":scope,
        "mode":"manual", "ranges":[{"start":1,"end":2}], "hookText":"Fixture",
        "captions":false, "normalizeAudio":false,
        "splitScreen":{"enabled":true,"ratio":"50:50","clips":[
            {"id":"broll","kind":"url","url":secondary,"startSec":0.5,"endSec":2.5}
        ]}
    }))
    .unwrap();
    let result = Pipeline::new(PipelineConfig::new(tools.clone(), root))
        .run_job(&job, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(result.clips.len(), 1);
    for (url, start, end, id) in [
        (primary, 1., 2., None),
        (secondary, 0.5, 2.5, Some("broll")),
    ] {
        let expected_fp = fingerprint(url, start, end, id, Some(scope));
        let cache = root.join(CACHE_DIRECTORY).join(&expected_fp);
        let meta: serde_json::Value =
            serde_json::from_slice(&std::fs::read(cache.join("meta.json")).unwrap()).unwrap();
        assert_eq!(meta["workspaceScope"], scope);
        assert_eq!(meta["url"], url);
        assert_eq!(meta["startSec"].as_f64(), Some(start));
        assert_eq!(meta["keyStartSec"].as_f64(), Some(start));
        assert_eq!(meta["keyEndSec"].as_f64(), Some(end));
        assert_eq!(meta["secondaryClipId"].as_str(), id);
        let derived_fp = fingerprint(
            meta["url"].as_str().unwrap(),
            meta["keyStartSec"].as_f64().unwrap(),
            meta["keyEndSec"].as_f64().unwrap(),
            meta["secondaryClipId"].as_str(),
            meta["workspaceScope"].as_str(),
        );
        assert_eq!(derived_fp, expected_fp);
        assert!((meta["endSec"].as_f64().unwrap() - end).abs() < 0.05);
        assert_eq!(
            std::fs::metadata(cache.join("source.mp4"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o644
        );
        assert_rgb(
            &frame(&tools, &cache.join("source.mp4"), "0"),
            20,
            20,
            [255, 0, 0],
        );
    }
}

fn packet_hashes(tools: &ToolPaths, path: &Path) -> Vec<String> {
    let out = execute(
        Command::new(&tools.ffprobe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_data_hash",
                "md5",
                "-show_entries",
                "packet=data_hash",
                "-of",
                "csv=p=0",
            ])
            .arg(path),
    );
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::to_owned)
        .collect()
}

fn decode_errors(tools: &ToolPaths, path: &Path) -> String {
    let out = execute(
        ffmpeg(&tools.ffmpeg)
            .arg("-i")
            .arg(path)
            .args(["-f", "null", "-"]),
    );
    String::from_utf8_lossy(&out.stderr).trim().to_owned()
}

#[tokio::test]
async fn hook_intro_and_outro_stream_copy_the_clip_or_fall_back_to_a_re_encode() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    let t = tools(p).await;
    let outro = p.join("outro.mp4");
    execute(
        ffmpeg(&t.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=100x150:rate=10:duration=0.6",
            ])
            .args(["-c:v", "libx264", "-an"])
            .arg(&outro),
    );
    let pipe = Pipeline::new(PipelineConfig::new(t.clone(), p));
    let cancel = CancellationToken::new();
    // `copyable` matches render_window's encoder settings; yuv444p can never be stream-copied.
    for (name, copyable, pix_fmt) in [("copy", true, "yuv420p"), ("fallback", false, "yuv444p")] {
        let clip = p.join(format!("{name}.mp4"));
        execute(
            ffmpeg(&t.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc2=size=480x270:rate=10:duration=2.4",
                ])
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=660:sample_rate=48000:duration=2.4",
                ])
                .args([
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", pix_fmt,
                ])
                .args(["-c:a", "aac", "-shortest"])
                .arg(&clip),
        );
        let clip_packets = packet_hashes(&t, &clip);
        let before = probe_media(&t.ffprobe, &clip).await.unwrap();

        let cover = p.join(format!("{name}-cover.png"));
        let thumb = p.join(format!("{name}-hook.png"));
        extract_cover_frame(&t.ffmpeg, &clip, 0., 2.4, &cover)
            .await
            .unwrap();
        render_hook_thumbnail(&cover, "Wait for it", 480, 270, None, fonts(), &thumb).unwrap();
        let intro = p.join(format!("{name}-intro.mp4"));
        prepend_hook_intro(
            &t.ffmpeg,
            &t.ffprobe,
            &clip,
            &thumb,
            480,
            270,
            &intro,
            HookMotion::default(),
            None,
        )
        .await
        .unwrap();
        let outroed = p.join(format!("{name}-outro.mp4"));
        pipe.append_outro(&clip, &outro, &outroed, &cancel)
            .await
            .unwrap();

        for (out, extra) in [(&intro, 0.9), (&outroed, 0.6)] {
            assert_eq!(decode_errors(&t, out), "", "{name} {out:?} decodes cleanly");
            let after = probe_media(&t.ffprobe, out).await.unwrap();
            assert!(after.has_audio, "{name} {out:?}");
            assert_eq!((after.width, after.height), (480, 270));
            assert!(
                (after.duration - before.duration - extra).abs() < 0.15,
                "{name} {out:?}: {before:?} -> {after:?}"
            );
        }
        // Stream copy keeps the clip packets bit for bit; a re-encode cannot. The
        // first packet of each joined file gains in-band SPS/PPS from the concat demuxer.
        let intro_packets = packet_hashes(&t, &intro);
        let outro_packets = packet_hashes(&t, &outroed);
        let n = clip_packets.len();
        assert_eq!(
            intro_packets.ends_with(&clip_packets[1..]),
            copyable,
            "{name} intro copy"
        );
        assert_eq!(
            outro_packets.get(1..n) == Some(&clip_packets[1..]),
            copyable,
            "{name} outro copy"
        );
        // The intro keeps the 40ms fade-in on the clip audio and silence before it.
        let pcm = execute(
            ffmpeg(&t.ffmpeg)
                .arg("-i")
                .arg(&intro)
                .args(["-t", "0.8", "-vn", "-ac", "1", "-f", "s16le", "pipe:1"]),
        )
        .stdout;
        assert!(pcm
            .chunks_exact(2)
            .all(|s| i16::from_le_bytes([s[0], s[1]]).unsigned_abs() < 10));
    }
}

#[tokio::test]
async fn live_hook_positions_clear_subtitles_and_facecam_in_portrait() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut tools = tools(root).await;
    let source = root.join("source.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=green:size=320x180:rate=30:duration=8",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=8",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&source),
    );
    std::fs::write(
        source.with_extension("vtt"),
        "WEBVTT\n\n00:00.000 --> 00:01.900\nExample subtitle\n\n00:05.000 --> 00:07.900\nExample subtitle\n",
    )
    .unwrap();
    tools.ytdlp = ytdlp_fixture_cp(root, &source);
    let mut config = PipelineConfig::new(tools.clone(), root);
    config.font_dir = Some(fonts());
    config.filter_threads = Some(1);
    let pipeline = Pipeline::new(config);
    let cases = [
        ("top", "top", false, false, false, 0.15),
        ("middle", "middle", false, false, false, 0.5),
        ("bottom", "bottom", false, false, false, 0.6216667),
        ("facecam", "bottom", true, false, false, 0.535),
        ("zoom", "bottom", false, true, false, 0.6216667),
        ("timed-badge", "bottom", false, false, true, 0.6216667),
        ("full-badge", "bottom", false, false, true, 0.585),
    ];
    for (id, position, facecam, zoom, badge, expected) in cases {
        let mut payload = serde_json::json!({
            "jobId":id, "url":"https://example.test/source.mp4", "mode":"manual",
            "aspectRatio":"9:16", "captions":true, "transcriptSource":"youtube",
            "captionStyle":{"primaryColor":"#FF00FF","highlightColor":"#FF00FF","animate":false},
            "hookBanner":true, "hookDisplayMode":"live_overlay",
            "hookOverlayPosition":position, "hookOverlayDuration":"full_clip", "normalizeAudio":false,
            "ranges":[{"start":0,"end":2,"hookText":"WATCH"}],
        });
        if facecam {
            payload["facecamLayout"] = serde_json::json!({
                "facecam":{"x":0.05,"y":0.1,"w":0.3,"h":0.4},
                "content":{"x":0.55,"y":0.4,"w":0.35,"h":0.5},
                "ratio":0.62,"swap":false,
            });
        }
        if zoom {
            payload["hookMotion"] = serde_json::json!({"entrance":"zoom","exit":"none"});
        }
        if badge {
            payload["microPrompt"] = serde_json::json!({"presetId":"rating","enabled":true});
            payload["ranges"][0]["end"] = serde_json::json!(8);
        }
        if id == "timed-badge" {
            payload["hookOverlayDuration"] = serde_json::json!(3.2);
        }
        let job = JobData::from_json(payload).unwrap();
        let result = pipeline
            .run_job(&job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        let output = root.join(id).join(&result.clips[0].file);
        let timestamps = if zoom {
            &["0.10", "0.60"][..]
        } else if id == "full-badge" {
            &["0.60", "5.60"][..]
        } else {
            &["0.60"][..]
        };
        for &time in timestamps {
            let img = frame(&tools, &output, time);
            assert_eq!(img.dimensions(), (1080, 1920));
            let rows = |matches: fn(&Rgb<u8>) -> bool, range: std::ops::Range<u32>| {
                let mut bounds: Option<(u32, u32)> = None;
                for (_, y, _) in img
                    .enumerate_pixels()
                    .filter(|(_, y, p)| range.contains(y) && matches(p))
                {
                    bounds = Some((bounds.map_or(y, |(first, _)| first), y));
                }
                bounds.unwrap_or_else(|| panic!("missing layer in {id} at {time}s"))
            };
            let anchor = 1920. * expected;
            let (hook_lower, hook_upper) = if time == "5.60" {
                (998, 1250)
            } else {
                (anchor as u32 - 165, anchor as u32 + if position == "top" { 260 } else { 165 })
            };
            let hook = rows(
                |p| p[0] > 70 && p[1] > 70 || p[1] < 65 && p[2] < 120,
                hook_lower..hook_upper,
            );
            let caption = rows(|p| p[0] > 150 && p[1] < 75 && p[2] > 150, 0..1920);
            let measured = if position == "top" {
                f64::from(hook.0)
            } else {
                f64::from(hook.0 + hook.1) / 2.
            };
            eprintln!("{id} at {time}s: headline rows {}..{}, caption rows {}..{}, anchor {measured:.1}/{anchor:.1}px", hook.0, hook.1, caption.0, caption.1);
            if position == "top" {
                assert!((anchor..anchor + 40.).contains(&measured));
            } else {
                assert!((measured - anchor).abs() < 18.);
            }
            assert!(hook.1 < caption.0 || caption.1 < hook.0);
            assert!(hook.1 < 1651);
            if facecam {
                assert!(hook.1 < 1190);
            }
        }
        if id == "timed-badge" {
            let late = frame(&tools, &output, "5.60");
            assert!(late.enumerate_pixels().any(|(_, y, p)| (1260..1382).contains(&y) && p.0.iter().all(|&v| v > 150)));
            assert!(!late.enumerate_pixels().any(|(_, y, p)| (1070..1250).contains(&y) && p[0] > 70 && p[1] > 70));
        }
    }
}

#[tokio::test]
async fn live_banner_zoom_entrance_and_slide_exit_animate_then_settle() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let tools = tools(root).await;
    std::fs::create_dir(root.join("media")).unwrap();
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=green:size=180x320:rate=30:duration=3",
            ])
            .args(["-f", "lavfi", "-i", "sine=frequency=440:duration=3"])
            .args(["-c:v", "libx264", "-c:a", "aac", "-shortest"])
            .arg(root.join("media/input.mp4")),
    );
    let mut config = PipelineConfig::new(tools.clone(), root);
    config.font_dir = Some(fonts());
    let job = JobData::from_json(serde_json::json!({
        "jobId": "motion", "mode": "manual",
        "primarySource": {"kind": "upload", "filePath": "media/input.mp4"},
        "ranges": [{"start": 0, "end": 3, "hookText": "Watch the left foot"}],
        "hookBanner": true, "hookTemplate": "paper_cut", "captions": false, "normalizeAudio": false,
        "hookDisplayMode": "live_overlay", "hookOverlayDuration": 2.5,
        "hookMotion": {"entrance": "zoom", "exit": "slide"},
    }))
    .unwrap();
    Pipeline::new(config)
        .run_job(&job, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    let clip = root.join("motion/clip-01.mp4");
    // Banner pixels: anything that is not the green background, in the banner rows.
    let banner = |at: &str| {
        let img = frame(&tools, &clip, at);
        let (w, h) = img.dimensions();
        let pixels: Vec<u32> = img
            .enumerate_pixels()
            .filter(|(_, y, p)| {
                (0.12..0.32).contains(&(*y as f64 / f64::from(h)))
                    && (p[0] > 60 || p[1].abs_diff(128) > 40 || p[2] > 60)
            })
            .map(|(x, _, _)| x)
            .collect();
        let centroid =
            pixels.iter().map(|&x| f64::from(x)).sum::<f64>() / pixels.len().max(1) as f64;
        (pixels.len(), centroid / f64::from(w))
    };
    let (early, _) = banner("0.050");
    let (settled, rest_x) = banner("0.600");
    let (leaving, leave_x) = banner("2.400");
    let (gone, _) = banner("2.800");
    assert!(settled > 500, "banner missing: {settled}");
    // Zoom starts at ~93% scale: visibly fewer banner pixels than at rest.
    assert!(
        (early as f64) < settled as f64 * 0.97,
        "zoom did not grow: {early} vs {settled}"
    );
    // Slide exit moves right while fading.
    assert!(
        leave_x > rest_x + 0.03,
        "slide did not move: {rest_x} -> {leave_x}"
    );
    assert!(leaving < settled);
    assert_eq!(gone, 0);
}

/// Minimal OpenAI-style chat endpoint; returns every prompt it saw.
#[cfg(unix)]
async fn llm_fixture(
    reply: fn(&str) -> String,
) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let prompts = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = prompts.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let seen = seen.clone();
            tokio::spawn(async move {
                let mut stream = BufReader::new(stream);
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    if stream.read_line(&mut line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    if line.trim().is_empty() {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; length];
                stream.read_exact(&mut body).await.unwrap();
                let body: Value = serde_json::from_slice(&body).unwrap_or_default();
                let prompt = body["messages"]
                    .as_array()
                    .and_then(|m| m.last())
                    .map(|m| m["content"].to_string())
                    .unwrap_or_default();
                let content = reply(&prompt);
                seen.lock().unwrap().push(prompt);
                let payload =
                    serde_json::json!({"choices":[{"message":{"content":content}}]}).to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                let _ = stream.get_mut().write_all(response.as_bytes()).await;
            });
        }
    });
    (base, prompts)
}

#[cfg(unix)]
#[tokio::test]
async fn manual_split_without_captions_keeps_the_transcript_for_social_captions() {
    use dartclip_core::llm::{LlmClient, LlmConfig, LlmEndpoint};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut tools = tools(root).await;
    let (primary, secondary) = (root.join("primary.mp4"), root.join("secondary.mp4"));
    for (path, color) in [(&primary, "red"), (&secondary, "blue")] {
        execute(
            ffmpeg(&tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("color={color}:s=320x180:r=30:d=3"),
                ])
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:sample_rate=44100:duration=3",
                ])
                .args(["-c:v", "libx264", "-c:a", "aac", "-shortest"])
                .arg(path),
        );
    }
    tools.ytdlp = ytdlp_fixture_cp(root, &primary);
    let (base, prompts) = llm_fixture(|prompt| {
        if !prompt.contains("Tulis caption sosial") {
            return "[]".into();
        }
        // Echo whether the clip's words reached the prompt.
        let caption = if prompt.contains("Kickoff starts now") {
            "Kickoff starts now."
        } else {
            "Klip Menit 00:00, Dua Menit Penuh"
        };
        serde_json::json!([{"index": 0, "caption": caption, "hashtags": ["clip"]}]).to_string()
    })
    .await;
    let llm = LlmClient::new(LlmConfig {
        primary: LlmEndpoint {
            base_url: base,
            api_key: "test-key".into(),
            model: "fixture".into(),
        },
        refine: false,
        ..LlmConfig::default()
    })
    .unwrap();
    let mut config = PipelineConfig::new(tools.clone(), root);
    config.font_dir = Some(fonts());
    let pipeline = Pipeline::new(config).with_llm(llm);
    let job = |id: &str| {
        JobData::from_json(serde_json::json!({
            "jobId": id, "url": "https://example.test/primary.mp4", "mode": "manual",
            "captions": false, "transcriptSource": "youtube", "normalizeAudio": false,
            "splitScreen": {
                "enabled": true, "ratio": "50:50", "matchMode": "sequential",
                "clips": [{"id": "broll", "kind": "upload", "label": "Crowd reaction", "filePath": "secondary.mp4"}],
            },
            "ranges": [{
                "start": 0.5, "end": 2.5,
                "splitTimeline": [{"atStart": 0, "atEnd": 2, "clipId": "broll", "sourceStartSec": 0}],
            }],
        }))
        .unwrap()
    };
    std::fs::write(
        primary.with_extension("vtt"),
        "WEBVTT\n\n00:00.800 --> 00:02.000\nKickoff starts now\n",
    )
    .unwrap();
    let with_subs = pipeline
        .run_job(&job("subs"), &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    let clip = &with_subs.clips[0];
    assert_eq!(clip.transcript.as_deref(), Some("Kickoff starts now"));
    assert_eq!(clip.caption.as_deref(), Some("Kickoff starts now."));

    // No subtitles, no STT: the placeholder title alone must not reach the LLM.
    std::fs::remove_file(primary.with_extension("vtt")).unwrap();
    let asked = prompts.lock().unwrap().len();
    let bare = pipeline
        .run_job(&job("bare"), &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    let clip = &bare.clips[0];
    assert!(
        dartclip_core::llm::is_placeholder_title(&clip.title),
        "{}",
        clip.title
    );
    assert_eq!(clip.transcript, None);
    assert_eq!(clip.caption, None);
    assert!(!prompts.lock().unwrap()[asked..]
        .iter()
        .any(|p| p.contains("Tulis caption sosial")));
}

#[cfg(unix)]
#[tokio::test]
async fn render_source_cache_real_ffmpeg_parity_watermark_move_corruption_and_preview_isolation() {
    use dartclip_core::editor_source_cache::{fingerprint, CACHE_DIRECTORY};
    use dartclip_core::render_source_cache::CookieSource;
    use sha2::{Digest, Sha256};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let clips_dir = root.join("clips");
    let work_dir = root.join("work");
    std::fs::create_dir_all(&clips_dir).unwrap();
    std::fs::create_dir_all(&work_dir).unwrap();

    let mut tools = tools(root).await;

    let seg_blue = root.join("seg_blue.mp4");
    let seg_red = root.join("seg_red.mp4");
    let seg_yellow = root.join("seg_yellow.mp4");
    for (seg, color, freq) in [
        (&seg_blue, "blue", "440"),
        (&seg_red, "red", "880"),
        (&seg_yellow, "yellow", "660"),
    ] {
        execute(
            ffmpeg(&tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("color={color}:s=360x640:r=30:d=2"),
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("sine=frequency={freq}:sample_rate=44100:duration=2"),
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-g",
                    "15",
                    "-c:a",
                    "aac",
                    "-shortest",
                ])
                .arg(seg),
        );
    }
    let concat_list = root.join("scenes.txt");
    std::fs::write(
        &concat_list,
        format!(
            "file '{}'\nfile '{}'\nfile '{}'\n",
            seg_blue.display(),
            seg_red.display(),
            seg_yellow.display()
        ),
    )
    .unwrap();
    let source_media = root.join("scene_source.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                concat_list.to_str().unwrap(),
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-g",
                "15",
                "-c:a",
                "aac",
            ])
            .arg(&source_media),
    );

    let downloads_log = root.join("downloads.log");
    let ytdlp = root.join("yt-dlp-counting");
    std::fs::write(
        &ytdlp,
        format!(
            r#"#!/bin/sh
all_args="$*"
ffmpeg=""
section=""
out=""
skip=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -j) printf '%s\n' '{{"protocol":"https","live_status":"not_live","duration":6.0}}'; exit 0;;
    --skip-download) skip=1; shift;;
    --ffmpeg-location) ffmpeg="$2"; shift 2;;
    --download-sections) section="$2"; shift 2;;
    -o) out="$2"; shift 2;;
    *) shift;;
  esac
done
[ -n "$ffmpeg" ] || ffmpeg=ffmpeg
if [ -n "$skip" ]; then
  printf '%s\n' '{{"protocol":"https","live_status":"not_live","duration":6.0}}'
  exit 0
fi
printf '%s\n' "$all_args" >> "{log}"
dest="${{out%.*}}.mp4"
if [ -n "$section" ]; then
  start=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
  end=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
  "$ffmpeg" -y -ss "$start" -to "$end" -i "{src}" -c:v libx264 -pix_fmt yuv420p -g 15 -c:a aac "$dest"
else
  cp "{src}" "$dest"
fi
"#,
            log = downloads_log.display(),
            src = source_media.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ytdlp, std::fs::Permissions::from_mode(0o755)).unwrap();
    tools.ytdlp = ytdlp;

    let wm_dir = clips_dir.join("watermarks");
    std::fs::create_dir_all(&wm_dir).unwrap();
    let mut wm = RgbaImage::new(120, 120);
    for px in wm.pixels_mut() {
        *px = Rgba([0, 255, 0, 255]);
    }
    wm.save(wm_dir.join("wm.png")).unwrap();

    // Plant a poisoned magenta preview inside .editor-source/cache for the exact same URL/window/scope
    // to prove export renders NEVER read .editor-source/cache.
    let url = "https://example.test/scene-vod";
    let scope = "workspace:owner-real";
    let preview_dir =
        clips_dir
            .join(CACHE_DIRECTORY)
            .join(fingerprint(url, 2.0, 4.0, None, Some(scope)));
    std::fs::create_dir_all(&preview_dir).unwrap();
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=magenta:s=360x640:r=30:d=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=220:sample_rate=44100:duration=2",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(preview_dir.join("source.mp4")),
    );
    std::fs::write(
        preview_dir.join("meta.json"),
        serde_json::to_vec(&serde_json::json!({
            "url": url,
            "startSec": 2.0,
            "endSec": 4.0,
            "durationSec": 2.0,
            "reachedEof": false,
            "workspaceScope": scope,
        }))
        .unwrap(),
    )
    .unwrap();

    let make_pipeline = || {
        let mut cfg = PipelineConfig::new(tools.clone(), &clips_dir);
        cfg.temp_root = Some(work_dir.clone());
        cfg.font_dir = Some(fonts());
        cfg.render_source_cache.min_free_bytes_override = Some(0);
        cfg.render_source_cache.cookie_source = CookieSource::Fixed(None);
        cfg.render_source_cache.ytdlp_config_paths_override = Some(vec![]);
        cfg.render_source_cache.external_auth_env_override = Some(false);
        Pipeline::new(cfg)
    };

    let build_job = |job_id: &str, wm_x: f64, wm_y: f64| {
        JobData::from_json(serde_json::json!({
            "jobId": job_id,
            "url": url,
            "editorSourceCacheScope": scope,
            "mode": "manual",
            "aspectRatio": "9:16",
            "reframe": "center_crop",
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 2.0, "end": 4.0, "title": "Red Scene"}],
            "watermark": {
                "filePath": "watermarks/wm.png",
                "x": wm_x,
                "y": wm_y,
                "scale": 0.25,
                "opacity": 1.0
            }
        }))
        .unwrap()
    };

    let dl_count = || {
        std::fs::read_to_string(&downloads_log)
            .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
            .unwrap_or(0)
    };
    let framemd5 = |video: &Path| -> String {
        let out = execute(
            ffmpeg(&tools.ffmpeg)
                .args(["-i"])
                .arg(video)
                .args(["-map", "0:v:0", "-f", "framemd5", "-"]),
        );
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter(|l| !l.starts_with('#'))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let audio_hash = |video: &Path| -> String {
        let out = execute(ffmpeg(&tools.ffmpeg).args(["-i"]).arg(video).args([
            "-map",
            "0:a:0",
            "-f",
            "s16le",
            "-acodec",
            "pcm_s16le",
            "-ar",
            "44100",
            "-ac",
            "2",
            "-",
        ]));
        assert!(!out.stdout.is_empty());
        format!("{:x}", Sha256::digest(&out.stdout))
    };

    let cold_res = make_pipeline()
        .run_job(
            &build_job("cold-1", 0.05, 0.05),
            &CancellationToken::new(),
            |_| async {},
        )
        .await
        .unwrap();
    assert_eq!(dl_count(), 1);
    let cold_clip = clips_dir.join("cold-1").join(&cold_res.clips[0].file);
    let cold_info = probe_media(&tools.ffprobe, &cold_clip).await.unwrap();
    let cold_frames = framemd5(&cold_clip);
    let cold_audio = audio_hash(&cold_clip);

    // Center pixel must be RED (from real 2..4s scene), NOT magenta from .editor-source/cache!
    let cold_mid = frame(&tools, &cold_clip, "0.5");
    assert_rgb(&cold_mid, 540, 960, [255, 0, 0]);
    // Top-left watermark region (around x=1080*0.05 + 60, y=1920*0.05 + 60) must be GREEN, bottom-right RED.
    assert_rgb(&cold_mid, 120, 160, [0, 255, 0]);
    assert_rgb(&cold_mid, 920, 1680, [255, 0, 0]);

    let warm_same_res = make_pipeline()
        .run_job(
            &build_job("warm-same", 0.05, 0.05),
            &CancellationToken::new(),
            |_| async {},
        )
        .await
        .unwrap();
    assert_eq!(
        dl_count(),
        1,
        "warm identical render must reuse cached section"
    );
    let warm_same_clip = clips_dir
        .join("warm-same")
        .join(&warm_same_res.clips[0].file);
    let warm_same_info = probe_media(&tools.ffprobe, &warm_same_clip).await.unwrap();
    assert_eq!(warm_same_info, cold_info);
    assert_eq!(framemd5(&warm_same_clip), cold_frames);
    assert_eq!(audio_hash(&warm_same_clip), cold_audio);

    let warm_moved_res = make_pipeline()
        .run_job(
            &build_job("warm-moved", 0.72, 0.80),
            &CancellationToken::new(),
            |_| async {},
        )
        .await
        .unwrap();
    assert_eq!(
        dl_count(),
        1,
        "moving watermark must reuse cached source with 0 downloads"
    );
    let warm_moved_clip = clips_dir
        .join("warm-moved")
        .join(&warm_moved_res.clips[0].file);
    let warm_moved_info = probe_media(&tools.ffprobe, &warm_moved_clip).await.unwrap();
    assert_eq!(warm_moved_info, cold_info);
    assert_eq!(audio_hash(&warm_moved_clip), cold_audio);
    assert_ne!(framemd5(&warm_moved_clip), cold_frames);

    let moved_mid = frame(&tools, &warm_moved_clip, "0.5");
    assert_rgb(&moved_mid, 540, 960, [255, 0, 0]);
    assert_rgb(&moved_mid, 120, 160, [255, 0, 0]);
    assert_rgb(&moved_mid, 880, 1620, [0, 255, 0]);

    let entries_dir = clips_dir.join(".render-source-cache/v1/entries");
    let entry_dir = std::fs::read_dir(&entries_dir)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    std::fs::write(entry_dir.join("media.mp4"), b"CORRUPTED_NOT_PLAYABLE_MP4").unwrap();

    let recover_res = make_pipeline()
        .run_job(
            &build_job("warm-recover", 0.05, 0.05),
            &CancellationToken::new(),
            |_| async {},
        )
        .await
        .unwrap();
    assert_eq!(
        dl_count(),
        2,
        "corrupt cache entry must self-heal via re-download"
    );
    let recover_clip = clips_dir
        .join("warm-recover")
        .join(&recover_res.clips[0].file);
    assert_eq!(framemd5(&recover_clip), cold_frames);
    assert_eq!(audio_hash(&recover_clip), cold_audio);

    run_superset_pts_parity_matrix(root, &tools, &framemd5).await;
}

#[cfg(unix)]
async fn run_superset_pts_parity_matrix(
    base_root: &Path,
    base_tools: &ToolPaths,
    framemd5: &dyn Fn(&Path) -> String,
) {
    use dartclip_core::{
        llm::{self, LlmClient},
        models::MediaCutSegment,
        render_source_cache::{CookieSource, RenderSourceCacheScope},
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let root = base_root.join("superset-matrix");
    let clips_dir = root.join("clips");
    let work_dir = root.join("work");
    std::fs::create_dir_all(&clips_dir).unwrap();
    std::fs::create_dir_all(&work_dir).unwrap();

    // 1. Build real lossless long-GOP fixtures with unique timestamp-dependent frames (testsrc)
    // and gated 1000 Hz audio impulses strictly inside [6.50..7.00s) and [18.50..19.00s).
    let src_cfr30 = root.join("master_cfr30.mp4");
    execute(
        ffmpeg(&base_tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc=s=360x640:r=30:d=24",
                "-f",
                "lavfi",
                "-i",
                "aevalsrc=0.75*sin(2*PI*1000*t)*(between(t\\,6.5\\,7.0)+between(t\\,18.5\\,19.0)):s=44100:c=stereo:d=24",
                "-c:v",
                "libx264",
                "-crf",
                "0",
                "-preset",
                "ultrafast",
                "-pix_fmt",
                "yuv420p",
                "-g",
                "90",
                "-video_track_timescale",
                "15360",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-ar",
                "44100",
                "-movflags",
                "+faststart",
            ])
            .arg(&src_cfr30),
    );

    // Separate video-only + audio-only adaptive tracks from the same lossless master.
    let src_sep_v = root.join("master_sep_v.mp4");
    let src_sep_a = root.join("master_sep_a.m4a");
    execute(
        ffmpeg(&base_tools.ffmpeg)
            .args(["-i"])
            .arg(&src_cfr30)
            .args(["-an", "-c:v", "copy"])
            .arg(&src_sep_v),
    );
    execute(
        ffmpeg(&base_tools.ffmpeg)
            .args(["-i"])
            .arg(&src_cfr30)
            .args(["-vn", "-c:a", "copy"])
            .arg(&src_sep_a),
    );

    // Fractional 30000/1001 (~29.97 fps) long-GOP lossless fixture.
    let src_ntsc = root.join("master_2997.mp4");
    execute(
        ffmpeg(&base_tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "testsrc=s=360x640:r=30000/1001:d=14",
                "-f",
                "lavfi",
                "-i",
                "aevalsrc=0.6*sin(2*PI*880*t)*between(t\\,6.5\\,7.0):s=44100:c=stereo:d=14",
                "-c:v",
                "libx264",
                "-crf",
                "0",
                "-preset",
                "ultrafast",
                "-pix_fmt",
                "yuv420p",
                "-g",
                "90",
                "-video_track_timescale",
                "30000",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-ar",
                "44100",
            ])
            .arg(&src_ntsc),
    );

    // Non-zero stream start (`format.start_time ~ 1.477s`) lossless fixture.
    let src_nonzero = root.join("master_nonzero.mp4");
    execute(
        ffmpeg(&base_tools.ffmpeg)
            .args(["-i"])
            .arg(&src_cfr30)
            .args([
                "-t",
                "14",
                "-c",
                "copy",
                "-output_ts_offset",
                "1.477",
                "-muxpreload",
                "0",
                "-muxdelay",
                "0",
            ])
            .arg(&src_nonzero),
    );

    // No-audio lossless fixture and short 9.0s EOF fixture.
    let src_noaudio = root.join("master_noaudio.mp4");
    execute(
        ffmpeg(&base_tools.ffmpeg)
            .args(["-i"])
            .arg(&src_cfr30)
            .args(["-t", "14", "-an", "-c:v", "copy"])
            .arg(&src_noaudio),
    );
    let src_short = root.join("master_short9.mp4");
    execute(
        ffmpeg(&base_tools.ffmpeg)
            .args(["-i"])
            .arg(&src_cfr30)
            .args(["-t", "9", "-c", "copy"])
            .arg(&src_short),
    );

    // Secondary B-roll fixture: BLUE on [0..4s), LIME on [4..12s).
    let broll_blue = root.join("broll_blue.mp4");
    let broll_lime = root.join("broll_lime.mp4");
    let src_broll = root.join("master_broll.mp4");
    for (p, color, dur) in [(&broll_blue, "blue", "4"), (&broll_lime, "lime", "8")] {
        execute(
            ffmpeg(&base_tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("color={color}:s=360x320:r=30:d={dur}"),
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("anullsrc=r=44100:cl=stereo:d={dur}"),
                    "-c:v",
                    "libx264",
                    "-crf",
                    "0",
                    "-preset",
                    "ultrafast",
                    "-pix_fmt",
                    "yuv420p",
                    "-g",
                    "60",
                    "-video_track_timescale",
                    "15360",
                    "-c:a",
                    "aac",
                    "-shortest",
                ])
                .arg(p),
        );
    }
    let broll_concat = root.join("broll_concat.txt");
    std::fs::write(
        &broll_concat,
        format!(
            "file '{}'\nfile '{}'\n",
            broll_blue.display(),
            broll_lime.display()
        ),
    )
    .unwrap();
    execute(
        ffmpeg(&base_tools.ffmpeg)
            .args([
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                broll_concat.to_str().unwrap(),
                "-c",
                "copy",
            ])
            .arg(&src_broll),
    );

    // 2. Install transport-faithful yt-dlp harness recording and classifying every invocation:
    //    `all_invocations.log` (every subprocess call) vs `media_downloads.log` (actual media downloads).
    let all_log = root.join("all_ytdlp.log");
    let media_log = root.join("media_ytdlp.log");
    let probe_log = root.join("probe_ytdlp.log");
    let ytdlp_pts = root.join("yt-dlp-lossless-pts");
    std::fs::write(
        &ytdlp_pts,
        format!(
            r#"#!/bin/sh
set -e
all_args="$*"
printf '%s\n' "$all_args" >> "{all_log}"
ffmpeg_bin=""
section=""
out=""
skip=0
is_json=0
is_print=0
print_fmt=""
force_kf=0
ff_o=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --ffmpeg-location) ffmpeg_bin="$2"; shift 2 ;;
    --download-sections) section="$2"; shift 2 ;;
    --skip-download) skip=1; shift ;;
    -j|--dump-single-json) is_json=1; shift ;;
    --print) is_print=1; print_fmt="$2"; shift 2 ;;
    --force-keyframes-at-cuts) force_kf=1; shift ;;
    --downloader-args)
      case "$2" in
        ffmpeg_o:*) ff_o="${{2#ffmpeg_o:}}" ;;
      esac
      shift 2 ;;
    -o) out="$2"; shift 2 ;;
    --) shift; url="$1"; shift ;;
    *) url="$1"; shift ;;
  esac
done
[ -n "$ffmpeg_bin" ] || ffmpeg_bin="{default_ffmpeg}"
case "$url" in
  *ntsc*) src="{ntsc}"; dur="14.0"; dual=0; has_a=1 ;;
  *nonzero*) src="{nonzero}"; dur="14.0"; dual=0; has_a=1 ;;
  *noaudio*) src="{noaudio}"; dur="14.0"; dual=0; has_a=0 ;;
  *short9*) src="{short9}"; dur="9.0"; dual=0; has_a=1 ;;
  *broll*) src="{broll}"; dur="12.0"; dual=0; has_a=1 ;;
  *dual*) src="{sep_v}"; dur="24.0"; dual=1; has_a=1 ;;
  *) src="{cfr30}"; dur="24.0"; dual=0; has_a=1 ;;
esac
if [ "$skip" -eq 1 ]; then
  printf '%s\n' "$all_args" >> "{probe_log}"
  if [ "$is_print" -eq 1 ]; then
    case "$print_fmt" in
      *live_status*)
        printf '{{"id":"ytpad123456","live_status":"not_live","is_live":false,"duration":%s}}\n' "$dur"
        ;;
      *)
        printf '%s\n' "$dur"
        ;;
    esac
    exit 0
  fi
  if [ "$is_json" -eq 1 ]; then
    printf '{{"protocol":"https","live_status":"not_live","duration":%s}}\n' "$dur"
    exit 0
  fi
  if [ -n "$out" ]; then
    printf 'WEBVTT\n\n00:00:00.500 --> 00:00:23.500\nSample transcript line for parity check\n' > "${{out%.*}}.en.vtt"
  fi
  exit 0
fi
printf '%s\n' "$all_args" >> "{media_log}"
dest="${{out%.*}}.mp4"
if [ -n "$section" ]; then
  s=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
  e=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
  span=$(awk -v s="$s" -v e="$e" 'BEGIN {{ printf "%.6f", e - s }}')
  # shellcheck disable=SC2086
  if [ "$dual" -eq 1 ]; then
    if [ "$force_kf" -eq 1 ]; then
      "$ffmpeg_bin" -y -hide_banner -loglevel error -ss "$s" -t "$span" -i "{sep_v}" -ss "$s" -t "$span" -i "{sep_a}" -map 0:v:0 -map 1:a:0 $ff_o -c:v libx264 -crf 0 -pix_fmt yuv420p -c:a aac -b:a 192k -f mp4 "$dest"
    else
      "$ffmpeg_bin" -y -hide_banner -loglevel error -ss "$s" -t "$span" -i "{sep_v}" -ss "$s" -t "$span" -i "{sep_a}" -map 0:v:0 -map 1:a:0 $ff_o -c copy -f mp4 "$dest"
    fi
  elif [ "$force_kf" -eq 1 ]; then
    if [ "$has_a" -eq 1 ]; then
      "$ffmpeg_bin" -y -hide_banner -loglevel error -ss "$s" -t "$span" -i "$src" $ff_o -c:v libx264 -crf 0 -pix_fmt yuv420p -c:a aac -b:a 192k -f mp4 "$dest"
    else
      "$ffmpeg_bin" -y -hide_banner -loglevel error -ss "$s" -t "$span" -i "$src" $ff_o -c:v libx264 -crf 0 -pix_fmt yuv420p -f mp4 "$dest"
    fi
  else
    "$ffmpeg_bin" -y -hide_banner -loglevel error -ss "$s" -t "$span" -i "$src" $ff_o -c copy -f mp4 "$dest"
  fi
else
  if [ "$dual" -eq 1 ]; then
    "$ffmpeg_bin" -y -hide_banner -loglevel error -i "{sep_v}" -i "{sep_a}" -map 0:v:0 -map 1:a:0 -c copy -f mp4 "$dest"
  else
    cp "$src" "$dest"
  fi
fi
"#,
            all_log = all_log.display(),
            media_log = media_log.display(),
            probe_log = probe_log.display(),
            default_ffmpeg = base_tools.ffmpeg.display(),
            cfr30 = src_cfr30.display(),
            sep_v = src_sep_v.display(),
            sep_a = src_sep_a.display(),
            ntsc = src_ntsc.display(),
            nonzero = src_nonzero.display(),
            noaudio = src_noaudio.display(),
            short9 = src_short.display(),
            broll = src_broll.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ytdlp_pts, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut tools = base_tools.clone();
    tools.ytdlp = ytdlp_pts;

    let count_file = |p: &Path| -> usize {
        std::fs::read_to_string(p)
            .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
            .unwrap_or(0)
    };
    let reset_counts = || {
        for p in [&all_log, &media_log, &probe_log] {
            let _ = std::fs::write(p, "");
        }
    };

    let make_pipeline = |scope: RenderSourceCacheScope| {
        let mut cfg = PipelineConfig::new(tools.clone(), &clips_dir);
        cfg.temp_root = Some(work_dir.clone());
        cfg.font_dir = Some(fonts());
        cfg.filter_threads = Some(1);
        cfg.render_source_cache.scope = Some(scope);
        cfg.render_source_cache.min_free_bytes_override = Some(0);
        cfg.render_source_cache.cookie_source = CookieSource::Fixed(None);
        cfg.render_source_cache.ytdlp_config_paths_override = Some(vec![]);
        cfg.render_source_cache.external_auth_env_override = Some(false);
        Pipeline::new(cfg)
    };
    let owner = || RenderSourceCacheScope::ServerOwner("workspace:superset-owner".into());

    let render_local_reference =
        |ref_id: &str,
         local_src: &Path,
         start: f64,
         end: f64,
         segments: Option<serde_json::Value>| {
            let local_name = format!("refsrc-{ref_id}.mp4");
            let staged_local = clips_dir.join(&local_name);
            if !staged_local.exists() {
                std::fs::copy(local_src, &staged_local).unwrap();
            }
            let mut range = serde_json::json!({
                "start": start,
                "end": end,
                "title": "Ref"
            });
            if let Some(segs) = segments {
                range["primarySegments"] = segs;
            }
            let job = JobData::from_json(serde_json::json!({
                "jobId": format!("ref-{ref_id}"),
                "primarySource": {"kind": "upload", "filePath": local_name},
                "url": "",
                "mode": "manual",
                "editorTimelineVersion": 1,
                "aspectRatio": "9:16",
                "reframe": "center_crop",
                "captions": false,
                "normalizeAudio": false,
                "hookBanner": false,
                "hookText": "",
                "ranges": [range]
            }))
            .unwrap();
            let out_dir = clips_dir.join(format!("ref-{ref_id}"));
            let p = make_pipeline(owner());
            async move {
                let res = p
                    .run_job(&job, &CancellationToken::new(), |_| async {})
                    .await
                    .unwrap();
                out_dir.join(&res.clips[0].file)
            }
        };

    // Authoritative half-open `[cut_start, cut_end)` reference sliced directly from master integer PTS.
    let direct_pts_ref_clip = |tag: &str,
                               master: &Path,
                               tb_den: i64,
                               zero_pts: i64,
                               zero_sec: f64,
                               has_audio: bool,
                               cuts: &[(f64, f64)]|
     -> PathBuf {
        let out = root.join(format!("authoritative-{tag}.mp4"));
        let mut v_parts = Vec::new();
        let mut a_parts = Vec::new();
        let mut concat_in = String::new();
        let mut total_frames = 0u64;
        for (idx, &(cs, ce)) in cuts.iter().enumerate() {
            let frames = MediaCutSegment::frames(cs, ce);
            total_frames += frames;
            let samples = frames * 1470;
            let ceil_pts = |t: f64| -> i64 {
                let ns = (t * 1_000_000_000.0).round() as i128;
                let adj = ns.saturating_sub(2).max(0);
                let sp = if adj == 0 {
                    0
                } else {
                    (adj * i128::from(tb_den) + 999_999_999) / 1_000_000_000
                };
                (sp as i64) + zero_pts
            };
            let s_pts = ceil_pts(cs);
            let e_pts = ceil_pts(ce);
            v_parts.push(format!(
                "[0:v:0]trim=start_pts={s_pts}:end_pts={e_pts},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=0.2,fps=30:start_time=0,trim=end_frame={frames},setpts=PTS-STARTPTS[sv{idx}]"
            ));
            concat_in.push_str(&format!("[sv{idx}]"));
            if has_audio {
                let as_sec = cs + zero_sec;
                let ae_sec = ce + zero_sec;
                a_parts.push(format!(
                    "[0:a:0]atrim=start={as_sec:.6}:end={ae_sec:.6},asetpts=PTS-STARTPTS,aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_len={samples},atrim=end_sample={samples},asetpts=PTS-STARTPTS[sa{idx}]"
                ));
                concat_in.push_str(&format!("[sa{idx}]"));
            }
        }
        let target_samples = total_frames * 1470;
        if cuts.len() > 1 {
            let stitched_mov = root.join(format!("authoritative-stitched-{tag}.mov"));
            let mut st_graph = v_parts;
            st_graph.extend(a_parts);
            let mut st_cmd = ffmpeg(&base_tools.ffmpeg);
            st_cmd.arg("-copyts").arg("-i").arg(master);
            if has_audio {
                st_graph.push(format!(
                    "{concat_in}concat=n={}:v=1:a=1[cv][ca]",
                    cuts.len()
                ));
                st_cmd.args([
                    "-filter_complex",
                    &st_graph.join(";"),
                    "-map",
                    "[cv]",
                    "-map",
                    "[ca]",
                ]);
            } else {
                st_graph.push(format!("{concat_in}concat=n={}:v=1:a=0[cv]", cuts.len()));
                st_cmd.args(["-filter_complex", &st_graph.join(";"), "-map", "[cv]"]);
            }
            st_cmd.args([
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-preset",
                "ultrafast",
                "-crf",
                "18",
            ]);
            if has_audio {
                st_cmd.args(["-c:a", "pcm_s16le", "-ar", "44100", "-ac", "2"]);
            } else {
                st_cmd.arg("-an");
            }
            st_cmd.args(["-sn", "-f", "mov"]).arg(&stitched_mov);
            execute(&mut st_cmd);

            let dur = total_frames as f64 / 30.0;
            let mut fin_cmd = ffmpeg(&base_tools.ffmpeg);
            fin_cmd
                .args(["-ss", "0.000000", "-t", &format!("{dur:.6}"), "-i"])
                .arg(&stitched_mov)
                .args([
                    "-vf",
                    "setpts=PTS-STARTPTS,crop=w='min(in_w,ih*0.56250)':h='min(in_h,iw/0.56250)':x='(in_w-out_w)/2':y='(in_h-out_h)/2',scale=1080:1920,setsar=1",
                    "-map",
                    "0:v:0",
                ]);
            if has_audio {
                let af = format!(
                    "aresample=44100,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo,apad=whole_len={target_samples},atrim=end_sample={target_samples}"
                );
                fin_cmd.args([
                    "-map", "0:a:0", "-c:a", "aac", "-b:a", "128k", "-af", &af, "-ar", "44100",
                    "-ac", "2",
                ]);
            } else {
                fin_cmd.arg("-an");
            }
            fin_cmd
                .args([
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-preset",
                    "veryfast",
                    "-crf",
                    "23",
                    "-frames:v",
                    &total_frames.to_string(),
                    "-movflags",
                    "+faststart",
                    "-sn",
                    "-f",
                    "mp4",
                ])
                .arg(&out);
            execute(&mut fin_cmd);
            return out;
        }
        let mut graph = v_parts;
        graph.extend(a_parts);
        graph.push(
            "[sv0]setpts=PTS-STARTPTS,crop=w='min(in_w,ih*0.56250)':h='min(in_h,iw/0.56250)':x='(in_w-out_w)/2':y='(in_h-out_h)/2',scale=1080:1920,setsar=1[vout]".into(),
        );
        if has_audio {
            graph.push(format!(
                "[sa0]aresample=44100,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,apad=whole_len={target_samples},atrim=end_sample={target_samples}[aout]"
            ));
        }
        let mut cmd = ffmpeg(&base_tools.ffmpeg);
        cmd.arg("-copyts").arg("-i").arg(master).args([
            "-filter_complex",
            &graph.join(";"),
            "-map",
            "[vout]",
        ]);
        if has_audio {
            cmd.args([
                "-map", "[aout]", "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2",
            ]);
        } else {
            cmd.arg("-an");
        }
        cmd.args([
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-preset",
            "veryfast",
            "-crf",
            "23",
            "-frames:v",
            &total_frames.to_string(),
            "-movflags",
            "+faststart",
            "-sn",
            "-f",
            "mp4",
        ])
        .arg(&out);
        execute(&mut cmd);
        out
    };

    let non_yt_url = "https://cdn.example.test/vod/cfr30.mp4";
    reset_counts();
    let cold_wide_job = JobData::from_json(serde_json::json!({
        "jobId": "wide-sec-cold",
        "url": non_yt_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{"start": 5.101, "end": 9.401, "title": "Wide Cold"}]
    }))
    .unwrap();
    make_pipeline(owner())
        .run_job(&cold_wide_job, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(
        count_file(&media_log),
        1,
        "1 cold wide section media download"
    );

    let local_caption_src = serde_json::json!({
        "version": 1,
        "coveredRanges": [{"startSec": 0.0, "endSec": 24.0}],
        "cues": [{"id": "c1", "startSec": 6.25, "endSec": 7.60, "text": "exact parity"}]
    });

    for (idx, cut_start) in [6.200_f64, 6.201, 6.233, 6.267].into_iter().enumerate() {
        let cut_end = cut_start + 1.500;
        reset_counts();
        let edit_job = JobData::from_json(serde_json::json!({
            "jobId": format!("subframe-sec-{idx}"),
            "url": non_yt_url,
            "editorSourceCacheScope": "workspace:superset-owner",
            "mode": "manual",
            "editorTimelineVersion": 1,
            "editorCaptionSource": local_caption_src,
            "aspectRatio": "9:16",
            "reframe": "center_crop",
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": cut_start, "end": cut_end, "title": "Subframe Trim"}]
        }))
        .unwrap();
        let res = make_pipeline(owner())
            .run_job(&edit_job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(
            count_file(&media_log),
            0,
            "sub-frame Edit Clip [{cut_start:.3}..{cut_end:.3}] must hit superset Section with 0 media downloads"
        );
        assert_eq!(
            count_file(&all_log),
            0,
            "non-YouTube URL with covered editorCaptionSource must run 0 total yt-dlp subprocesses"
        );
        let clip_path = clips_dir
            .join(format!("subframe-sec-{idx}"))
            .join(&res.clips[0].file);
        assert_eq!(count_video_frames(&tools, &clip_path), 45);
        let ref_clip = direct_pts_ref_clip(
            &format!("subframe-{idx}"),
            &src_cfr30,
            15360,
            0,
            0.0,
            true,
            &[(cut_start, cut_end)],
        );
        assert_eq!(
            framemd5(&clip_path),
            framemd5(&ref_clip),
            "decoded framemd5 mismatch vs authoritative source-PTS reference at cut_start={cut_start:.3}"
        );

        // Verify audio alignment on [6.201..7.701]: 1000 Hz gated impulse is at [6.50..7.00s) ->
        // clip-relative [0.299..0.799s). Silence before 0.24s and after 0.86s!
        if (cut_start - 6.201).abs() < 1e-6 {
            let pcm = decode_pcm_stereo_44k1(&base_tools.ffmpeg, &clip_path);
            let stereo_samples = pcm.len() / 2;
            assert!(
                (stereo_samples as i64 - 45 * 1470).abs() <= 2048,
                "expected ~66150 stereo samples, got {stereo_samples}"
            );
            let peak_range = |s_sec: f64, e_sec: f64| -> u16 {
                let i0 = ((s_sec * 44100.0) as usize) * 2;
                let i1 = (((e_sec * 44100.0) as usize) * 2).min(pcm.len());
                pcm[i0..i1]
                    .iter()
                    .map(|v| v.unsigned_abs())
                    .max()
                    .unwrap_or(0)
            };
            assert!(
                peak_range(0.02, 0.23) < 1800,
                "pre-impulse lead must be silent, got peak {}",
                peak_range(0.02, 0.23)
            );
            assert!(
                peak_range(0.35, 0.74) > 12000,
                "gated 1000 Hz impulse must land inside [0.35..0.74s], got peak {}",
                peak_range(0.35, 0.74)
            );
            assert!(
                peak_range(0.88, 1.45) < 1800,
                "post-impulse tail must be silent, got peak {}",
                peak_range(0.88, 1.45)
            );
        }
    }

    // Sub-second trim (0.40s = 12 frames) from verified wide Section -> 0 media downloads.
    reset_counts();
    let subsec_job = JobData::from_json(serde_json::json!({
        "jobId": "subsec-trim",
        "url": non_yt_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "editorTimelineVersion": 1,
        "editorCaptionSource": local_caption_src,
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{"start": 6.201, "end": 6.601, "title": "Sub-second"}]
    }))
    .unwrap();
    let subsec_res = make_pipeline(owner())
        .run_job(&subsec_job, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(count_file(&media_log), 0);
    let subsec_clip = clips_dir
        .join("subsec-trim")
        .join(&subsec_res.clips[0].file);
    assert_eq!(count_video_frames(&tools, &subsec_clip), 12);

    // Uncapped Mode Auto Full -> Edit Clip Section = 0 yt-dlp media downloads + exact framemd5/audio parity.
    let auto_full_url = "https://cdn.example.test/vod/auto-full-cfr30.mp4";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let llm_addr = listener.local_addr().unwrap();
    let llm_task = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = vec![0_u8; 8192];
                let _ = socket.read(&mut buf).await;
                let body = r#"{"choices":[{"message":{"content":"[{\"start\":6.0,\"end\":14.0,\"title\":\"Auto Pick\",\"reason\":\"good\",\"caption\":\"cap\",\"hashtags\":[\"tag\"]}]"}}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            });
        }
    });
    let llm_client = LlmClient::new(llm::LlmConfig {
        primary: llm::LlmEndpoint {
            base_url: format!("http://{llm_addr}/v1"),
            api_key: "test-key".into(),
            model: "test-model".into(),
        },
        refine: false,
        ..Default::default()
    })
    .unwrap();

    reset_counts();
    let auto_job = JobData::from_json(serde_json::json!({
        "jobId": "auto-uncapped-1",
        "url": auto_full_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "auto",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "transcriptSource": "youtube",
        "params": {"clipCount": 1, "targetDurationSec": 10}
    }))
    .unwrap();
    make_pipeline(owner())
        .with_llm(llm_client.clone())
        .run_job(&auto_job, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(count_file(&media_log), 1, "Mode Auto downloads Full once");

    reset_counts();
    let auto_cap_src = serde_json::json!({
        "version": 1,
        "coveredRanges": [{"startSec": 0.0, "endSec": 24.0}],
        "cues": [{"id": "c1", "startSec": 6.25, "endSec": 7.60, "text": "from full"}]
    });
    let edit_after_auto = JobData::from_json(serde_json::json!({
        "jobId": "edit-after-auto-full",
        "url": auto_full_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "editorTimelineVersion": 1,
        "editorCaptionSource": auto_cap_src,
        "aspectRatio": "9:16",
        "reframe": "center_crop",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{"start": 6.201, "end": 7.701, "title": "Edit From Auto Full"}]
    }))
    .unwrap();
    let edit_auto_res = make_pipeline(owner())
        .run_job(&edit_after_auto, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(
        count_file(&media_log),
        0,
        "Edit Clip after Mode Auto Full must execute 0 yt-dlp media downloads"
    );
    assert_eq!(
        count_file(&all_log),
        0,
        "Edit Clip after Mode Auto Full on non-YouTube URL with covered cues must execute 0 total yt-dlp calls"
    );
    let edit_auto_clip = clips_dir
        .join("edit-after-auto-full")
        .join(&edit_auto_res.clips[0].file);
    let ref_6201 = clips_dir.join("subframe-sec-1").join("clip-01.mp4");
    assert_eq!(count_video_frames(&tools, &edit_auto_clip), 45);
    assert_eq!(
        framemd5(&edit_auto_clip),
        framemd5(&ref_6201),
        "Edit Clip sliced from Mode Auto Full must match framemd5 of verified Section & authoritative PTS reference"
    );

    // Multi-cut <=15s single-cluster, >15s multi-cluster, and mixed Section + Full multi-cut.
    let mixed_url = "https://cdn.example.test/vod/mixed-clusters.mp4";
    let seed_sec_16_22 = JobData::from_json(serde_json::json!({
        "jobId": "seed-sec-16-22",
        "url": mixed_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{"start": 16.0, "end": 22.0}]
    }))
    .unwrap();
    make_pipeline(owner())
        .run_job(&seed_sec_16_22, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();

    // Multi-cut <=15s gap inside [16.0..22.0]: [16.4..17.2] + [18.2..19.2] (24 + 30 = 54 frames) -> 0 downloads!
    reset_counts();
    let mc_single_cluster = JobData::from_json(serde_json::json!({
        "jobId": "mc-le-15s",
        "url": mixed_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "editorTimelineVersion": 1,
        "aspectRatio": "9:16",
        "reframe": "center_crop",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{
            "start": 16.4,
            "end": 19.2,
            "primarySegments": [
                {"startSec": 16.4, "endSec": 17.2},
                {"startSec": 18.2, "endSec": 19.2}
            ]
        }]
    }))
    .unwrap();
    let mc_le_res = make_pipeline(owner())
        .run_job(&mc_single_cluster, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(count_file(&media_log), 0);
    let mc_le_clip = clips_dir.join("mc-le-15s").join(&mc_le_res.clips[0].file);
    assert_eq!(count_video_frames(&tools, &mc_le_clip), 54);
    let ref_mc_le = direct_pts_ref_clip(
        "mc-le-15s",
        &src_cfr30,
        15360,
        0,
        0.0,
        true,
        &[(16.4, 17.2), (18.2, 19.2)],
    );
    assert_eq!(framemd5(&mc_le_clip), framemd5(&ref_mc_le));

    // 2) Seed Full [0..24s] on `mixed_url` via Auto, then run >15s gap multi-cut [1.0..2.0] + [18.2..19.2]:
    //    Cluster 0 [1.0..2.0] misses Section [16..22] and hits Full (Step 3),
    //    Cluster 1 [18.2..19.2] hits verified Section [16..22] (Step 2) -> MIXED Section + Full stitch with 0 downloads!
    let seed_full_mixed = JobData::from_json(serde_json::json!({
        "jobId": "seed-full-mixed",
        "url": mixed_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "auto",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "transcriptSource": "youtube",
        "params": {"clipCount": 1, "targetDurationSec": 10}
    }))
    .unwrap();
    make_pipeline(owner())
        .with_llm(llm_client.clone())
        .run_job(&seed_full_mixed, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();

    reset_counts();
    let mc_mixed = JobData::from_json(serde_json::json!({
        "jobId": "mc-mixed-sec-full",
        "url": mixed_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "editorTimelineVersion": 1,
        "aspectRatio": "9:16",
        "reframe": "center_crop",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{
            "start": 1.0,
            "end": 19.2,
            "primarySegments": [
                {"startSec": 1.0, "endSec": 2.0},
                {"startSec": 18.2, "endSec": 19.2}
            ]
        }]
    }))
    .unwrap();
    let mc_mixed_res = make_pipeline(owner())
        .run_job(&mc_mixed, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(
        count_file(&media_log),
        0,
        "mixed Full (cluster 0) + Section (cluster 1) multi-cut must do 0 media downloads"
    );
    let mc_mixed_clip = clips_dir
        .join("mc-mixed-sec-full")
        .join(&mc_mixed_res.clips[0].file);
    assert_eq!(count_video_frames(&tools, &mc_mixed_clip), 60);
    let ref_mc_mixed = direct_pts_ref_clip(
        "mc-mixed",
        &src_cfr30,
        15360,
        0,
        0.0,
        true,
        &[(1.0, 2.0), (18.2, 19.2)],
    );
    assert_eq!(framemd5(&mc_mixed_clip), framemd5(&ref_mc_mixed));

    // 30000/1001 NTSC, separate A/V tracks, no-audio, and short/EOF source.
    for (case_tag, case_url, master, tb_den, zero_pts, zero_sec, has_a, wide_win, sub_win) in [
        (
            "ntsc2997",
            "https://cdn.example.test/vod/ntsc.mp4",
            &src_ntsc,
            30000_i64,
            0_i64,
            0.0_f64,
            true,
            (4.0, 10.0),
            (6.201, 7.701),
        ),
        (
            "dual-av",
            "https://cdn.example.test/vod/dual.mp4",
            &src_cfr30,
            15360_i64,
            0_i64,
            0.0_f64,
            true,
            (4.0, 10.0),
            (6.201, 7.701),
        ),
        (
            "noaudio",
            "https://cdn.example.test/vod/noaudio.mp4",
            &src_noaudio,
            15360_i64,
            0_i64,
            0.0_f64,
            false,
            (4.0, 10.0),
            (6.201, 7.701),
        ),
        (
            "short-eof",
            "https://cdn.example.test/vod/short9.mp4",
            &src_short,
            15360_i64,
            0_i64,
            0.0_f64,
            true,
            (5.0, 9.0),
            (7.0, 9.0),
        ),
    ] {
        reset_counts();
        let cold = JobData::from_json(serde_json::json!({
            "jobId": format!("cold-{case_tag}"),
            "url": case_url,
            "editorSourceCacheScope": "workspace:superset-owner",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": wide_win.0, "end": wide_win.1}]
        }))
        .unwrap();
        make_pipeline(owner())
            .run_job(&cold, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(count_file(&media_log), 1, "{case_tag} cold download");

        reset_counts();
        let warm = JobData::from_json(serde_json::json!({
            "jobId": format!("warm-{case_tag}"),
            "url": case_url,
            "editorSourceCacheScope": "workspace:superset-owner",
            "mode": "manual",
            "editorTimelineVersion": 1,
            "aspectRatio": "9:16",
            "reframe": "center_crop",
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": sub_win.0, "end": sub_win.1}]
        }))
        .unwrap();
        let warm_res = make_pipeline(owner())
            .run_job(&warm, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(
            count_file(&media_log),
            0,
            "{case_tag} superset subrange must hit with 0 media downloads"
        );
        let warm_clip = clips_dir
            .join(format!("warm-{case_tag}"))
            .join(&warm_res.clips[0].file);
        let expected_frames = MediaCutSegment::frames(sub_win.0, sub_win.1);
        assert_eq!(count_video_frames(&tools, &warm_clip), expected_frames);
        let ref_clip = direct_pts_ref_clip(
            case_tag,
            master,
            tb_den,
            zero_pts,
            zero_sec,
            has_a,
            &[sub_win],
        );
        assert_eq!(
            framemd5(&warm_clip),
            framemd5(&ref_clip),
            "{case_tag} framemd5 mismatch against authoritative PTS reference"
        );
    }

    // Nonzero stream start (`format.start_time ~ 1.477s`) Auto Full -> Edit Clip Section:
    reset_counts();
    let nz_url = "https://cdn.example.test/vod/nonzero.mp4";
    let nz_auto = JobData::from_json(serde_json::json!({
        "jobId": "nz-auto",
        "url": nz_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "auto",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "transcriptSource": "youtube",
        "params": {"clipCount": 1, "targetDurationSec": 10}
    }))
    .unwrap();
    make_pipeline(owner())
        .with_llm(llm_client.clone())
        .run_job(&nz_auto, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(count_file(&media_log), 1);

    reset_counts();
    let nz_edit = JobData::from_json(serde_json::json!({
        "jobId": "nz-edit",
        "url": nz_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "editorTimelineVersion": 1,
        "aspectRatio": "9:16",
        "reframe": "center_crop",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{"start": 3.200, "end": 4.700}]
    }))
    .unwrap();
    let nz_res = make_pipeline(owner())
        .run_job(&nz_edit, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(count_file(&media_log), 0);
    let nz_clip = clips_dir.join("nz-edit").join(&nz_res.clips[0].file);
    let nz_local_ref = render_local_reference("nz-local", &src_nonzero, 3.200, 4.700, None).await;
    assert_eq!(count_video_frames(&tools, &nz_clip), 45);
    assert_eq!(
        framemd5(&nz_clip),
        framemd5(&nz_local_ref),
        "nonzero-start Full superset slice must match local playback-zero reference"
    );

    // Cold +-15s padded Edit Clip on YouTube URL -> outward left/right expansion with 0 media downloads.
    reset_counts();
    let yt_pad_url = "https://www.youtube.com/watch?v=ytpad123456";
    let pad_cues = serde_json::json!({
        "version": 1,
        "coveredRanges": [{"startSec": 0.0, "endSec": 24.0}],
        "cues": [{"id": "c1", "startSec": 6.3, "endSec": 7.6, "text": "PADDED CAPTION SYNC"}]
    });
    let cold_pad_edit = JobData::from_json(serde_json::json!({
        "jobId": "yt-cold-pad",
        "url": yt_pad_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "editorTimelineVersion": 1,
        "editorCaptionSource": pad_cues,
        "captions": true,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{"start": 10.0, "end": 12.0}]
    }))
    .unwrap();
    let cold_pad_res = make_pipeline(owner())
        .run_job(&cold_pad_edit, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(count_file(&media_log), 1);
    assert!(
        std::fs::read_to_string(&media_log)
            .unwrap()
            .contains("*0.000-24.000"),
        "cold Edit Clip [10..12] on 24s YouTube VOD must pad +-15s clamped to *0.000-24.000"
    );
    let cold_pad_clip = clips_dir
        .join("yt-cold-pad")
        .join(&cold_pad_res.clips[0].file);
    assert_eq!(count_video_frames(&tools, &cold_pad_clip), 60);

    reset_counts();
    let outward_edit = JobData::from_json(serde_json::json!({
        "jobId": "yt-outward-expand",
        "url": yt_pad_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "editorTimelineVersion": 1,
        "editorCaptionSource": pad_cues,
        "captions": true,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{"start": 6.201, "end": 19.201}]
    }))
    .unwrap();
    let outward_res = make_pipeline(owner())
        .run_job(&outward_edit, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(
        count_file(&media_log),
        0,
        "left/right outward trim [6.201..19.201] after +-15s cold padding must do 0 yt-dlp media downloads"
    );
    assert_eq!(
        count_file(&all_log),
        1,
        "YouTube URL on warm cache hit with covered cues must run only 1 --skip-download live status check"
    );
    let outward_clip = clips_dir
        .join("yt-outward-expand")
        .join(&outward_res.clips[0].file);
    assert_eq!(count_video_frames(&tools, &outward_clip), 390);
    assert_eq!(
        outward_res.clips[0].transcript.as_deref(),
        Some("PADDED CAPTION SYNC")
    );

    // Secondary B-roll superset reuse: wide B-roll [1.0..10.0] -> narrower [4.5..7.5] (LIME, not BLUE).
    reset_counts();
    let broll_url = "https://cdn.example.test/vod/broll.mp4";
    let split_cold = JobData::from_json(serde_json::json!({
        "jobId": "broll-superset-cold",
        "url": non_yt_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "editorTimelineVersion": 1,
        "aspectRatio": "9:16",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "splitScreen": {
            "enabled": true,
            "ratio": "50:50",
            "clips": [{"id": "b1", "kind": "url", "url": broll_url, "startSec": 1.0, "endSec": 10.0}]
        },
        "ranges": [{
            "start": 6.0,
            "end": 8.0,
            "splitTimeline": [{"atStart": 0.0, "atEnd": 2.0, "clipId": "b1", "sourceStartSec": 0.0, "sourceEndSec": 2.0}]
        }]
    }))
    .unwrap();
    make_pipeline(owner())
        .run_job(&split_cold, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(
        count_file(&media_log),
        1,
        "primary hit cached [5.101..9.401], only B-roll [1..10] downloaded"
    );

    reset_counts();
    let split_warm = JobData::from_json(serde_json::json!({
        "jobId": "broll-superset-warm",
        "url": non_yt_url,
        "editorSourceCacheScope": "workspace:superset-owner",
        "mode": "manual",
        "editorTimelineVersion": 1,
        "aspectRatio": "9:16",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "splitScreen": {
            "enabled": true,
            "ratio": "50:50",
            "clips": [{"id": "b1", "kind": "url", "url": broll_url, "startSec": 4.5, "endSec": 7.5}]
        },
        "ranges": [{
            "start": 6.0,
            "end": 8.0,
            "splitTimeline": [{"atStart": 0.0, "atEnd": 2.0, "clipId": "b1", "sourceStartSec": 0.0, "sourceEndSec": 2.0}]
        }]
    }))
    .unwrap();
    let split_warm_res = make_pipeline(owner())
        .run_job(&split_warm, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(
        count_file(&media_log),
        0,
        "narrower B-roll trim [4.5..7.5] must hit cached B-roll Section [1.0..10.0] with 0 media downloads"
    );
    let split_warm_clip = clips_dir
        .join("broll-superset-warm")
        .join(&split_warm_res.clips[0].file);
    let split_frame = frame(&tools, &split_warm_clip, "0.5");
    // Bottom panel (y=1440) must be LIME ([0, 255, 0] from 4.5..7.5s), NEVER BLUE ([0, 0, 255] from 1.0s)!
    assert_rgb(&split_frame, 540, 1440, [0, 255, 0]);

    llm_task.abort();

    // Real yt-dlp + local HTTP Range server smoke when a real yt-dlp binary is available.
    if let Ok(real_ytdlp) = ensure_tool_installed(&root, "yt-dlp").await {
        let http_bytes = std::sync::Arc::new(std::fs::read(&src_cfr30).unwrap());
        let http_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let http_addr = http_listener.local_addr().unwrap();
        let served_bytes = http_bytes.clone();
        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = http_listener.accept().await else {
                    break;
                };
                let data = served_bytes.clone();
                tokio::spawn(async move {
                    let mut req_buf = vec![0_u8; 8192];
                    let Ok(n) = stream.read(&mut req_buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let is_head = first_line.starts_with("HEAD ");
                    let total = data.len();
                    let range_hdr = req.lines().find_map(|line| {
                        let lower = line.to_ascii_lowercase();
                        lower
                            .strip_prefix("range: bytes=")
                            .map(|v| v.trim().to_owned())
                    });
                    if let Some(r) = range_hdr {
                        let (s_str, e_str) = r.split_once('-').unwrap_or(("0", ""));
                        let s = s_str
                            .parse::<usize>()
                            .unwrap_or(0)
                            .min(total.saturating_sub(1));
                        let e = if e_str.is_empty() {
                            total.saturating_sub(1)
                        } else {
                            e_str
                                .parse::<usize>()
                                .unwrap_or(total.saturating_sub(1))
                                .min(total.saturating_sub(1))
                        };
                        let slice = if s <= e && s < total {
                            &data[s..=e]
                        } else {
                            &[][..]
                        };
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {s}-{e}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            slice.len()
                        );
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        if !is_head {
                            let _ = stream.write_all(slice).await;
                        }
                    } else {
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nAccept-Ranges: bytes\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                        );
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        if !is_head {
                            let _ = stream.write_all(&data).await;
                        }
                    }
                });
            }
        });

        let http_clips = root.join("http-clips");
        std::fs::create_dir_all(&http_clips).unwrap();
        let mut real_tools = base_tools.clone();
        real_tools.ytdlp = real_ytdlp;
        let make_http_pipeline = || {
            let mut cfg = PipelineConfig::new(real_tools.clone(), &http_clips);
            cfg.temp_root = Some(work_dir.clone());
            cfg.font_dir = Some(fonts());
            cfg.filter_threads = Some(1);
            cfg.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
            cfg.render_source_cache.min_free_bytes_override = Some(0);
            cfg.render_source_cache.cookie_source = CookieSource::Fixed(None);
            cfg.render_source_cache.ytdlp_config_paths_override = Some(vec![]);
            cfg.render_source_cache.external_auth_env_override = Some(false);
            Pipeline::new(cfg)
        };

        let http_url = format!("http://{http_addr}/vod.mp4");
        let http_cold = JobData::from_json(serde_json::json!({
            "jobId": "http-real-cold",
            "url": http_url,
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 4.0, "end": 11.0}]
        }))
        .unwrap();
        make_http_pipeline()
            .run_job(&http_cold, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();

        // Shut down the HTTP server completely so ANY network access on the warm subrange render
        // would immediately fail with Connection Refused!
        server_task.abort();
        let _ = server_task.await;

        let http_warm = JobData::from_json(serde_json::json!({
            "jobId": "http-real-warm-sub",
            "url": http_url,
            "mode": "manual",
            "editorTimelineVersion": 1,
            "aspectRatio": "9:16",
            "reframe": "center_crop",
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 6.201, "end": 7.701}]
        }))
        .unwrap();
        let http_warm_res = make_http_pipeline()
            .run_job(&http_warm, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        let http_warm_clip = http_clips
            .join("http-real-warm-sub")
            .join(&http_warm_res.clips[0].file);
        assert_eq!(count_video_frames(&real_tools, &http_warm_clip), 45);
        // Verify audio impulse alignment on real yt-dlp HTTP preserved-PTS section too!
        let http_pcm = decode_pcm_stereo_44k1(&base_tools.ffmpeg, &http_warm_clip);
        let pre_peak = http_pcm[1000..20000]
            .iter()
            .map(|v| v.unsigned_abs())
            .max()
            .unwrap_or(0);
        let imp_peak = http_pcm[32000..64000]
            .iter()
            .map(|v| v.unsigned_abs())
            .max()
            .unwrap_or(0);
        assert!(
            pre_peak < 1800 && imp_peak > 12000,
            "real yt-dlp HTTP superset slice must preserve exact audio impulse alignment (pre={pre_peak}, imp={imp_peak})"
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn manual_multi_range_explicit_broll_renders_disjoint_sources_without_touching_unused_video()
{
    use dartclip_core::{
        editor_source_cache::{fingerprint, CACHE_DIRECTORY},
        render_source_cache::CookieSource,
    };

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let clips_dir = root.join("clips");
    let work_dir = root.join("work");
    std::fs::create_dir_all(&clips_dir).unwrap();
    std::fs::create_dir_all(&work_dir).unwrap();

    let mut tools = tools(root).await;
    let primary_media = root.join("primary.mp4");
    let broll_blue = root.join("broll_blue.mp4");
    let broll_yellow = root.join("broll_yellow.mp4");

    for (out, color) in [
        (&primary_media, "red"),
        (&broll_blue, "blue"),
        (&broll_yellow, "yellow"),
    ] {
        execute(
            ffmpeg(&tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("color={color}:s=320x180:r=30:d=4"),
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:sample_rate=44100:duration=4",
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-g",
                    "15",
                    "-c:a",
                    "aac",
                    "-shortest",
                ])
                .arg(out),
        );
    }

    RgbaImage::from_pixel(64, 64, Rgba([0, 255, 255, 255]))
        .save(clips_dir.join("overlay.png"))
        .unwrap();

    let downloads_log = root.join("downloads.log");
    let ytdlp = root.join("yt-dlp-explicit");
    std::fs::write(
        &ytdlp,
        format!(
            r#"#!/bin/sh
all_args="$*"
case "$all_args" in
  *poison-unused*)
    echo "POISON_BROLL_TOUCHED" >&2
    exit 99
    ;;
esac
ffmpeg=""
section=""
out=""
skip=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -j) printf '%s\n' '{{"protocol":"https","live_status":"not_live","duration":4.0}}'; exit 0;;
    --skip-download) skip=1; shift;;
    --ffmpeg-location) ffmpeg="$2"; shift 2;;
    --download-sections) section="$2"; shift 2;;
    -o) out="$2"; shift 2;;
    --) shift; url="$1"; shift;;
    *) url="$1"; shift;;
  esac
done
[ -n "$ffmpeg" ] || ffmpeg=ffmpeg
if [ -n "$skip" ]; then
  printf 'not_live\n'
  exit 0
fi
printf '%s\n' "$all_args" >> "{log}"
case "$url" in
  *broll-b1*) src="{b1}" ;;
  *broll-b3*) src="{b3}" ;;
  *) src="{pri}" ;;
esac
dest="${{out%.*}}.mp4"
if [ -n "$section" ]; then
  start=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
  end=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
  "$ffmpeg" -y -ss "$start" -to "$end" -i "$src" -c:v libx264 -pix_fmt yuv420p -g 15 -c:a aac "$dest"
else
  cp "$src" "$dest"
fi
"#,
            log = downloads_log.display(),
            pri = primary_media.display(),
            b1 = broll_blue.display(),
            b3 = broll_yellow.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ytdlp, std::fs::Permissions::from_mode(0o755)).unwrap();
    tools.ytdlp = ytdlp;

    let mut cfg = PipelineConfig::new(tools.clone(), &clips_dir);
    cfg.temp_root = Some(work_dir);
    cfg.render_source_cache.min_free_bytes_override = Some(0);
    cfg.render_source_cache.cookie_source = CookieSource::Fixed(None);
    cfg.render_source_cache.ytdlp_config_paths_override = Some(vec![]);
    cfg.render_source_cache.external_auth_env_override = Some(false);

    let scope = "workspace:explicit-owner";
    let job = JobData::from_json(serde_json::json!({
        "jobId": "multi-explicit",
        "url": "https://example.test/primary-vod",
        "editorSourceCacheScope": scope,
        "mode": "manual",
        "aspectRatio": "9:16",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "splitScreen": {
            "enabled": true,
            "ratio": "50:50",
            "syncOffsetSec": 0.2,
            "clips": [
                {"id": "b1", "kind": "url", "url": "https://example.test/broll-b1", "startSec": 0.0, "endSec": 3.0},
                {"id": "b2-unused", "kind": "url", "url": "https://example.test/poison-unused", "momentPrompt": "unused prompt"},
                {"id": "img", "kind": "upload", "mediaType": "image", "filePath": "overlay.png"},
                {"id": "b3", "kind": "url", "url": "https://example.test/broll-b3", "startSec": 0.0, "endSec": 3.0}
            ]
        },
        "ranges": [
            {
                "start": 0.0,
                "end": 2.4,
                "primarySegments": [{"startSec": 0.0, "endSec": 1.0}, {"startSec": 1.4, "endSec": 2.4}],
                "splitTimeline": [
                    {"atStart": 0.0, "atEnd": 2.0, "clipId": "b1"}
                ]
            },
            {
                "start": 2.0,
                "end": 3.5,
                "splitTimeline": [
                    {"atStart": 0.0, "atEnd": 1.5, "clipId": "b3"}
                ]
            }
        ]
    }))
    .unwrap();

    let res = Pipeline::new(cfg)
        .run_job(&job, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(res.clips.len(), 2);

    let clip1 = clips_dir.join("multi-explicit").join(&res.clips[0].file);
    let clip2 = clips_dir.join("multi-explicit").join(&res.clips[1].file);
    // Top panel = primary (red), bottom panel = secondary (blue in clip 1, yellow in clip 2).
    let f1 = frame(&tools, &clip1, "0.5");
    assert_rgb(&f1, 540, 480, [255, 0, 0]);
    assert_rgb(&f1, 540, 1440, [0, 0, 255]);

    let f2 = frame(&tools, &clip2, "0.5");
    assert_rgb(&f2, 540, 480, [255, 0, 0]);
    assert_rgb(&f2, 540, 1440, [255, 255, 0]);

    let cache = clips_dir.join(CACHE_DIRECTORY);
    assert!(cache
        .join(fingerprint(
            "https://example.test/broll-b1",
            0.0,
            3.0,
            Some("b1"),
            Some(scope)
        ))
        .join("source.mp4")
        .is_file());
    assert!(cache
        .join(fingerprint(
            "https://example.test/broll-b3",
            0.0,
            3.0,
            Some("b3"),
            Some(scope)
        ))
        .join("source.mp4")
        .is_file());
}

#[cfg(unix)]
#[tokio::test]
async fn broll_find_moment_reuses_aligned_download_and_preserves_fallback_contracts() {
    use dartclip_core::{
        editor_source_cache::{fingerprint, CACHE_DIRECTORY},
        llm::{LlmClient, LlmConfig, LlmEndpoint},
        models::{FindMomentRequest, MediaSourceKind, SplitScreenConfig},
        render_source_cache::{CookieSource, RenderSourceCacheScope},
        split_screen::prepare_broll_sources,
    };

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let clips_dir = root.join("clips");
    let work_dir = root.join("work");
    let state_dir = root.join("state");
    std::fs::create_dir_all(&clips_dir).unwrap();
    std::fs::create_dir_all(&work_dir).unwrap();
    std::fs::create_dir_all(&state_dir).unwrap();

    let mut tools = tools(root).await;
    let primary_media = root.join("primary.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=red:s=320x180:r=30:d=4",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=330:sample_rate=44100:duration=4",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-g",
                "15",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&primary_media),
    );

    // Aligned B-roll source: 0..2s red, 2..5s blue (chosen moment), 5..6s yellow.
    let aligned_broll = root.join("aligned_broll.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=red:s=320x180:r=30:d=2",
                "-f",
                "lavfi",
                "-i",
                "color=blue:s=320x180:r=30:d=3",
                "-f",
                "lavfi",
                "-i",
                "color=yellow:s=320x180:r=30:d=1",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=660:sample_rate=44100:duration=6",
                "-filter_complex",
                "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
                "-map",
                "[v]",
                "-map",
                "3:a:0",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-g",
                "15",
                "-c:a",
                "aac",
            ])
            .arg(&aligned_broll),
    );

    // Distinct green source for non-protocol selectors so selector drift shows up in rendered pixels.
    let primary_full_green = root.join("primary_full_green.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=green:s=320x180:r=30:d=6",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=44100:duration=6",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-g",
                "15",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&primary_full_green),
    );

    let truncated_broll = root.join("truncated_broll.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=cyan:s=320x180:r=30:d=1.5",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=44100:duration=1.5",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&truncated_broll),
    );

    std::fs::copy(&aligned_broll, clips_dir.join("local_broll.mp4")).unwrap();

    let downloads_log = root.join("ytdlp_downloads.log");
    let ytdlp = root.join("yt-dlp-moment");
    std::fs::write(
        &ytdlp,
        format!(
            r#"#!/bin/sh
all_args="$*"
ffmpeg=""
section=""
fmt=""
out=""
skip=""
is_json=""
is_print=""
is_dur_print=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -j|--dump-single-json) is_json=1; shift;;
    --skip-download) skip=1; shift;;
    --print)
      is_print=1
      if [ "$2" = "%(duration)s" ]; then is_dur_print=1; fi
      shift 2
      ;;
    --ffmpeg-location) ffmpeg="$2"; shift 2;;
    --download-sections) section="$2"; shift 2;;
    -f) fmt="$2"; shift 2;;
    -o) out="$2"; shift 2;;
    --) shift; url="$1"; shift;;
    *) url="$1"; shift;;
  esac
done
[ -n "$ffmpeg" ] || ffmpeg=ffmpeg
if [ -n "$is_json" ]; then
  dur=$(cat "{state}/meta_dur" 2>/dev/null || echo "6.0")
  printf '{{"protocol":"https","live_status":"not_live","duration":%s}}\n' "$dur"
  exit 0
fi
if [ -n "$skip" ]; then
  if [ -n "$is_dur_print" ]; then
    cat "{state}/dur_print" 2>/dev/null || echo "6.0"
    exit 0
  fi
  if [ -n "$is_print" ]; then
    echo "not_live"
    exit 0
  fi
  if [ -f "{state}/emit_subs" ] && [ -n "$out" ]; then
    printf 'WEBVTT\n\n00:00:02.000 --> 00:00:05.000\nmatching cue here\n' > "${{out%.*}}.en.vtt"
  fi
  exit 0
fi
printf 'FMT=%s | SEC=%s | URL=%s\n' "$fmt" "$section" "$url" >> "{log}"
if [ -f "{state}/sleep_download" ]; then
  touch "{state}/dl_started"
  sleep 5
fi
dest="${{out%.*}}.mp4"
case "$url" in
  *primary-vod*)
    if [ -n "$section" ]; then
      start=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
      end=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
      "$ffmpeg" -y -ss "$start" -to "$end" -i "{pri}" -c:v libx264 -pix_fmt yuv420p -g 15 -c:a aac "$dest"
    else
      cp "{pri}" "$dest"
    fi
    exit 0
    ;;
esac
if [ -n "$section" ] && [ -f "{state}/fail_broll_section" ]; then
  echo "broll section download failed" >&2
  exit 1
fi
case "$fmt" in
  *protocol^=http*)
    if [ -z "$section" ] && [ -f "{state}/fail_aligned_full" ]; then
      echo "aligned full unavailable" >&2
      exit 1
    fi
    if [ -z "$section" ] && [ -f "{state}/truncate_aligned_full" ]; then
      cp "{trunc}" "$dest"
      exit 0
    fi
    src="{aligned}"
    ;;
  *)
    src="{green}"
    ;;
esac
if [ -n "$section" ]; then
  start=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
  end=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
  "$ffmpeg" -y -ss "$start" -to "$end" -i "$src" -c:v libx264 -pix_fmt yuv420p -g 15 -c:a aac "$dest"
else
  cp "$src" "$dest"
fi
"#,
            state = state_dir.display(),
            log = downloads_log.display(),
            pri = primary_media.display(),
            aligned = aligned_broll.display(),
            green = primary_full_green.display(),
            trunc = truncated_broll.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ytdlp, std::fs::Permissions::from_mode(0o755)).unwrap();
    tools.ytdlp = ytdlp;

    fn moment_llm_reply(prompt: &str) -> String {
        if prompt.contains("2.0") || prompt.contains("matching") || prompt.contains("Frame at") {
            r#"{"startSec": 2.0, "endSec": 5.0, "reason": "blue scene"}"#.into()
        } else {
            r#"[{"caption": "social", "hashtags": ["clip"]}]"#.into()
        }
    }
    let (llm_base, _) = llm_fixture(moment_llm_reply).await;
    let llm_client = LlmClient::new(LlmConfig {
        primary: LlmEndpoint {
            base_url: llm_base,
            api_key: "test-key".into(),
            model: "test-model".into(),
        },
        vision_model: "vision-model".into(),
        refine: false,
        ..Default::default()
    })
    .unwrap();

    let reset_state = || {
        std::fs::write(&downloads_log, "").unwrap();
        for f in [
            "emit_subs",
            "fail_aligned_full",
            "truncate_aligned_full",
            "fail_broll_section",
            "sleep_download",
            "dl_started",
            "meta_dur",
            "dur_print",
        ] {
            let _ = std::fs::remove_file(state_dir.join(f));
        }
    };

    let make_pipeline = || {
        let mut cfg = PipelineConfig::new(tools.clone(), &clips_dir);
        cfg.temp_root = Some(work_dir.clone());
        cfg.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
        cfg.render_source_cache.min_free_bytes_override = Some(0);
        cfg.render_source_cache.cookie_source = CookieSource::Fixed(None);
        cfg.render_source_cache.ytdlp_config_paths_override = Some(vec![]);
        cfg.render_source_cache.external_auth_env_override = Some(false);
        Pipeline::new(cfg).with_llm(llm_client.clone())
    };

    let count_temp_moment_dirs = || -> usize {
        std::fs::read_dir(&work_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("find-moment-"))
            .count()
    };

    reset_state();
    let standalone = make_pipeline()
        .run_find_moment(
            &FindMomentRequest {
                kind: MediaSourceKind::Url,
                url: Some("https://example.test/standalone-broll".into()),
                file_path: None,
                prompt: "find blue scene".into(),
                target_duration_sec: Some(3.0),
            },
            &CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!((standalone.start_sec, standalone.end_sec), (2.0, 5.0));
    let standalone_log = std::fs::read_to_string(&downloads_log).unwrap();
    assert!(
        !standalone_log.contains("protocol^=http"),
        "standalone run_find_moment must keep Primary FULL_FORMAT: {standalone_log}"
    );
    assert_eq!(count_temp_moment_dirs(), 0);

    reset_state();
    let scope = "workspace:moment-owner";
    let aligned_job = JobData::from_json(serde_json::json!({
        "jobId": "moment-aligned",
        "url": "https://example.test/primary-vod",
        "editorSourceCacheScope": scope,
        "mode": "manual",
        "aspectRatio": "9:16",
        "captions": false,
        "normalizeAudio": false,
        "hookText": "",
        "ranges": [{"start": 0.5, "end": 3.0}],
        "splitScreen": {
            "enabled": true,
            "ratio": "50:50",
            "secondaryVolume": 1.0,
            "clips": [
                {"id": "b1", "kind": "url", "url": "https://example.test/aligned-vod", "momentPrompt": "find blue scene"}
            ]
        }
    }))
    .unwrap();
    let aligned_res = make_pipeline()
        .run_job(&aligned_job, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(aligned_res.clips.len(), 1);
    let dl_lines: Vec<String> = std::fs::read_to_string(&downloads_log)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    let broll_dls: Vec<&String> = dl_lines
        .iter()
        .filter(|l| l.contains("aligned-vod"))
        .collect();
    assert_eq!(
        broll_dls.len(),
        1,
        "expected 1 aligned full download, 0 section downloads: {dl_lines:?}"
    );
    assert!(
        broll_dls[0].contains("protocol^=http"),
        "must use BROLL_SECTION_FORMAT: {}",
        broll_dls[0]
    );
    assert!(
        broll_dls[0].contains("SEC= |"),
        "must not pass --download-sections: {}",
        broll_dls[0]
    );

    let rendered = clips_dir
        .join("moment-aligned")
        .join(&aligned_res.clips[0].file);
    let rendered_info = probe_media(&tools.ffprobe, &rendered).await.unwrap();
    assert!(rendered_info.has_audio);
    let mid = frame(&tools, &rendered, "1.0");
    // Top panel is primary red; bottom panel is the trimmed 2..5s blue B-roll slice.
    assert_rgb(&mid, 540, 480, [255, 0, 0]);
    assert_rgb(&mid, 540, 1440, [0, 0, 255]);

    let broll_seed_dir = clips_dir.join(CACHE_DIRECTORY).join(fingerprint(
        "https://example.test/aligned-vod",
        2.0,
        5.0,
        Some("b1"),
        Some(scope),
    ));
    let seed_meta: Value =
        serde_json::from_slice(&std::fs::read(broll_seed_dir.join("meta.json")).unwrap()).unwrap();
    assert_eq!(seed_meta["startSec"].as_f64(), Some(2.0));
    assert!((seed_meta["endSec"].as_f64().unwrap() - 5.0).abs() < 0.1);

    let cache_entries = clips_dir.join(".render-source-cache/v1/entries");
    let entry_count = std::fs::read_dir(&cache_entries).unwrap().count();
    assert_eq!(
        entry_count, 1,
        "Find Moment analysis media must NEVER be stored in .render-source-cache/v1"
    );
    assert_eq!(count_temp_moment_dirs(), 0);

    reset_state();
    std::fs::write(state_dir.join("emit_subs"), "1").unwrap();
    let subs_job = JobData::from_json(serde_json::json!({
        "jobId": "moment-subs",
        "url": "https://example.test/primary-vod",
        "editorSourceCacheScope": scope,
        "mode": "manual",
        "aspectRatio": "9:16",
        "captions": false,
        "normalizeAudio": false,
        "hookText": "",
        "ranges": [{"start": 0.5, "end": 3.0}],
        "splitScreen": {
            "enabled": true,
            "ratio": "50:50",
            "clips": [
                {"id": "b1", "kind": "url", "url": "https://example.test/subs-vod", "momentPrompt": "find matching cue"}
            ]
        }
    }))
    .unwrap();
    make_pipeline()
        .run_job(&subs_job, &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    let subs_dls = std::fs::read_to_string(&downloads_log).unwrap();
    let subs_broll: Vec<&str> = subs_dls
        .lines()
        .filter(|l| l.contains("subs-vod"))
        .collect();
    assert_eq!(subs_broll.len(), 1, "{subs_dls}");
    assert!(subs_broll[0].contains("SEC=*2.000-5.000"), "{subs_broll:?}");
    assert_eq!(std::fs::read_dir(&cache_entries).unwrap().count(), 2);

    reset_state();
    std::fs::write(state_dir.join("fail_aligned_full"), "1").unwrap();
    let compat_work = tempfile::tempdir_in(&work_dir).unwrap();
    let compat_cfg: SplitScreenConfig = serde_json::from_value(serde_json::json!({
        "enabled": true,
        "clips": [{"id": "b1", "kind": "url", "url": "https://example.test/compat-vod", "momentPrompt": "find blue scene"}]
    }))
    .unwrap();
    let compat_prepared = prepare_broll_sources(
        &make_pipeline(),
        &compat_cfg,
        compat_work.path(),
        false,
        Some(&llm_client),
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(compat_prepared.len(), 1);
    assert_eq!(compat_prepared[0].source_start_sec, 2.0);
    let compat_dls: Vec<String> = std::fs::read_to_string(&downloads_log)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(
        compat_dls.len(),
        3,
        "1 failed aligned full + 1 FULL_FORMAT analysis + 1 normal B-roll section: {compat_dls:?}"
    );
    assert!(compat_dls[2].contains("SEC=*2.000-5.000") && compat_dls[2].contains("protocol^=http"));
    assert_rgb(
        &frame(&tools, &compat_prepared[0].path, "0.5"),
        160,
        90,
        [0, 0, 255],
    );

    reset_state();
    std::fs::write(state_dir.join("truncate_aligned_full"), "1").unwrap();
    std::fs::write(state_dir.join("meta_dur"), "6.0").unwrap();
    let trunc_work = tempfile::tempdir_in(&work_dir).unwrap();
    let trunc_cfg: SplitScreenConfig = serde_json::from_value(serde_json::json!({
        "enabled": true,
        "clips": [{"id": "b1", "kind": "url", "url": "https://example.test/trunc-vod", "momentPrompt": "find blue scene"}]
    }))
    .unwrap();
    let trunc_prepared = prepare_broll_sources(
        &make_pipeline(),
        &trunc_cfg,
        trunc_work.path(),
        false,
        Some(&llm_client),
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(trunc_prepared[0].source_start_sec, 2.0);
    let trunc_dls: Vec<String> = std::fs::read_to_string(&downloads_log)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(
        trunc_dls.len(),
        2,
        "1 truncated aligned full + 1 normal section fallback: {trunc_dls:?}"
    );
    assert!(trunc_dls[1].contains("SEC=*2.000-5.000"));

    reset_state();
    std::fs::write(state_dir.join("truncate_aligned_full"), "1").unwrap();
    std::fs::write(state_dir.join("fail_broll_section"), "1").unwrap();
    std::fs::write(state_dir.join("meta_dur"), "1800.0").unwrap();
    std::fs::write(state_dir.join("dur_print"), "1800.0\n").unwrap();
    let refused_err = prepare_broll_sources(
        &make_pipeline(),
        &trunc_cfg,
        trunc_work.path(),
        false,
        Some(&llm_client),
        &CancellationToken::new(),
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(
        refused_err.contains("sumber terlalu panjang untuk unduh video penuh"),
        "{refused_err}"
    );
    let refused_full_count = std::fs::read_to_string(&downloads_log)
        .unwrap()
        .lines()
        .filter(|l| l.contains("SEC= |"))
        .count();
    assert_eq!(
        refused_full_count, 1,
        "refused regular B-roll fallback must never trigger a second full download"
    );

    reset_state();
    let local_work = tempfile::tempdir_in(&work_dir).unwrap();
    let local_cfg: SplitScreenConfig = serde_json::from_value(serde_json::json!({
        "enabled": true,
        "clips": [{"id": "b-local", "kind": "upload", "filePath": "local_broll.mp4", "momentPrompt": "find blue scene"}]
    }))
    .unwrap();
    let local_prepared = prepare_broll_sources(
        &make_pipeline(),
        &local_cfg,
        local_work.path(),
        false,
        Some(&llm_client),
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(local_prepared[0].source_start_sec, 2.0);
    assert_eq!(std::fs::read_to_string(&downloads_log).unwrap().trim(), "");
    assert_rgb(
        &frame(&tools, &local_prepared[0].path, "0.5"),
        160,
        90,
        [0, 0, 255],
    );

    reset_state();
    std::fs::write(state_dir.join("sleep_download"), "1").unwrap();
    let cancel_tok = CancellationToken::new();
    let cancel_bg = cancel_tok.clone();
    let started_flag = state_dir.join("dl_started");
    tokio::spawn(async move {
        while !started_flag.exists() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        cancel_bg.cancel();
    });
    let cancel_err = prepare_broll_sources(
        &make_pipeline(),
        &compat_cfg,
        compat_work.path(),
        false,
        Some(&llm_client),
        &cancel_tok,
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(cancel_err.contains("job cancelled"), "{cancel_err}");
    assert_eq!(
        count_temp_moment_dirs(),
        0,
        "TempDir must clean up on cancellation"
    );
}

fn frame_by_index(tools: &ToolPaths, video: &Path, index: u64) -> RgbImage {
    let filter = format!("select='eq(n\\,{index})'");
    let out = execute(ffmpeg(&tools.ffmpeg).arg("-i").arg(video).args([
        "-vf",
        &filter,
        "-vsync",
        "0",
        "-frames:v",
        "1",
        "-c:v",
        "png",
        "-threads",
        "1",
        "-f",
        "image2pipe",
        "pipe:1",
    ]));
    image::load_from_memory(&out.stdout).unwrap().to_rgb8()
}

fn count_video_frames(tools: &ToolPaths, video: &Path) -> u64 {
    let out = execute(
        Command::new(&tools.ffprobe)
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-count_frames",
                "-show_entries",
                "stream=nb_read_frames",
                "-of",
                "default=nw=1:nk=1",
            ])
            .arg(video),
    );
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<u64>()
        .expect("nb_read_frames")
}

fn decode_pcm_stereo_44k1(tools: &Path, video: &Path) -> Vec<i16> {
    let out = execute(ffmpeg(tools).arg("-i").arg(video).args([
        "-vn",
        "-ac",
        "2",
        "-ar",
        "44100",
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "pipe:1",
    ]));
    out.stdout
        .chunks_exact(2)
        .map(|b| i16::from_le_bytes([b[0], b[1]]))
        .collect()
}

#[tokio::test]
async fn nle_primary_cuts_and_canonical_single_enforce_30fps_clock_and_zero_removed_frame_leak() {
    use dartclip_core::models::{FacecamLayout, MediaCutSegment, NormalizedCrop};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let tools = tools(root).await;
    let src = root.join("clock_source.mp4");

    // 100fps exact-integer fixture:
    // 0.00..1.22s (122 frames, 53802 samples) RED + silence;
    // 1.22..2.00s (78 frames, 34398 samples) MAGENTA + loud 1500Hz tone (removed gap);
    // 2.00..3.00s (100 frames, 44100 samples) LIME + silence.
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=c=red:s=640x360:r=100:d=1.22",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=44100:cl=stereo:d=1.22",
                "-f",
                "lavfi",
                "-i",
                "color=c=magenta:s=640x360:r=100:d=0.78",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=1500:sample_rate=44100:duration=0.78",
                "-f",
                "lavfi",
                "-i",
                "color=c=lime:s=640x360:r=100:d=1.0",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=44100:cl=stereo:d=1.0",
                "-filter_complex",
                "[1:a]atrim=end_sample=53802[a0];[3:a]aformat=channel_layouts=stereo,volume=0.9,atrim=end_sample=34398[loud];[5:a]atrim=end_sample=44100[a2];[0:v][a0][2:v][loud][4:v][a2]concat=n=3:v=1:a=1[v][a]",
                "-map",
                "[v]",
                "-map",
                "[a]",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-g",
                "1",
                "-c:a",
                "aac",
                "-ar",
                "44100",
            ])
            .arg(&src),
    );

    let mut cfg = PipelineConfig::new(tools.clone(), root.join("clips"));
    cfg.font_dir = Some(fonts());
    let pipeline = Pipeline::new(cfg);

    // 1.22s -> floor(1.22 * 30 + 0.5) = 37 frames (1.233333s > 1.22s!), 1.0s -> 30 frames => 67 total frames.
    let cuts = vec![
        MediaCutSegment {
            start_sec: 0.0,
            end_sec: 1.22,
        },
        MediaCutSegment {
            start_sec: 2.0,
            end_sec: 3.0,
        },
    ];
    assert_eq!(MediaCutSegment::frames(0.0, 1.22), 37);
    assert_eq!(MediaCutSegment::total_frames(0.0, 3.0, Some(&cuts)), 67);

    let manual_fc = FacecamLayout {
        facecam: NormalizedCrop {
            x: 0.0,
            y: 0.0,
            w: 0.5,
            h: 0.5,
        },
        content: NormalizedCrop {
            x: 0.25,
            y: 0.25,
            w: 0.5,
            h: 0.5,
        },
        ratio: 0.4,
        swap: false,
    };

    for (idx, (reframe, facecam, fc_layout)) in [
        (ReframeMode::CenterCrop, false, None),
        (ReframeMode::BlurredFill, false, None),
        (ReframeMode::CenterCrop, true, Some(manual_fc)),
    ]
    .into_iter()
    .enumerate()
    {
        let out = root.join(format!("multicut_{idx}.mp4"));
        let opts = RenderOptions {
            reframe,
            facecam,
            facecam_layout: fc_layout,
            captions: false,
            primary_segments: Some(cuts.clone()),
            exact_range: true,
            editor_timeline_version: Some(1),
            ..RenderOptions::default()
        };
        let moment = Moment {
            start: 0.0,
            end: 3.0,
            title: "Clock".into(),
            reason: "test".into(),
            hook_text: None,
            viral_score: None,
            scores: None,
            primary_goal_fit: None,
            selection_reason: None,
            hook_variants: vec![],
        };
        pipeline
            .render_one(&src, &moment, &[], &out, &opts, &CancellationToken::new())
            .await
            .unwrap();

        assert_eq!(count_video_frames(&tools, &out), 67, "layout {idx}");
        let f36 = frame_by_index(&tools, &out, 36);
        let f37 = frame_by_index(&tools, &out, 37);
        assert_rgb(&f36, 540, 1200, [255, 0, 0]);
        assert_rgb(&f37, 540, 1200, [0, 255, 0]);

        let pcm = decode_pcm_stereo_44k1(&tools.ffmpeg, &out);
        let stereo_frames = pcm.len() / 2;
        assert!(
            (stereo_frames as i64 - 67 * 1470).abs() <= 2048,
            "expected ~98490 stereo samples (67 * 1470), got {stereo_frames}"
        );
        let peak = pcm.iter().map(|s| s.unsigned_abs()).max().unwrap_or(0);
        assert!(
            peak < 400,
            "removed gap audio leaked into multicut output (peak={peak})"
        );
    }

    // Canonical single-segment (0.0..1.22s -> 37 frames) also holds frame 36 without leaking frame/audio at >=1.22s.
    let single_out = root.join("canonical_single.mp4");
    let single_opts = RenderOptions {
        reframe: ReframeMode::CenterCrop,
        captions: false,
        exact_range: true,
        editor_timeline_version: Some(1),
        ..RenderOptions::default()
    };
    let single_moment = Moment {
        start: 0.0,
        end: 1.22,
        title: "Single".into(),
        reason: "test".into(),
        hook_text: None,
        viral_score: None,
        scores: None,
        primary_goal_fit: None,
        selection_reason: None,
        hook_variants: vec![],
    };
    pipeline
        .render_one(
            &src,
            &single_moment,
            &[],
            &single_out,
            &single_opts,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(count_video_frames(&tools, &single_out), 37);
    assert_rgb(
        &frame_by_index(&tools, &single_out, 36),
        540,
        960,
        [255, 0, 0],
    );
    let single_pcm = decode_pcm_stereo_44k1(&tools.ffmpeg, &single_out);
    let single_peak = single_pcm
        .iter()
        .map(|s| s.unsigned_abs())
        .max()
        .unwrap_or(0);
    assert!(
        single_peak < 400,
        "removed gap audio leaked into single-segment output (peak={single_peak})"
    );
}

#[tokio::test]
async fn nle_edited_captions_ass_escaping_cut_boundaries_and_deleted_words() {
    use dartclip_core::{
        models::{
            CaptionCueEdit, EditorCaptionSource, EditorCaptionWord, EditorSourceCaptionCue,
            MediaCutSegment,
        },
        subtitles::{ass_text_for_editor_plan, resolve_editor_caption_parts},
    };

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let tools = tools(root).await;
    let src = root.join("caption_source.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=640x360:r=30:d=6.0",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=44100:cl=stereo:d=6.0",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&src),
    );

    let caption_source = EditorCaptionSource {
        version: 1,
        covered_ranges: vec![MediaCutSegment {
            start_sec: 0.0,
            end_sec: 6.0,
        }],
        cues: vec![
            EditorSourceCaptionCue {
                id: "cue_escape".into(),
                start_sec: 0.2,
                end_sec: 1.2,
                text: "Original phrase".into(),
                words: None,
            },
            EditorSourceCaptionCue {
                id: "cue_split".into(),
                start_sec: 1.4,
                end_sec: 4.6,
                text: "KeepOne DropGap KeepTwo".into(),
                words: Some(vec![
                    EditorCaptionWord {
                        start_sec: 1.5,
                        end_sec: 1.9,
                        text: "KeepOne".into(),
                    },
                    EditorCaptionWord {
                        start_sec: 2.4,
                        end_sec: 3.5,
                        text: "DropGap".into(),
                    },
                    EditorCaptionWord {
                        start_sec: 4.1,
                        end_sec: 4.5,
                        text: "KeepTwo".into(),
                    },
                ]),
            },
            EditorSourceCaptionCue {
                id: "cue_hidden".into(),
                start_sec: 4.7,
                end_sec: 5.4,
                text: "DeletedSecret".into(),
                words: None,
            },
        ],
    };

    let edits = vec![
        CaptionCueEdit {
            cue_id: "cue_escape".into(),
            start_sec: None,
            end_sec: None,
            text: Some(r"Path C:\new\Nline {\b1} literal".into()),
            hidden: None,
        },
        CaptionCueEdit {
            cue_id: "cue_hidden".into(),
            start_sec: None,
            end_sec: None,
            text: None,
            hidden: Some(true),
        },
    ];
    let cuts = vec![
        MediaCutSegment {
            start_sec: 0.0,
            end_sec: 2.0,
        },
        MediaCutSegment {
            start_sec: 4.0,
            end_sec: 5.5,
        },
    ];

    let mut style = CaptionStyle::from_preset("hook");
    style.uppercase = false;
    let parts = resolve_editor_caption_parts(&caption_source, Some(&edits), &cuts).unwrap();
    let ass = ass_text_for_editor_plan(&parts, 1080, 1920, false, Some(&style), None);
    assert!(ass.contains("C:\\\u{2060}new\\\u{2060}Nline"), "{ass}");
    assert!(ass.contains("\\{\\\u{2060}b1\\}"), "{ass}");
    assert!(ass.contains("KeepOne"));
    assert!(ass.contains("KeepTwo"));
    assert!(
        !ass.contains("DropGap"),
        "cut-interval word must be omitted: {ass}"
    );
    assert!(
        !ass.contains("DeletedSecret"),
        "hidden cue must be omitted: {ass}"
    );
    assert!(
        ass.contains("Dialogue: 0,0:00:02.10,0:00:02.50"),
        "KeepTwo (4.1..4.5 after 2.0s first cut) must land at 2.10..2.50: {ass}"
    );

    let mut cfg = PipelineConfig::new(tools.clone(), root.join("clips"));
    cfg.font_dir = Some(fonts());
    let pipeline = Pipeline::new(cfg);
    let out = root.join("captions_rendered.mp4");
    let opts = RenderOptions {
        captions: true,
        caption_style: Some(style),
        primary_segments: Some(cuts),
        exact_range: true,
        editor_timeline_version: Some(1),
        editor_caption_source: Some(caption_source),
        caption_cue_edits: Some(edits),
        ..RenderOptions::default()
    };
    let moment = Moment {
        start: 0.0,
        end: 5.5,
        title: "Captions".into(),
        reason: "test".into(),
        hook_text: None,
        viral_score: None,
        scores: None,
        primary_goal_fit: None,
        selection_reason: None,
        hook_variants: vec![],
    };
    pipeline
        .render_one(&src, &moment, &[], &out, &opts, &CancellationToken::new())
        .await
        .unwrap();

    let active_caption_frame = frame_by_index(&tools, &out, 15);
    let hidden_caption_frame = frame_by_index(&tools, &out, 90);
    let count_bright = |img: &RgbImage| -> usize {
        img.pixels()
            .filter(|p| p[0] > 180 && p[1] > 180 && p[2] > 180)
            .count()
    };
    assert!(
        count_bright(&active_caption_frame) > 200,
        "escaped caption must render visible glyphs"
    );
    assert_eq!(
        count_bright(&hidden_caption_frame),
        0,
        "hidden cue window must render zero caption pixels"
    );
}

#[tokio::test]
async fn nle_motion_presets_active_boundaries_untransformed_overlays_and_clean_composition_preview()
{
    use dartclip_core::models::{
        CaptionStyle, EditorCaptionSource, EditorSourceCaptionCue, MediaCutSegment, MotionEasing,
        MotionPreset, MotionSegment,
    };

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let tools = tools(root).await;
    let clips_dir = root.join("clips");
    std::fs::create_dir_all(&clips_dir).unwrap();

    // 360x640 (9:16) 1.0s = 30 frames black video with bright red vertical marker bar at x=84..96 (center x=90 => 270 on 1080w).
    let src = clips_dir.join("marker_source.mp4");
    execute(
        ffmpeg(&tools.ffmpeg)
            .args([
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=360x640:r=30:d=1.0,drawbox=x=84:y=160:w=12:h=200:color=red@1:t=fill",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=44100:cl=stereo:d=1.0",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-g",
                "1",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&src),
    );

    // Pure blue watermark at top-right (x=0.85, y=0.12) and ASS caption at bottom.
    let wm_path = clips_dir.join("wm_blue.png");
    let mut wm_img = RgbaImage::new(80, 80);
    for px in wm_img.pixels_mut() {
        *px = Rgba([0, 80, 255, 255]);
    }
    wm_img.save(&wm_path).unwrap();

    let caption_source = EditorCaptionSource {
        version: 1,
        covered_ranges: vec![MediaCutSegment {
            start_sec: 0.0,
            end_sec: 1.0,
        }],
        cues: vec![EditorSourceCaptionCue {
            id: "cue_all".into(),
            start_sec: 0.0,
            end_sec: 1.0,
            text: "OVERLAY".into(),
            words: None,
        }],
    };
    let mut static_caption_style = CaptionStyle::from_preset("hook");
    static_caption_style.animate = false;

    let mut cfg = PipelineConfig::new(tools.clone(), &clips_dir);
    cfg.font_dir = Some(fonts());
    let pipeline = Pipeline::new(cfg);

    let red_centroid_x = |img: &RgbImage| -> f64 {
        let mut sum_x = 0_u64;
        let mut count = 0_u64;
        for y in 550..900 {
            for x in 0..img.width() {
                let Rgb([r, g, b]) = *img.get_pixel(x, y);
                if r > 160 && g < 60 && b < 60 {
                    sum_x += u64::from(x);
                    count += 1;
                }
            }
        }
        assert!(count > 50, "red marker bar not found");
        sum_x as f64 / count as f64
    };

    let presets = [
        (MotionPreset::ZoomIn, MotionEasing::Linear),
        (MotionPreset::ZoomOut, MotionEasing::EaseInOut),
        (MotionPreset::PunchIn, MotionEasing::EaseInOut),
        (MotionPreset::PanLeft, MotionEasing::Linear),
        (MotionPreset::PanRight, MotionEasing::Linear),
    ];

    for (idx, (preset, easing)) in presets.into_iter().enumerate() {
        let out = root.join(format!("motion_{idx}.mp4"));
        let opts = RenderOptions {
            reframe: ReframeMode::CenterCrop,
            captions: true,
            caption_style: Some(static_caption_style.clone()),
            watermarks: vec![(
                Watermark {
                    file_path: "wm_blue.png".into(),
                    x: 0.85,
                    y: 0.12,
                    scale: 0.12,
                    opacity: 1.0,
                    ..Watermark::default()
                },
                wm_path.clone(),
            )],
            exact_range: true,
            editor_timeline_version: Some(1),
            editor_caption_source: Some(caption_source.clone()),
            motion_segments: Some(vec![MotionSegment {
                id: format!("m_{idx}"),
                start_sec: 0.2,
                end_sec: 0.6,
                preset,
                intensity: 0.25,
                easing,
            }]),
            ..RenderOptions::default()
        };
        let moment = Moment {
            start: 0.0,
            end: 1.0,
            title: "Motion".into(),
            reason: "test".into(),
            hook_text: None,
            viral_score: None,
            scores: None,
            primary_goal_fit: None,
            selection_reason: None,
            hook_variants: vec![],
        };
        pipeline
            .render_one(&src, &moment, &[], &out, &opts, &CancellationToken::new())
            .await
            .unwrap();

        assert_eq!(count_video_frames(&tools, &out), 30);
        let f_before = frame_by_index(&tools, &out, 2);
        let f_after = frame_by_index(&tools, &out, 22);
        let x_before = red_centroid_x(&f_before);
        let x_after = red_centroid_x(&f_after);
        assert!(
            (x_before - 270.0).abs() <= 4.0 && (x_after - x_before).abs() <= 2.0,
            "inactive frames must stay at identity x~270 (before={x_before}, after={x_after})"
        );

        let probe_idx = match preset {
            MotionPreset::ZoomOut => 6,
            _ => 17,
        };
        let f_active = frame_by_index(&tools, &out, probe_idx);
        let x_active = red_centroid_x(&f_active);
        match preset {
            MotionPreset::ZoomIn | MotionPreset::ZoomOut | MotionPreset::PunchIn => {
                assert!(
                    x_active < x_before - 35.0,
                    "{preset:?} active frame must zoom marker left of {x_before}, got {x_active}"
                );
            }
            MotionPreset::PanLeft => {
                assert!(
                    x_active > x_before + 15.0,
                    "PanLeft active frame must shift picture right of {x_before}, got {x_active}"
                );
            }
            MotionPreset::PanRight => {
                assert!(
                    x_active < x_before - 50.0,
                    "PanRight active frame must shift picture left of {x_before}, got {x_active}"
                );
            }
        }

        // Watermark & ASS caption coordinates must stay identical on active vs inactive frames.
        let wm_bbox = |img: &RgbImage| -> (u32, u32, u32, u32) {
            let (mut min_x, mut min_y, mut max_x, mut max_y) = (u32::MAX, u32::MAX, 0, 0);
            for y in 50..420 {
                for x in 700..1079 {
                    let Rgb([r, _, b]) = *img.get_pixel(x, y);
                    if b > 180 && r < 60 {
                        min_x = min_x.min(x);
                        min_y = min_y.min(y);
                        max_x = max_x.max(x);
                        max_y = max_y.max(y);
                    }
                }
            }
            (min_x, min_y, max_x, max_y)
        };
        let cap_bbox = |img: &RgbImage| -> (u32, u32, u32, u32) {
            let (mut min_x, mut min_y, mut max_x, mut max_y) = (u32::MAX, u32::MAX, 0, 0);
            for y in 1150..1850 {
                for x in 100..980 {
                    let Rgb([r, g, _]) = *img.get_pixel(x, y);
                    if r > 200 && g > 200 {
                        min_x = min_x.min(x);
                        min_y = min_y.min(y);
                        max_x = max_x.max(x);
                        max_y = max_y.max(y);
                    }
                }
            }
            (min_x, min_y, max_x, max_y)
        };
        let (wx0, wy0, wx1, wy1) = wm_bbox(&f_before);
        let (wxa, wya, wxb, wyb) = wm_bbox(&f_active);
        assert!(
            wx0.abs_diff(wxa) <= 1
                && wy0.abs_diff(wya) <= 1
                && wx1.abs_diff(wxb) <= 1
                && wy1.abs_diff(wyb) <= 1,
            "watermark moved during {preset:?}: ({wx0},{wy0}..{wx1},{wy1}) vs ({wxa},{wya}..{wxb},{wyb})"
        );
        let (cx0, cy0, cx1, cy1) = cap_bbox(&f_before);
        let (cxa, cya, cxb, cyb) = cap_bbox(&f_active);
        assert!(
            cx0.abs_diff(cxa) <= 1
                && cy0.abs_diff(cya) <= 1
                && cx1.abs_diff(cxb) <= 1
                && cy1.abs_diff(cyb) <= 1,
            "ASS caption moved during {preset:?}: ({cx0},{cy0}..{cx1},{cy1}) vs ({cxa},{cya}..{cxb},{cyb})"
        );
    }

    // Clean composition preview job outputs 540x960 at 30fps with zero burned overlays.
    let comp_job = JobData::from_json(serde_json::json!({
        "jobId": "comp-preview-1",
        "url": "media://marker",
        "primarySource": { "kind": "upload", "filePath": "marker_source.mp4", "durationSec": 1.0 },
        "mode": "manual",
        "aspectRatio": "9:16",
        "reframe": "center_crop",
        "captions": true,
        "params": { "clipCount": 1, "targetDurationSec": 1.0 },
        "ranges": [{ "start": 0.0, "end": 1.0 }],
        "editorCompositionPrep": { "outPath": ".editor-composition/comp_clean.mp4", "maxWidth": 540 }
    }))
    .unwrap();
    let comp_res = pipeline
        .run_job(&comp_job, &CancellationToken::new(), |_| {
            std::future::ready(())
        })
        .await
        .unwrap();
    let comp_info = comp_res.editor_composition.expect("editor_composition");
    assert_eq!(comp_info.frame_count, 30);
    let comp_path = clips_dir.join(&comp_info.file);
    let probed = probe_media(&tools.ffprobe, &comp_path).await.unwrap();
    assert_eq!((probed.width, probed.height), (540, 960));
    assert_eq!(count_video_frames(&tools, &comp_path), 30);
}

#[tokio::test]
async fn merged_clip_with_baked_intro_rerenders_from_master_without_stt_or_double_crop() {
    use dartclip_core::pipeline::{MergeClipInput, MergeIntroHook};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let tools = tools(root).await;
    let clips_dir = root.join("clips");
    std::fs::create_dir_all(&clips_dir).unwrap();

    let clip_a = root.join("part_a.mp4");
    let clip_b = root.join("part_b.mp4");
    for (dest, body_color, freq) in [(&clip_a, "red", 440), (&clip_b, "green", 660)] {
        let lavfi_v = format!(
            "color=c={body_color}:s=360x640:r=30:d=1.2,drawbox=x=0:y=0:w=iw:h=24:c=blue:t=fill,drawbox=x=0:y=ih-24:w=iw:h=24:c=blue:t=fill"
        );
        let lavfi_a = format!("sine=frequency={freq}:sample_rate=48000:duration=1.2");
        execute(
            ffmpeg(&tools.ffmpeg)
                .args([
                    "-f", "lavfi", "-i", &lavfi_v, "-f", "lavfi", "-i", &lavfi_a, "-c:v",
                    "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
                ])
                .arg(dest),
        );
    }

    let mut cfg = PipelineConfig::new(tools.clone(), &clips_dir);
    cfg.font_dir = Some(fonts());
    // Intentionally configure neither LLM nor STT and provide no VTT files.
    let pipeline = Pipeline::new(cfg);
    let cancel = CancellationToken::new();

    let merged_clip_dir = clips_dir.join("merge-job");
    std::fs::create_dir_all(&merged_clip_dir).unwrap();
    let merged_clip_path = merged_clip_dir.join("merged-01.mp4");
    let merged = pipeline
        .merge_clips(
            &[
                MergeClipInput {
                    path: clip_a,
                    trim_start_sec: 0.0,
                },
                MergeClipInput {
                    path: clip_b,
                    trim_start_sec: 0.0,
                },
            ],
            &merged_clip_path,
            Some(&MergeIntroHook {
                text: "Merged Intro".into(),
                template: HookTemplate::Editorial,
                motion: HookMotion::default(),
            }),
            None,
            &cancel,
        )
        .await
        .unwrap();
    assert_eq!(merged.aspect_ratio, AspectRatio::Portrait);
    assert!(
        merged.duration_sec > 3.1 && merged.duration_sec < 3.5,
        "unexpected merged duration: {}",
        merged.duration_sec
    );

    let master_dir = clips_dir.join(".merged-masters");
    std::fs::create_dir_all(&master_dir).unwrap();
    let master_path = master_dir.join("merge-job.mp4");
    std::fs::hard_link(&merged_clip_path, &master_path).unwrap();
    let master_bytes = std::fs::read(&master_path).unwrap();
    // Unlink the clip output to prove re-rendering reads exclusively from the immutable master.
    std::fs::remove_file(&merged_clip_path).unwrap();

    let rerender_job = JobData::from_json(serde_json::json!({
        "jobId": "editor-rerender-portrait",
        "url": "Merged clips",
        "primarySource": {
            "kind": "clip",
            "filePath": ".merged-masters/merge-job.mp4",
            "durationSec": merged.duration_sec,
        },
        "mode": "manual",
        "aspectRatio": "9:16",
        "reframe": "black_bars",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "Merged Intro",
        "editorTimelineVersion": 1,
        "params": { "clipCount": 1, "targetDurationSec": merged.duration_sec },
        "ranges": [{
            "start": 0.0,
            "end": merged.duration_sec,
            "title": "Merged clips",
            "hookText": "Merged Intro"
        }]
    }))
    .unwrap();
    let rerendered = pipeline
        .run_job(&rerender_job, &cancel, |_| std::future::ready(()))
        .await
        .unwrap();
    assert_eq!(rerendered.clips.len(), 1);
    let out_portrait = clips_dir
        .join("editor-rerender-portrait")
        .join(&rerendered.clips[0].file);
    let portrait_info = probe_media(&tools.ffprobe, &out_portrait).await.unwrap();
    assert_eq!((portrait_info.width, portrait_info.height), (1080, 1920));
    assert!(portrait_info.has_audio);
    assert!(
        (portrait_info.duration - merged.duration_sec).abs() < 0.15,
        "expected ~{}s without double intro, got {}s",
        merged.duration_sec,
        portrait_info.duration
    );

    // At 1.3s (after the ~0.9s baked intro, inside clip_a), top/bottom blue edge bands and red center stay intact.
    let body_a = frame(&tools, &out_portrait, "1.3");
    let top_px = body_a.get_pixel(540, 12);
    let mid_px = body_a.get_pixel(540, 960);
    let bot_px = body_a.get_pixel(540, 1908);
    assert!(top_px[2] > 180 && top_px[0] < 80, "top edge clipped: {top_px:?}");
    assert!(mid_px[0] > 180 && mid_px[1] < 80, "body_a center mismatch: {mid_px:?}");
    assert!(bot_px[2] > 180 && bot_px[0] < 80, "bottom edge clipped: {bot_px:?}");

    // At 2.7s (inside clip_b), center is green (#008000 -> ~[0, 127, 0]).
    let body_b = frame(&tools, &out_portrait, "2.7");
    let mid_b = body_b.get_pixel(540, 960);
    assert!(
        mid_b[1] > 90 && mid_b[0] < 60 && mid_b[2] < 60,
        "body_b center mismatch: {mid_b:?}"
    );

    // Trimming past the baked intro into 1:1 square preserves full vertical edges inside pillarboxed square canvas.
    let square_job = JobData::from_json(serde_json::json!({
        "jobId": "editor-rerender-square",
        "url": "Merged clips",
        "primarySource": {
            "kind": "clip",
            "filePath": ".merged-masters/merge-job.mp4",
            "durationSec": merged.duration_sec,
        },
        "mode": "manual",
        "aspectRatio": "1:1",
        "reframe": "black_bars",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "editorTimelineVersion": 1,
        "params": { "clipCount": 1, "targetDurationSec": 1.0 },
        "ranges": [{ "start": 1.0, "end": 2.0, "title": "Square Cut" }]
    }))
    .unwrap();
    let sq_res = pipeline
        .run_job(&square_job, &cancel, |_| std::future::ready(()))
        .await
        .unwrap();
    let out_square = clips_dir
        .join("editor-rerender-square")
        .join(&sq_res.clips[0].file);
    let sq_info = probe_media(&tools.ffprobe, &out_square).await.unwrap();
    assert_eq!((sq_info.width, sq_info.height), (1080, 1080));
    let sq_frame = frame(&tools, &out_square, "0.2");
    let left_bar = sq_frame.get_pixel(40, 540);
    let sq_top = sq_frame.get_pixel(540, 10);
    assert!(
        left_bar[0] < 25 && left_bar[1] < 25 && left_bar[2] < 25,
        "expected black pillarbox bar: {left_bar:?}"
    );
    assert!(sq_top[2] > 180 && sq_top[0] < 80, "square top edge clipped: {sq_top:?}");

    assert_eq!(std::fs::read(&master_path).unwrap(), master_bytes);
}

#[cfg(unix)]
#[tokio::test]
async fn multipart_six_segment_over_30m_editor_source_reuses_render_cache_and_maps_composition() {
    use dartclip_core::{
        models::MediaCutSegment,
        render_source_cache::CookieSource,
    };

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let mut tools = tools(root).await;
    let clips_dir = root.join("clips");
    let work_dir = root.join("work");
    std::fs::create_dir_all(&clips_dir).unwrap();
    std::fs::create_dir_all(&work_dir).unwrap();

    let downloads_log = root.join("downloads.log");
    let ytdlp = root.join("yt-dlp-multipart");
    std::fs::write(
        &ytdlp,
        format!(
            r#"#!/bin/sh
ffmpeg_bin=""
section=""
out=""
skip=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -j) printf '%s\n' '{{"protocol":"https","live_status":"not_live","duration":3600.0}}'; exit 0;;
    --skip-download) skip=1; shift;;
    --ffmpeg-location) ffmpeg_bin="$2"; shift 2;;
    --download-sections) section="$2"; shift 2;;
    -o) out="$2"; shift 2;;
    *) shift;;
  esac
done
[ -n "$ffmpeg_bin" ] || ffmpeg_bin=ffmpeg
if [ -n "$skip" ]; then
  printf '%s\n' '{{"protocol":"https","live_status":"not_live","duration":3600.0}}'
  exit 0
fi
printf '%s\n' "$section" >> "{log}"
dest="${{out%.*}}.mp4"
start=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
end=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
dur=$(awk "BEGIN {{ printf \"%.3f\", $end - $start }}")
color=$(awk "BEGIN {{
  if ($start >= 3000) print \"blue\";
  else if ($start >= 2400) print \"0x00ff00\";
  else if ($start >= 1700) print \"magenta\";
  else if ($start >= 1100) print \"cyan\";
  else if ($start >= 600) print \"yellow\";
  else print \"red\";
}}")
size=$(awk "BEGIN {{ if ($end > 3069.1) print \"640x360\"; else print \"320x180\"; }}")
"$ffmpeg_bin" -y -hide_banner -loglevel error \
  -f lavfi -i "color=c=${{color}}:s=${{size}}:r=30:d=${{dur}}" \
  -f lavfi -i "sine=frequency=440:sample_rate=44100:duration=${{dur}}" \
  -c:v libx264 -pix_fmt yuv420p -g 15 -c:a aac -shortest "$dest"
"#,
            log = downloads_log.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&ytdlp, std::fs::Permissions::from_mode(0o755)).unwrap();
    tools.ytdlp = ytdlp;

    let make_pipeline = || {
        let mut cfg = PipelineConfig::new(tools.clone(), &clips_dir);
        cfg.temp_root = Some(work_dir.clone());
        cfg.font_dir = Some(fonts());
        cfg.render_source_cache.min_free_bytes_override = Some(0);
        cfg.render_source_cache.cookie_source = CookieSource::Fixed(None);
        cfg.render_source_cache.ytdlp_config_paths_override = Some(vec![]);
        cfg.render_source_cache.external_auth_env_override = Some(false);
        Pipeline::new(cfg)
    };
    let dl_count = || {
        std::fs::read_to_string(&downloads_log)
            .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
            .unwrap_or(0)
    };

    let url = "https://example.test/six-part-long-vod";
    let scope = "workspace:owner-6part";
    let six_parts = vec![
        MediaCutSegment { start_sec: 311.0, end_sec: 312.0 },
        MediaCutSegment { start_sec: 642.0, end_sec: 643.0 },
        MediaCutSegment { start_sec: 1180.0, end_sec: 1181.0 },
        MediaCutSegment { start_sec: 1760.0, end_sec: 1761.0 },
        MediaCutSegment { start_sec: 2480.0, end_sec: 2481.0 },
        MediaCutSegment { start_sec: 3068.0, end_sec: 3069.0 },
    ];
    let cancel = CancellationToken::new();

    // 1. Export render populates .render-source-cache/v1 for all 6 disjoint clusters across 311..3069s (>30m span).
    let export_job = JobData::from_json(serde_json::json!({
        "jobId": "export-6part",
        "url": url,
        "editorSourceCacheScope": scope,
        "mode": "manual",
        "aspectRatio": "9:16",
        "reframe": "center_crop",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{
            "start": 311.0,
            "end": 3069.0,
            "title": "Six Part Clip",
            "primarySegments": six_parts,
        }]
    }))
    .unwrap();
    make_pipeline()
        .run_job(&export_job, &cancel, |_| async {})
        .await
        .unwrap();
    assert_eq!(dl_count(), 6, "initial 6-part export must fetch 6 cluster sections");

    // 2. Warm multi-part editor-source reuses all 6 .render-source-cache/v1 entries with 0 network downloads
    // and never clamps Part 5 (41:20 = 2480s) or Part 6 (51:08 = 3068s) at 1800s.
    let preview = make_pipeline()
        .run_editor_source(
            &EditorSourceRequest {
                url: url.into(),
                start_sec: 311.0,
                end_sec: 3069.0,
                segments: Some(six_parts.clone()),
                editor_source_cache_scope: Some(scope.into()),
                out_path: ".editor-source/stitched-6part.mp4".into(),
            },
            &cancel,
        )
        .await
        .unwrap();
    assert_eq!(
        dl_count(),
        6,
        "warm multi-part editor-source must reuse .render-source-cache/v1 with 0 downloads"
    );
    assert!(!preview.reached_eof);
    assert!(
        (preview.duration_sec - 6.0).abs() < 0.15,
        "expected ~6.0s stitched proxy, got {}",
        preview.duration_sec
    );
    let proxy_map = preview.proxy_segments.clone().expect("proxySegments");
    assert_eq!(proxy_map.len(), 6);
    assert_eq!(proxy_map[0].source_start_sec, 311.0);
    assert_eq!(proxy_map[0].proxy_start_sec, 0.0);
    assert_eq!(proxy_map[4].source_start_sec, 2480.0);
    assert_eq!(proxy_map[4].proxy_start_sec, 4.0);
    assert_eq!(proxy_map[5].source_start_sec, 3068.0);
    assert_eq!(proxy_map[5].proxy_start_sec, 5.0);

    let proxy_path = clips_dir.join(&preview.file);
    let proxy_bytes = std::fs::read(&proxy_path).unwrap();
    let atom = |tag: &[u8]| proxy_bytes.windows(4).position(|w| w == tag).unwrap();
    assert!(atom(b"moov") < atom(b"mdat"), "stitched proxy must be +faststart");

    let p1 = frame(&tools, &proxy_path, "0.5");
    let p5 = frame(&tools, &proxy_path, "4.5");
    let p6 = frame(&tools, &proxy_path, "5.5");
    assert_rgb(&p1, p1.width() / 2, p1.height() / 2, [255, 0, 0]);
    assert_rgb(&p5, p5.width() / 2, p5.height() / 2, [0, 255, 0]);
    assert_rgb(&p6, p6.width() / 2, p6.height() / 2, [0, 0, 255]);

    // 3. Composition preview maps canonical 311..3069s cuts onto proxy coordinates via primarySegmentMap.
    let comp_job = JobData::from_json(serde_json::json!({
        "jobId": "comp-6part",
        "url": url,
        "primarySource": {
            "kind": "upload",
            "filePath": ".editor-source/stitched-6part.mp4",
            "durationSec": preview.duration_sec,
        },
        "mode": "manual",
        "aspectRatio": "9:16",
        "reframe": "center_crop",
        "captions": false,
        "normalizeAudio": false,
        "hookBanner": false,
        "hookText": "",
        "ranges": [{
            "start": 311.0,
            "end": 3069.0,
            "title": "Six Part Clip",
            "primarySegments": six_parts,
        }],
        "editorCompositionPrep": {
            "outPath": ".editor-composition/comp-6part.mp4",
            "maxWidth": 540,
            "primarySegmentMap": proxy_map,
        }
    }))
    .unwrap();
    let comp_res = make_pipeline()
        .run_job(&comp_job, &cancel, |_| async {})
        .await
        .unwrap();
    let comp_meta = comp_res.editor_composition.expect("editorComposition");
    assert_eq!(comp_meta.frame_count, 180);
    let comp_path = clips_dir.join(&comp_meta.file);
    let comp_info = probe_media(&tools.ffprobe, &comp_path).await.unwrap();
    assert!((comp_info.duration - 6.0).abs() < 0.15);
    let c1 = frame(&tools, &comp_path, "0.5");
    let c5 = frame(&tools, &comp_path, "4.5");
    let c6 = frame(&tools, &comp_path, "5.5");
    assert_rgb(&c1, c1.width() / 2, c1.height() / 2, [255, 0, 0]);
    assert_rgb(&c5, c5.width() / 2, c5.height() / 2, [0, 255, 0]);
    assert_rgb(&c6, c6.width() / 2, c6.height() / 2, [0, 0, 255]);

    // 4. Expanding Part 6 fetches ONLY the uncovered 6th segment (even at different 640x360 resolution)
    // while reusing cached Parts 1..5 without resolution concat errors.
    let mut expanded_parts = six_parts.clone();
    expanded_parts[5].end_sec = 3069.5;
    let expanded_preview = make_pipeline()
        .run_editor_source(
            &EditorSourceRequest {
                url: url.into(),
                start_sec: 311.0,
                end_sec: 3069.5,
                segments: Some(expanded_parts),
                editor_source_cache_scope: Some(scope.into()),
                out_path: ".editor-source/stitched-6part-expanded.mp4".into(),
            },
            &cancel,
        )
        .await
        .unwrap();
    assert_eq!(
        dl_count(),
        7,
        "expanding Part 6 must download only the 1 uncovered segment"
    );
    assert!((expanded_preview.duration_sec - 6.5).abs() < 0.15);
    let exp_path = clips_dir.join(&expanded_preview.file);
    let exp_p6 = frame(&tools, &exp_path, "6.2");
    assert_rgb(&exp_p6, exp_p6.width() / 2, exp_p6.height() / 2, [0, 0, 255]);
}
