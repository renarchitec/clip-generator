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
async fn portrait_render_burns_positioned_word_pop_and_both_watermarks_with_loudnorm() {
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
    let options = RenderOptions {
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
                logo,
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
        let cache = root
            .join(CACHE_DIRECTORY)
            .join(fingerprint(url, start, end, id, Some(scope)));
        let meta: serde_json::Value =
            serde_json::from_slice(&std::fs::read(cache.join("meta.json")).unwrap()).unwrap();
        assert_eq!(meta["workspaceScope"], scope);
        assert_eq!(meta["url"], url);
        assert_eq!(meta["startSec"].as_f64(), Some(start));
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
    let preview_dir = clips_dir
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
        let out = execute(
            ffmpeg(&tools.ffmpeg)
                .args(["-i"])
                .arg(video)
                .args([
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
                ]),
        );
        assert!(!out.stdout.is_empty());
        format!("{:x}", Sha256::digest(&out.stdout))
    };

    let cold_res = make_pipeline()
        .run_job(&build_job("cold-1", 0.05, 0.05), &CancellationToken::new(), |_| async {})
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
        .run_job(&build_job("warm-same", 0.05, 0.05), &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(dl_count(), 1, "warm identical render must reuse cached section");
    let warm_same_clip = clips_dir.join("warm-same").join(&warm_same_res.clips[0].file);
    let warm_same_info = probe_media(&tools.ffprobe, &warm_same_clip).await.unwrap();
    assert_eq!(warm_same_info, cold_info);
    assert_eq!(framemd5(&warm_same_clip), cold_frames);
    assert_eq!(audio_hash(&warm_same_clip), cold_audio);

    let warm_moved_res = make_pipeline()
        .run_job(&build_job("warm-moved", 0.72, 0.80), &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(dl_count(), 1, "moving watermark must reuse cached source with 0 downloads");
    let warm_moved_clip = clips_dir.join("warm-moved").join(&warm_moved_res.clips[0].file);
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
        .run_job(&build_job("warm-recover", 0.05, 0.05), &CancellationToken::new(), |_| async {})
        .await
        .unwrap();
    assert_eq!(dl_count(), 2, "corrupt cache entry must self-heal via re-download");
    let recover_clip = clips_dir.join("warm-recover").join(&recover_res.clips[0].file);
    assert_eq!(framemd5(&recover_clip), cold_frames);
    assert_eq!(audio_hash(&recover_clip), cold_audio);
}
