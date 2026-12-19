use crate::{
    llm::{self, BrollCatalogItem, LlmClient},
    models::{
        FreeCrop, MediaSourceKind, PanelFrame, ReframeMode, SplitPanelFit, SplitPart,
        SplitScreenConfig, SplitScreenRatio, SplitScreenSegment,
    },
    pipeline::{self, BrollDownloadOutcome, Pipeline, SpeakerSegment},
    render_source_cache::VerifiedCoverage,
    tools::{self, ToolPaths},
};
use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    collections::HashMap,
    fs,
    path::{Component, Path, PathBuf},
    time::Duration,
};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SplitPanelLayout {
    pub primary_w: u32,
    pub primary_h: u32,
    pub secondary_w: u32,
    pub secondary_h: u32,
    pub primary_on_top: bool,
    pub seam_y_frac: f64,
}

fn round_even(px: f64) -> u32 {
    ((px / 2.0).round() as u32) * 2
}

pub fn split_panel_dims(ratio: SplitScreenRatio, swap: bool) -> SplitPanelLayout {
    split_panel_dims_with_pct(ratio, None, swap)
}

pub fn split_panel_dims_with_pct(
    ratio: SplitScreenRatio,
    top_pct: Option<u8>,
    swap: bool,
) -> SplitPanelLayout {
    let pct = top_pct.map(|p| p.clamp(20, 80)).unwrap_or(match ratio {
        SplitScreenRatio::FiftyFifty => 50,
        SplitScreenRatio::FortySixty => 40,
        SplitScreenRatio::SixtyForty => 60,
    });
    let top = round_even(1920.0 * f64::from(pct) / 100.0);
    let bottom = 1920 - top;
    SplitPanelLayout {
        primary_w: 1080,
        primary_h: if swap { bottom } else { top },
        secondary_w: 1080,
        secondary_h: if swap { top } else { bottom },
        primary_on_top: !swap,
        seam_y_frac: f64::from(top) / 1920.,
    }
}

pub fn split_panel_dims_for(config: &SplitScreenConfig) -> SplitPanelLayout {
    split_panel_dims_with_pct(config.ratio, config.top_pct, config.swap)
}

pub fn three_panel_dims(top_pct: Option<u8>, bottom_pct: Option<u8>) -> (u32, u32, u32) {
    let mut top_p = top_pct.unwrap_or(25).clamp(10, 60);
    let mut bottom_p = bottom_pct.unwrap_or(25).clamp(10, 60);
    if top_p + bottom_p > 80 {
        bottom_p = (80 - top_p).max(10);
        top_p = top_p.min(80 - bottom_p);
    }
    let top_h = round_even(1920.0 * f64::from(top_p) / 100.0);
    let bottom_h = round_even(1920.0 * f64::from(bottom_p) / 100.0);
    let center_h = 1920 - top_h - bottom_h;
    (top_h, center_h, bottom_h)
}

/// Blurred cover backdrop. Blurring at quarter resolution then upscaling looks
/// the same as a full-size `gblur=sigma=24` at a sixteenth of the pixels.
fn blur_cover_filter(w: u32, h: u32) -> String {
    let (bw, bh) = (
        crate::pipeline::quarter_even(w),
        crate::pipeline::quarter_even(h),
    );
    format!("scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh},gblur=sigma=6,scale={w}:{h}:flags=bilinear")
}

pub fn fit_panel_filter(
    input_label: &str,
    w: u32,
    h: u32,
    fit: SplitPanelFit,
    out_label: &str,
) -> String {
    let cover = format!("scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}");
    match fit {
        SplitPanelFit::Cover => format!("{input_label}{cover},setsar=1{out_label}"),
        SplitPanelFit::ContainBlur => {
            let id = out_label.trim_matches(['[', ']']);
            let blur = blur_cover_filter(w, h);
            format!("{input_label}split=2[{id}_bg][{id}_fg];[{id}_bg]{blur}[{id}_blur];[{id}_fg]scale={w}:{h}:force_original_aspect_ratio=decrease[{id}_sharp];[{id}_blur][{id}_sharp]overlay=(W-w)/2:(H-h)/2,setsar=1{out_label}")
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct PrimaryPanelFraming<'a> {
    pub reframe: ReframeMode,
    pub free_crop: Option<&'a FreeCrop>,
    pub speakers: &'a [SpeakerSegment],
}

impl PrimaryPanelFraming<'_> {
    pub(crate) fn graph(
        self,
        input: &str,
        w: u32,
        h: u32,
        fit: SplitPanelFit,
        output: &str,
    ) -> Vec<String> {
        let filter = match self.reframe {
            ReframeMode::FreeCrop => {
                if let Some(layers) = self.free_crop.and_then(FreeCrop::layers) {
                    return pipeline::layered_free_crop_graph(
                        input, layers, w, h, output, "split_crop_",
                    );
                }
                pipeline::free_crop_filter(
                    self.free_crop.and_then(FreeCrop::legacy).unwrap_or_default(),
                    w,
                    h,
                )
            }
            ReframeMode::FaceTracking if !self.speakers.is_empty() => {
                format!("{},setsar=1", pipeline::cut_crop_filter(self.speakers, w, h))
            }
            ReframeMode::BlackBars => pipeline::black_bars(w, h),
            ReframeMode::BlurredFill => {
                return vec![fit_panel_filter(
                    input, w, h, SplitPanelFit::ContainBlur, output,
                )];
            }
            _ => return vec![fit_panel_filter(input, w, h, fit, output)],
        };
        vec![format!("{input}{filter}{output}")]
    }
}

/// Same placement as the web preview: the fitted image is scaled by `zoom`
/// around its center, then shifted by `pan` times half of the gap between the
/// image and the panel on each axis (overflow for fill, free space for fit).
pub fn framed_panel_filter(
    input_label: &str,
    w: u32,
    h: u32,
    fit: SplitPanelFit,
    frame: PanelFrame,
    out_label: &str,
) -> String {
    if frame.is_default() {
        return fit_panel_filter(input_label, w, h, fit, out_label);
    }
    let sw = round_even(f64::from(w) * frame.zoom);
    let sh = round_even(f64::from(h) * frame.zoom);
    match fit {
        SplitPanelFit::Cover => {
            let fx = (1. - frame.pan_x) / 2.;
            let fy = (1. - frame.pan_y) / 2.;
            format!("{input_label}scale={sw}:{sh}:force_original_aspect_ratio=increase,crop={w}:{h}:(in_w-{w})*{fx:.4}:(in_h-{h})*{fy:.4},setsar=1{out_label}")
        }
        SplitPanelFit::ContainBlur => {
            let id = out_label.trim_matches(['[', ']']);
            let blur = blur_cover_filter(w, h);
            let x = format!("(W-w)/2{:+.4}*abs(W-w)", frame.pan_x / 2.);
            let y = format!("(H-h)/2{:+.4}*abs(H-h)", frame.pan_y / 2.);
            format!("{input_label}split=2[{id}_bg][{id}_fg];[{id}_bg]{blur}[{id}_blur];[{id}_fg]scale={sw}:{sh}:force_original_aspect_ratio=decrease[{id}_sharp];[{id}_blur][{id}_sharp]overlay={x}:{y},setsar=1{out_label}")
        }
    }
}

/// The center video sets the time base. Darken its top and bottom 4% edge strips
/// with a vertical gradient; unlike an overlay image this survives every encoder.
/// Top and bottom are still images: fit and blur them once, then repeat the frame.
#[cfg(test)]
pub(crate) fn three_panel_graph(config: &SplitScreenConfig) -> Vec<String> {
    three_panel_graph_from("[0:v]", config, PrimaryPanelFraming::default())
}

pub(crate) fn three_panel_graph_from(
    primary_input: &str,
    config: &SplitScreenConfig,
    primary_framing: PrimaryPanelFraming<'_>,
) -> Vec<String> {
    let (top_h, center_h, bottom_h) = three_panel_dims(config.top_pct, config.bottom_pct);
    let (top_fit, center_fit, bottom_fit) = config.three_panel_fits();
    let (top_frame, bottom_frame) = config.three_panel_frames();
    let mut filters = Vec::new();
    for (index, name, height, fit, frame) in [
        (0, "center", center_h, center_fit, PanelFrame::default()),
        (1, "top", top_h, top_fit, top_frame),
        (2, "bottom", bottom_h, bottom_fit, bottom_frame),
    ] {
        let src = format!("[{name}_src]");
        let fitted = format!("[{name}_fit]");
        let (input_label, head, tail) = if index == 0 {
            (primary_input.to_owned(), "setpts=PTS-STARTPTS,fps=30", "")
        } else {
            (
                format!("[{index}:v]"),
                "trim=end_frame=1,setpts=PTS-STARTPTS",
                ",loop=loop=-1:size=1:start=0,settb=1/30,setpts=N",
            )
        };
        filters.push(format!("{input_label}{head}{src}"));
        if index == 0 {
            filters.extend(primary_framing.graph(&src, 1080, height, fit, &fitted));
        } else {
            filters.push(framed_panel_filter(&src, 1080, height, fit, frame, &fitted));
        }
        filters.push(format!("{fitted}format=yuv420p{tail}[{name}]"));
    }
    // One 2px-wide gradient frame, stretched and held: the old per-pixel blend
    // evaluated this expression on every pixel of every frame.
    filters.push(format!("color=black:s=2x{center_h}:r=30,trim=end_frame=1,format=yuva420p,geq=lum='16':cb='128':cr='128':a='255*0.65*max(0,1-min(Y,H-1-Y)/(H*0.04))',scale=1080:{center_h}:flags=neighbor[shade];[center][shade]overlay=0:0:eof_action=repeat:format=auto[shaded];[top][shaded][bottom]vstack=inputs=3:shortest=1[stacked]"));
    filters
}

/// Three-panel graph when top and bottom inputs are pre-rendered 30fps 1080xH timed banner tracks.
pub(crate) fn three_panel_graph_from_timed(
    primary_input: &str,
    config: &SplitScreenConfig,
    primary_framing: PrimaryPanelFraming<'_>,
) -> Vec<String> {
    let (_top_h, center_h, _bottom_h) = three_panel_dims(config.top_pct, config.bottom_pct);
    let (_top_fit, center_fit, _bottom_fit) = config.three_panel_fits();
    let mut filters = vec![format!(
        "{primary_input}setpts=PTS-STARTPTS,fps=30[center_src]"
    )];
    filters.extend(primary_framing.graph("[center_src]", 1080, center_h, center_fit, "[center_fit]"));
    filters.extend([
        "[center_fit]format=yuv420p[center]".to_owned(),
        "[1:v]setpts=PTS-STARTPTS,fps=30,format=yuv420p[top]".to_owned(),
        "[2:v]setpts=PTS-STARTPTS,fps=30,format=yuv420p[bottom]".to_owned(),
        format!("color=black:s=2x{center_h}:r=30,trim=end_frame=1,format=yuva420p,geq=lum='16':cb='128':cr='128':a='255*0.65*max(0,1-min(Y,H-1-Y)/(H*0.04))',scale=1080:{center_h}:flags=neighbor[shade];[center][shade]overlay=0:0:eof_action=repeat:format=auto[shaded];[top][shaded][bottom]vstack=inputs=3:shortest=1[stacked]"),
    ]);
    filters
}

pub(crate) fn stack_panels(layout: SplitPanelLayout) -> String {
    let panels = if layout.primary_on_top {
        "[primary][secondary]"
    } else {
        "[secondary][primary]"
    };
    format!("{panels}vstack=inputs=2:shortest=1[stacked]")
}

pub fn resolve_local_media_path(clips_dir: &Path, rel_path: &str) -> Result<PathBuf> {
    let normalized = rel_path.replace('\\', "/");
    let rel = Path::new(&normalized);
    if normalized.is_empty()
        || normalized.contains(':')
        || rel
            .components()
            .any(|c| !matches!(c, Component::CurDir | Component::Normal(_)))
    {
        bail!("invalid local media path");
    }
    let root = clips_dir.canonicalize().context("resolving CLIPS_DIR")?;
    let path = root
        .join(rel)
        .canonicalize()
        .context("local media file not found")?;
    if !path.starts_with(&root) || !path.is_file() {
        bail!("invalid local media path");
    }
    Ok(path)
}

#[derive(Debug, Clone)]
pub struct PreparedBrollClip {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    pub path: PathBuf,
    pub duration_sec: f64,
    pub source_start_sec: f64,
    pub fps: f64,
    pub is_image: bool,
}

impl From<&PreparedBrollClip> for BrollCatalogItem {
    fn from(clip: &PreparedBrollClip) -> Self {
        Self {
            id: clip.id.clone(),
            label: clip.label.clone(),
            description: clip.description.clone(),
            duration_sec: clip.duration_sec,
            is_image: clip.is_image,
        }
    }
}

pub fn needs_visual_summary(label: &str) -> bool {
    let label = label.trim();
    if label.starts_with("https://") || label.starts_with("http://") {
        return true;
    }
    let stem = label
        .rsplit_once('.')
        .filter(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "mp4"
                    | "mov"
                    | "mkv"
                    | "webm"
                    | "avi"
                    | "m4v"
                    | "jpg"
                    | "jpeg"
                    | "png"
                    | "webp"
                    | "gif"
                    | "bmp"
            )
        })
        .map_or(label, |(s, _)| s);
    let normalized = stem.to_ascii_lowercase();
    let tokens: Vec<_> = normalized
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect();
    if tokens.is_empty()
        || tokens
            .iter()
            .all(|token| token.chars().all(|c| c.is_ascii_hexdigit()))
    {
        return true;
    }
    const GENERIC: &[&str] = &[
        "b",
        "broll",
        "roll",
        "clip",
        "video",
        "upload",
        "media",
        "stock",
        "footage",
        "untitled",
        "img",
        "image",
        "photo",
        "picture",
        "frame",
        "capture",
        "screenshot",
        "generated",
        "vid",
        "mov",
        "dsc",
        "pxl",
        "dji",
        "screen",
        "recording",
        "mp4",
        "jpg",
        "jpeg",
        "png",
        "webp",
        "final",
        "edit",
        "trim",
        "copy",
    ];
    let generic = |token: &str| {
        GENERIC.contains(&token)
            || token.bytes().any(|c| c.is_ascii_digit())
            || (token.len() >= 8
                && !token.chars().any(|c| c.is_whitespace())
                && token.chars().all(|c| c.is_ascii_alphanumeric())
                && !token.chars().any(|c| "aeiou".contains(c)))
    };
    tokens.iter().all(|token| generic(token))
}

async fn summarize(
    clip: &PreparedBrollClip,
    tools: &ToolPaths,
    llm: &LlmClient,
    cancel: &CancellationToken,
) -> Option<String> {
    let mut frames = Vec::new();
    if clip.is_image {
        if let Ok(out) = tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .arg("-i")
                .arg(&clip.path)
                .args([
                    "-vf",
                    "scale='min(512,iw)':-2",
                    "-frames:v",
                    "1",
                    "-c:v",
                    "mjpeg",
                    "-q:v",
                    "4",
                    "-f",
                    "image2pipe",
                    "pipe:1",
                ]),
            Duration::from_secs(20),
            cancel,
        )
        .await
        {
            if !out.stdout.is_empty() {
                frames.push(STANDARD.encode(out.stdout));
            }
        }
    } else {
        for fraction in [0.2, 0.5, 0.8] {
            if let Ok(out) = tools::run(
                tools::ffmpeg(&tools.ffmpeg)
                    .args(["-ss", &format!("{:.6}", clip.duration_sec * fraction), "-i"])
                    .arg(&clip.path)
                    .args([
                        "-map",
                        "0:v:0",
                        "-vf",
                        "scale='min(512,iw)':-2",
                        "-frames:v",
                        "1",
                        "-c:v",
                        "mjpeg",
                        "-q:v",
                        "4",
                        "-f",
                        "image2pipe",
                        "pipe:1",
                    ]),
                Duration::from_secs(20),
                cancel,
            )
            .await
            {
                if !out.stdout.is_empty() {
                    frames.push(STANDARD.encode(out.stdout));
                }
            }
        }
    }
    tokio::select! { biased; _ = cancel.cancelled() => None, result = llm.describe_broll_frames(&clip.label, &frames) => result }
}

async fn trim_broll_clip(
    pipeline: &Pipeline,
    src: &Path,
    start: f64,
    end: f64,
    out: &Path,
    cancel: &CancellationToken,
) -> Result<tools::MediaInfo> {
    let tools = &pipeline.config.tools;
    let mut cmd = tools::ffmpeg_threaded(&tools.ffmpeg, pipeline.config.filter_threads);
    cmd.args(["-ss", &format!("{start:.6}"), "-i"])
        .arg(src)
        .args([
            "-t",
            &format!("{:.6}", end - start),
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-c:a",
            "aac",
        ]);
    tools::video_encoder_intermediate(&mut cmd);
    tools::run(cmd.arg(out), pipeline.config.render_timeout, cancel).await?;
    tools::probe_media_cancel(&tools.ffprobe, out, cancel).await
}

#[allow(clippy::too_many_arguments)]
async fn trim_broll_clip_verified(
    pipeline: &Pipeline,
    src: &Path,
    cov: &VerifiedCoverage,
    has_audio: bool,
    start: f64,
    end: f64,
    out: &Path,
    cancel: &CancellationToken,
) -> Result<tools::MediaInfo> {
    let tools = &pipeline.config.tools;
    let s_pts = cov
        .source_sec_to_file_pts_ceil(start)
        .context("invalid B-roll trim start")?;
    let e_pts = cov
        .source_sec_to_file_pts_ceil(end)
        .context("invalid B-roll trim end")?;
    let (preroll, read_span) = cov.preroll_seek_and_span(start, end);
    let mut cmd = tools::ffmpeg_threaded(&tools.ffmpeg, pipeline.config.filter_threads);
    cmd.arg("-copyts");
    if let Some(preroll) = preroll {
        cmd.args(["-ss", &format!("{preroll:.6}")]);
    }
    cmd.args(["-t", &format!("{read_span:.6}"), "-i"])
        .arg(src)
        .args([
            "-vf",
            &format!("trim=start_pts={s_pts}:end_pts={e_pts},setpts=PTS-STARTPTS"),
            "-map",
            "0:v:0",
        ]);
    if cov.has_audio && has_audio {
        let (a_start, a_end) = cov.audio_trim_bounds(start, end);
        cmd.args([
            "-af",
            &format!("atrim=start={a_start:.6}:end={a_end:.6},asetpts=PTS-STARTPTS"),
            "-map",
            "0:a:0",
            "-c:a",
            "aac",
        ]);
    } else {
        cmd.arg("-an");
    }
    tools::video_encoder_intermediate(&mut cmd);
    cmd.args(["-movflags", "+faststart"]);
    tools::run(cmd.arg(out), pipeline.config.render_timeout, cancel).await?;
    tools::probe_media_cancel(&tools.ffprobe, out, cancel).await
}

pub async fn prepare_broll_sources(
    pipeline: &Pipeline,
    config: &SplitScreenConfig,
    work_dir: &Path,
    run_vision: bool,
    llm: Option<&LlmClient>,
    cancel: &CancellationToken,
) -> Result<Vec<PreparedBrollClip>> {
    prepare_broll_sources_cached(
        pipeline, config, None, work_dir, run_vision, llm, None, cancel,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn prepare_broll_sources_cached(
    pipeline: &Pipeline,
    config: &SplitScreenConfig,
    allowed_video_ids: Option<&std::collections::HashSet<String>>,
    work_dir: &Path,
    run_vision: bool,
    llm: Option<&LlmClient>,
    render_cache: Option<&crate::pipeline::RenderJobCacheCtx>,
    cancel: &CancellationToken,
) -> Result<Vec<PreparedBrollClip>> {
    let tools = &pipeline.config.tools;
    let mut prepared = Vec::new();
    let mut ids = std::collections::HashSet::new();
    for (i, source) in config.clips.iter().enumerate() {
        if source.id.is_empty() || !ids.insert(&source.id) {
            bail!("missing or duplicate B-roll clip ID");
        }
        let is_image = source.is_image();
        if is_image {
            let path = if source.kind == MediaSourceKind::Url {
                let url = source.url.as_deref().context("missing B-roll image URL")?;
                pipeline
                    .download_broll_image(url, work_dir, &format!("broll_img_{i}"), cancel)
                    .await?
            } else {
                resolve_local_media_path(
                    &pipeline.config.clips_dir,
                    source
                        .file_path
                        .as_deref()
                        .context("missing local B-roll image path")?,
                )?
            };
            image::image_dimensions(&path).context("invalid B-roll image file")?;
            prepared.push(PreparedBrollClip {
                id: source.id.clone(),
                label: source.label.clone(),
                description: source
                    .description
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                path,
                duration_sec: 0.,
                source_start_sec: 0.,
                fps: 30.,
                is_image: true,
            });
            continue;
        }
        if allowed_video_ids.is_some_and(|allowed| !allowed.contains(&source.id)) {
            continue;
        }
        let mut start_opt = source.start_sec.filter(|v| v.is_finite());
        let mut end = source.end_sec.filter(|v| v.is_finite());
        let mut reusable_moment = None;
        if start_opt.is_none() && end.is_none() {
            if let Some(prompt) = source
                .moment_prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if llm.is_some() {
                    let req = crate::models::FindMomentRequest {
                        kind: source.kind,
                        url: source.url.clone(),
                        file_path: source.file_path.clone(),
                        prompt: prompt.to_owned(),
                        target_duration_sec: None,
                    };
                    match pipeline.find_moment_for_broll(&req, cancel).await {
                        Ok(found) => {
                            start_opt = Some(found.result.start_sec);
                            end = Some(found.result.end_sec);
                            reusable_moment = found.reusable_media;
                        }
                        Err(err)
                            if cancel.is_cancelled()
                                || err.to_string().contains("job cancelled") =>
                        {
                            return Err(err);
                        }
                        Err(_) => {}
                    }
                }
            }
        }
        let start = start_opt.unwrap_or(0.).max(0.);
        let mut reused_clip = None;
        if let Some(reused) = reusable_moment.filter(|_| source.kind == MediaSourceKind::Url) {
            let trim_end = end
                .unwrap_or(reused.info.duration)
                .min(reused.info.duration);
            if trim_end > start
                && end.is_none_or(|e| {
                    e <= reused.info.duration + crate::pipeline::FIND_MOMENT_MEDIA_TOLERANCE_SEC
                })
            {
                let trimmed = work_dir.join(format!("broll_trim_{i}.mp4"));
                match trim_broll_clip(pipeline, &reused.path, start, trim_end, &trimmed, cancel)
                    .await
                {
                    Ok(trimmed_info) => {
                        reused_clip = Some((trimmed, trimmed_info));
                    }
                    Err(err)
                        if cancel.is_cancelled() || err.to_string().contains("job cancelled") =>
                    {
                        let _ = fs::remove_file(&trimmed);
                        return Err(err);
                    }
                    Err(_) => {
                        let _ = fs::remove_file(&trimmed);
                    }
                }
            }
            drop(reused);
        }
        let (path, info) = if let Some(reused) = reused_clip {
            reused
        } else {
            let outcome = if source.kind == MediaSourceKind::Url {
                let url = source.url.as_deref().context("missing B-roll URL")?;
                let prefix = format!("broll_{i}");
                pipeline
                    .download_broll(
                        url,
                        work_dir,
                        &prefix,
                        start_opt.map(|_| start),
                        end,
                        render_cache,
                        cancel,
                    )
                    .await?
            } else {
                BrollDownloadOutcome::NeedsTrimOrFull {
                    path: resolve_local_media_path(
                        &pipeline.config.clips_dir,
                        source
                            .file_path
                            .as_deref()
                            .context("missing local B-roll file path")?,
                    )?,
                    verified_coverage: None,
                }
            };
            match outcome {
                BrollDownloadOutcome::ExactSection(path) => {
                    let info = tools::probe_media_cancel(&tools.ffprobe, &path, cancel).await?;
                    (path, info)
                }
                BrollDownloadOutcome::NeedsTrimOrFull {
                    mut path,
                    verified_coverage,
                } => {
                    let mut info = tools::probe_media_cancel(&tools.ffprobe, &path, cancel).await?;
                    if start_opt.is_some() || end.is_some() {
                        if let Some(cov) = verified_coverage.as_ref() {
                            let trim_end =
                                end.unwrap_or(cov.covered_end_sec).min(cov.covered_end_sec);
                            if trim_end <= start {
                                bail!("invalid trim for B-roll {}", source.id);
                            }
                            let trimmed = work_dir.join(format!("broll_trim_{i}.mp4"));
                            info = trim_broll_clip_verified(
                                pipeline,
                                &path,
                                cov,
                                info.has_audio,
                                start,
                                trim_end,
                                &trimmed,
                                cancel,
                            )
                            .await?;
                            path = trimmed;
                        } else {
                            let trim_end = end.unwrap_or(info.duration).min(info.duration);
                            if trim_end <= start {
                                bail!("invalid trim for B-roll {}", source.id);
                            }
                            if start > 0. || trim_end < info.duration {
                                let trimmed = work_dir.join(format!("broll_trim_{i}.mp4"));
                                info = trim_broll_clip(
                                    pipeline, &path, start, trim_end, &trimmed, cancel,
                                )
                                .await?;
                                path = trimmed;
                            }
                        }
                    }
                    (path, info)
                }
            }
        };
        prepared.push(PreparedBrollClip {
            id: source.id.clone(),
            label: source.label.clone(),
            description: source
                .description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            path,
            duration_sec: info.duration,
            source_start_sec: start,
            fps: info.fps,
            is_image: false,
        });
    }
    if let Some(llm) = llm.filter(|_| run_vision) {
        let mut pending = prepared
            .iter()
            .cloned()
            .enumerate()
            .filter(|(_, clip)| clip.description.is_none() && needs_visual_summary(&clip.label))
            .collect::<Vec<_>>()
            .into_iter();
        let mut tasks = JoinSet::new();
        let spawn = |tasks: &mut JoinSet<_>, (i, clip): (usize, PreparedBrollClip)| {
            let (tools, llm, cancel) = (tools.clone(), llm.clone(), cancel.clone());
            tasks.spawn(async move { (i, summarize(&clip, &tools, &llm, &cancel).await) });
        };
        for item in pending.by_ref().take(3) {
            spawn(&mut tasks, item);
        }
        while let Some(result) = tasks.join_next().await {
            if let Ok((i, description)) = result {
                prepared[i].description = description;
            }
            if !cancel.is_cancelled() {
                if let Some(item) = pending.next() {
                    spawn(&mut tasks, item);
                }
            }
        }
    }
    if cancel.is_cancelled() {
        bail!("job cancelled");
    }
    Ok(prepared)
}

pub(crate) fn secondary_seek(raw_start: f64, clip: &PreparedBrollClip) -> f64 {
    raw_start.clamp(0., (clip.duration_sec - 1. / clip.fps.min(30.)).max(0.))
}

struct BrollSpan<'a> {
    clip_id: &'a str,
    end: f64,
    source_start: f64,
    source_end: Option<f64>,
    hold: bool,
}

fn shifted_broll_spans(
    segments: &[SplitScreenSegment],
    duration: f64,
    offset: f64,
) -> Vec<BrollSpan<'_>> {
    let mut spans = Vec::with_capacity(segments.len() + 1);
    if offset > 0. {
        let first = &segments[0];
        spans.push(BrollSpan {
            clip_id: &first.clip_id,
            end: offset.min(duration),
            source_start: first.source_start_sec.unwrap_or(0.),
            source_end: first.source_end_sec,
            hold: true,
        });
    }
    for segment in segments {
        let start = segment.at_start + offset;
        let end = (segment.at_end + offset).min(duration);
        if end <= start.max(0.) {
            continue;
        }
        spans.push(BrollSpan {
            clip_id: &segment.clip_id,
            end,
            source_start: segment.source_start_sec.unwrap_or(0.) + (-start).max(0.),
            source_end: segment.source_end_sec,
            hold: false,
        });
    }
    let last = segments.last().unwrap();
    if last.at_end + offset < duration - 1e-3 {
        let source_start = last.source_start_sec.unwrap_or(0.);
        let natural_end = source_start + last.at_end - last.at_start;
        let source_end = last
            .source_end_sec
            .map_or(natural_end, |end| end.min(natural_end));
        spans.push(BrollSpan {
            clip_id: &last.clip_id,
            end: duration,
            source_start: (source_end - 1. / 30.).max(source_start),
            source_end: last.source_end_sec,
            hold: true,
        });
    }
    spans
}

pub fn quantize_offset_frames(seconds: f64) -> i64 {
    if !seconds.is_finite() || seconds == 0. {
        return 0;
    }
    (seconds * 30.).round() as i64
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct LoopCycleSlice<'a> {
    pub clip_id: &'a str,
    pub source_start: f64,
    pub frames: u64,
    pub prefix_start: u64,
    pub prefix_end: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum LoopFragmentKey {
    LeadHold,
    FullSlice(usize),
    PartialHead,
    PartialTail,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct LoopRenderFragment<'a> {
    pub key: LoopFragmentKey,
    pub clip_id: &'a str,
    pub source_start: f64,
    pub frames: u64,
    pub hold: bool,
}

pub(crate) fn build_loop_base_cycle<'a>(
    segments: &'a [SplitScreenSegment],
    prepared_map: &HashMap<String, PreparedBrollClip>,
) -> Result<Vec<LoopCycleSlice<'a>>> {
    let mut slices = Vec::new();
    let mut prefix = 0_u64;
    for seg in segments {
        let clip = prepared_map
            .get(&seg.clip_id)
            .ok_or_else(|| anyhow!("unknown B-roll clip {}", seg.clip_id))?;
        let requested = (seg.at_end - seg.at_start).max(0.);
        if requested <= 1e-4 {
            continue;
        }
        let (source_start, effective_len) = if clip.is_image {
            (0., requested)
        } else {
            let eof = clip.duration_sec.max(0.);
            if eof <= 1e-4 {
                continue;
            }
            let raw_start = seg
                .source_start_sec
                .filter(|v| v.is_finite())
                .unwrap_or(0.)
                .max(0.);
            let source_start = raw_start.min((eof - 0.05).max(0.));
            let explicit_cap = seg
                .source_end_sec
                .filter(|v| v.is_finite())
                .map(|end| (end - source_start).max(0.));
            let eof_cap = (eof - source_start).max(0.);
            let mut len = requested.min(eof_cap);
            if let Some(cap) = explicit_cap {
                len = len.min(cap);
            }
            (source_start, len)
        };
        if effective_len <= 1e-4 {
            continue;
        }
        let frames = (effective_len * 30.).round().max(1.) as u64;
        slices.push(LoopCycleSlice {
            clip_id: &seg.clip_id,
            source_start,
            frames,
            prefix_start: prefix,
            prefix_end: prefix + frames,
        });
        prefix += frames;
    }
    if slices.is_empty() {
        bail!("invalid B-roll loop cycle");
    }
    Ok(slices)
}

pub(crate) fn expand_loop_cycle_plan<'a>(
    slices: &[LoopCycleSlice<'a>],
    total_frames: u64,
    offset_frames: i64,
) -> Vec<LoopRenderFragment<'a>> {
    let cycle_frames = slices.last().map_or(0, |s| s.prefix_end);
    if cycle_frames == 0 || total_frames == 0 {
        return vec![];
    }
    let mut out = Vec::new();
    let lead_frames = if offset_frames > 0 {
        (offset_frames as u64).min(total_frames)
    } else {
        0
    };
    if lead_frames > 0 {
        out.push(LoopRenderFragment {
            key: LoopFragmentKey::LeadHold,
            clip_id: slices[0].clip_id,
            source_start: slices[0].source_start,
            frames: lead_frames,
            hold: true,
        });
    }
    let mut remaining = total_frames - lead_frames;
    if remaining == 0 {
        return out;
    }

    let c_i64 = cycle_frames as i64;
    let rel0 = lead_frames as i64 - offset_frames;
    let p0 = (((rel0 % c_i64) + c_i64) % c_i64) as u64;
    let mut idx = slices
        .iter()
        .position(|s| p0 >= s.prefix_start && p0 < s.prefix_end)
        .unwrap_or(0);
    let local_offset = p0 - slices[idx].prefix_start;

    if local_offset > 0 {
        let avail = slices[idx].frames - local_offset;
        let take = remaining.min(avail);
        out.push(LoopRenderFragment {
            key: LoopFragmentKey::PartialHead,
            clip_id: slices[idx].clip_id,
            source_start: slices[idx].source_start + (local_offset as f64 / 30.),
            frames: take,
            hold: false,
        });
        remaining -= take;
        idx = (idx + 1) % slices.len();
    }

    while remaining > 0 {
        let s = &slices[idx];
        if remaining >= s.frames {
            out.push(LoopRenderFragment {
                key: LoopFragmentKey::FullSlice(idx),
                clip_id: s.clip_id,
                source_start: s.source_start,
                frames: s.frames,
                hold: false,
            });
            remaining -= s.frames;
            idx = (idx + 1) % slices.len();
        } else {
            out.push(LoopRenderFragment {
                key: LoopFragmentKey::PartialTail,
                clip_id: s.clip_id,
                source_start: s.source_start,
                frames: remaining,
                hold: false,
            });
            remaining = 0;
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
pub async fn render_broll_track(
    segments: &[SplitScreenSegment],
    prepared_map: &HashMap<String, PreparedBrollClip>,
    w: u32,
    h: u32,
    fit: SplitPanelFit,
    clip_dur: f64,
    sync_offset_sec: f64,
    loop_secondary: bool,
    need_audio: bool,
    out_path: &Path,
    tools: &ToolPaths,
    filter_threads: Option<u32>,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<()> {
    if segments.is_empty() || !clip_dur.is_finite() || clip_dur <= 0. {
        bail!("invalid B-roll timeline");
    }
    let piece_dir = tempfile::tempdir_in(out_path.parent().context("no B-roll output directory")?)?;
    let mut list = String::from("ffconcat version 1.0\n");

    let has_video = segments
        .iter()
        .any(|seg| prepared_map.get(&seg.clip_id).is_some_and(|c| !c.is_image));
    if loop_secondary && has_video {
        let total_frames = (clip_dur * 30.).round().max(1.) as u64;
        let offset_frames = quantize_offset_frames(sync_offset_sec);
        let slices = build_loop_base_cycle(segments, prepared_map)?;
        let fragments = expand_loop_cycle_plan(&slices, total_frames, offset_frames);
        let mut encoded_pieces: HashMap<LoopFragmentKey, String> = HashMap::new();
        let mut audio_cache: HashMap<String, bool> = HashMap::new();

        for frag in &fragments {
            let duration = frag.frames as f64 / 30.;
            let piece_name = if let Some(existing) = encoded_pieces.get(&frag.key) {
                existing.clone()
            } else {
                let name = match frag.key {
                    LoopFragmentKey::LeadHold => "piece-lead.mov".to_owned(),
                    LoopFragmentKey::PartialHead => "piece-head.mov".to_owned(),
                    LoopFragmentKey::FullSlice(i) => format!("piece-full-{i}.mov"),
                    LoopFragmentKey::PartialTail => "piece-tail.mov".to_owned(),
                };
                let clip = prepared_map
                    .get(frag.clip_id)
                    .ok_or_else(|| anyhow!("unknown B-roll clip {}", frag.clip_id))?;
                let mut cmd = tools::ffmpeg_threaded(&tools.ffmpeg, filter_threads);
                let norm = if clip.is_image {
                    "trim=end_frame=1,setpts=PTS-STARTPTS"
                } else {
                    "setpts=PTS-STARTPTS,fps=30"
                };
                let mut graph = format!("[0:v:0]{norm}[norm];");
                graph.push_str(&fit_panel_filter("[norm]", w, h, fit, "[fit]"));
                if clip.is_image {
                    cmd.arg("-i").arg(&clip.path);
                    graph.push_str(&format!(
                        ";[fit]format=yuv420p,loop=loop={}:size=1:start=0,settb=1/30,setpts=N[v]",
                        frag.frames - 1
                    ));
                    if need_audio {
                        tools::silence(&mut cmd, duration + 0.1);
                        graph.push_str(&format!(
                            ";[1:a:0]aresample=44100,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,atrim=end_sample={}[a]",
                            frag.frames * 1470
                        ));
                    }
                } else {
                    let last_frame = (clip.duration_sec - 1. / 30.).max(0.);
                    let seek_start = secondary_seek(frag.source_start.min(last_frame), clip);
                    cmd.args(["-ss", &format!("{seek_start:.6}"), "-i"])
                        .arg(&clip.path);
                    graph.push_str(";[fit]");
                    if frag.hold {
                        graph.push_str("trim=end_frame=1,");
                    } else {
                        graph.push_str(&format!("trim=duration={duration:.6},"));
                    }
                    graph.push_str(&format!(
                        "tpad=stop_mode=clone:stop_duration={duration:.6},trim=end_frame={},setpts=PTS-STARTPTS[v]",
                        frag.frames
                    ));
                    if need_audio {
                        graph.push(';');
                        let has_audio = if !frag.hold && frag.source_start < clip.duration_sec {
                            if let Some(&cached) = audio_cache.get(frag.clip_id) {
                                cached
                            } else {
                                let probed =
                                    tools::probe_media_cancel(&tools.ffprobe, &clip.path, cancel)
                                        .await?
                                        .has_audio;
                                audio_cache.insert(frag.clip_id.to_owned(), probed);
                                probed
                            }
                        } else {
                            false
                        };
                        if has_audio {
                            graph.push_str(&format!(
                                "[0:a:0]aresample=44100,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,atrim=0:{duration:.6},apad=whole_dur={duration:.6},atrim=end_sample={}[a]",
                                frag.frames * 1470
                            ));
                        } else {
                            tools::silence(&mut cmd, duration + 0.1);
                            graph.push_str(&format!(
                                "[1:a:0]aresample=44100,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,atrim=end_sample={}[a]",
                                frag.frames * 1470
                            ));
                        }
                    }
                }
                cmd.args(["-filter_complex", &graph, "-map", "[v]"]);
                if clip.is_image {
                    cmd.args(["-r", "30"]);
                }
                tools::video_encoder_intermediate(&mut cmd);
                if need_audio {
                    cmd.args([
                        "-map",
                        "[a]",
                        "-c:a",
                        "pcm_s16le",
                        "-ac",
                        "2",
                        "-ar",
                        "44100",
                    ]);
                }
                tools::run(
                    cmd.args(["-t", &format!("{duration:.6}")])
                        .arg(piece_dir.path().join(&name)),
                    timeout,
                    cancel,
                )
                .await?;
                encoded_pieces.insert(frag.key, name.clone());
                name
            };
            list.push_str(&format!("file {piece_name}\nduration {duration:.6}\n"));
        }

        let exact_dur = total_frames as f64 / 30.;
        let list_path = piece_dir.path().join("pieces.ffconcat");
        fs::write(&list_path, list)?;
        let mut cmd = tools::ffmpeg(&tools.ffmpeg);
        cmd.args(["-f", "concat", "-i"])
            .arg(list_path)
            .args(["-map", "0:v:0", "-c:v", "copy"]);
        if need_audio {
            cmd.args(["-map", "0:a:0", "-c:a", "aac", "-ac", "2", "-ar", "44100"]);
        }
        tools::run(
            cmd.args(["-t", &format!("{exact_dur:.6}")]).arg(out_path),
            timeout,
            cancel,
        )
        .await?;
        return Ok(());
    }

    let mut prev_frame = 0;
    let total_frames = (clip_dur * 30. - 1e-6).ceil() as u64;
    let spans = shifted_broll_spans(segments, clip_dur, sync_offset_sec);
    for (i, span) in spans.iter().enumerate() {
        let end_frame = if i + 1 == spans.len() {
            total_frames
        } else {
            (span.end * 30.).round() as u64
        }
        .min(total_frames);
        if end_frame <= prev_frame {
            continue;
        }
        let frames = end_frame - prev_frame;
        prev_frame = end_frame;
        let duration = frames as f64 / 30.;
        let clip = prepared_map
            .get(span.clip_id)
            .ok_or_else(|| anyhow!("unknown B-roll clip {}", span.clip_id))?;
        let mut cmd = tools::ffmpeg_threaded(&tools.ffmpeg, filter_threads);
        // Still images: fit and blur the single frame once, then repeat it.
        let norm = if clip.is_image {
            "trim=end_frame=1,setpts=PTS-STARTPTS"
        } else {
            "setpts=PTS-STARTPTS,fps=30"
        };
        let mut graph = format!("[0:v:0]{norm}[norm];");
        graph.push_str(&fit_panel_filter("[norm]", w, h, fit, "[fit]"));
        if clip.is_image {
            cmd.arg("-i").arg(&clip.path);
            graph.push_str(&format!(
                ";[fit]format=yuv420p,loop=loop={}:size=1:start=0,settb=1/30,setpts=N[v]",
                frames - 1
            ));
            if need_audio {
                tools::silence(&mut cmd, duration);
                graph.push(';');
                graph.push_str(&tools::audio_filter("1:a:0", "a", duration, ""));
            }
        } else {
            let hold = span.hold || span.source_end.is_some_and(|end| span.source_start >= end);
            let last_frame = span
                .source_end
                .map_or(clip.duration_sec, |end| end - 1. / 30.);
            let seek_start = secondary_seek(span.source_start.min(last_frame.max(0.)), clip);
            let cap = span
                .source_end
                .map(|end| (end - span.source_start).max(1. / 30.))
                .filter(|&cap| cap < duration - 1e-3);
            if sync_offset_sec == 0.
                && seek_start == 0.
                && span.source_end.is_none()
                && segments.len() == 1
                && duration > clip.duration_sec + 1e-6
            {
                cmd.args(["-stream_loop", "-1"]);
            }
            cmd.args(["-ss", &format!("{seek_start:.6}"), "-i"])
                .arg(&clip.path);
            graph.push_str(";[fit]");
            if hold {
                graph.push_str("trim=end_frame=1,");
            } else if let Some(cap) = cap {
                graph.push_str(&format!("trim=duration={cap:.6},"));
            }
            graph.push_str(&format!("tpad=stop_mode=clone:stop_duration={duration:.6},trim=end_frame={frames},setpts=PTS-STARTPTS[v]"));
            if need_audio {
                graph.push(';');
                if !hold
                    && span.source_start < clip.duration_sec
                    && tools::probe_media_cancel(&tools.ffprobe, &clip.path, cancel)
                        .await?
                        .has_audio
                {
                    let trim = cap.map_or_else(String::new, |cap| format!("atrim=0:{cap:.6},"));
                    graph.push_str(&format!(
                        "[0:a:0]aresample=44100,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,{trim}apad=whole_dur={duration:.6},atrim=end_sample={}[a]",
                        frames * 1470
                    ));
                } else {
                    tools::silence(&mut cmd, duration);
                    graph.push_str(&tools::audio_filter("1:a:0", "a", duration, ""));
                }
            }
        }
        cmd.args(["-filter_complex", &graph, "-map", "[v]"]);
        if clip.is_image {
            // image2 defaults to 25fps; pin 30fps so pieces concat-copy cleanly.
            cmd.args(["-r", "30"]);
        }
        tools::video_encoder_intermediate(&mut cmd);
        if need_audio {
            cmd.args([
                "-map",
                "[a]",
                "-c:a",
                "pcm_s16le",
                "-ac",
                "2",
                "-ar",
                "44100",
            ]);
        }
        let piece = format!("piece-{i}.mov");
        tools::run(
            cmd.args(["-t", &format!("{duration:.6}")])
                .arg(piece_dir.path().join(&piece)),
            timeout,
            cancel,
        )
        .await?;
        list.push_str(&format!("file {piece}\nduration {duration:.6}\n"));
    }
    let list_path = piece_dir.path().join("pieces.ffconcat");
    fs::write(&list_path, list)?;
    let mut cmd = tools::ffmpeg(&tools.ffmpeg);
    cmd.args(["-f", "concat", "-i"])
        .arg(list_path)
        .args(["-map", "0:v:0", "-c:v", "copy"]);
    if need_audio {
        cmd.args(["-map", "0:a:0", "-c:a", "aac", "-ac", "2", "-ar", "44100"]);
    }
    tools::run(
        cmd.args(["-t", &format!("{clip_dur:.6}")]).arg(out_path),
        timeout,
        cancel,
    )
    .await?;
    Ok(())
}

async fn render_empty_broll_piece(
    w: u32,
    h: u32,
    frames: u64,
    need_audio: bool,
    intermediate_audio: bool,
    out_path: &Path,
    tools: &ToolPaths,
    filter_threads: Option<u32>,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<()> {
    let duration = frames as f64 / 30.;
    let mut cmd = tools::ffmpeg_threaded(&tools.ffmpeg, filter_threads);
    cmd.args([
        "-f",
        "lavfi",
        "-i",
        &format!("color=c=black:s={w}x{h}:r=30:d={:.6}", duration + 0.1),
    ]);
    let mut graph = format!("[0:v:0]format=yuv420p,trim=end_frame={frames},setpts=PTS-STARTPTS[v]");
    if need_audio {
        tools::silence(&mut cmd, duration + 0.1);
        graph.push_str(&format!(
            ";[1:a:0]aresample=44100,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,atrim=end_sample={}[a]",
            frames * 1470
        ));
    }
    cmd.args(["-filter_complex", &graph, "-map", "[v]", "-r", "30"]);
    tools::video_encoder_intermediate(&mut cmd);
    if need_audio {
        if intermediate_audio {
            cmd.args([
                "-map",
                "[a]",
                "-c:a",
                "pcm_s16le",
                "-ac",
                "2",
                "-ar",
                "44100",
            ]);
        } else {
            cmd.args(["-map", "[a]", "-c:a", "aac", "-ac", "2", "-ar", "44100"]);
        }
    }
    tools::run(
        cmd.args(["-t", &format!("{duration:.6}")]).arg(out_path),
        timeout,
        cancel,
    )
    .await?;
    Ok(())
}

fn contiguous_index_runs(indices: &[usize]) -> Vec<(usize, usize)> {
    let mut runs = Vec::new();
    let mut i = 0;
    while i < indices.len() {
        let start = indices[i];
        let mut len = 1;
        while i + len < indices.len() && indices[i + len] == start + len {
            len += 1;
        }
        runs.push((start, len));
        i += len;
    }
    runs
}

#[allow(clippy::too_many_arguments)]
pub async fn render_broll_parts_track(
    parts: &[SplitPart],
    cut_frames: &[u64],
    catalog: &[BrollCatalogItem],
    prepared_map: &HashMap<String, PreparedBrollClip>,
    w: u32,
    h: u32,
    fit: SplitPanelFit,
    need_audio: bool,
    out_path: &Path,
    tools: &ToolPaths,
    filter_threads: Option<u32>,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<()> {
    if parts.is_empty() || cut_frames.is_empty() {
        bail!("invalid splitParts");
    }
    let total_frames: u64 = cut_frames.iter().sum();
    if total_frames == 0 {
        bail!("empty primary cut frames");
    }
    let total_dur = total_frames as f64 / 30.;

    // Single-part shared mode: invoke render_broll_track once directly.
    if parts.len() == 1 && parts[0].primary_cut_indices().len() == cut_frames.len() {
        match &parts[0] {
            SplitPart::Broll {
                split_timeline,
                sync_offset_sec,
                loop_secondary,
                ..
            } => {
                let has_video = split_timeline
                    .iter()
                    .any(|seg| prepared_map.get(&seg.clip_id).is_some_and(|c| !c.is_image));
                let loop_active = loop_secondary.unwrap_or(false) && has_video;
                let normalized = llm::normalize_split_timeline_for_mode(
                    split_timeline.clone(),
                    total_dur,
                    catalog,
                    0.2,
                    true,
                    loop_active,
                );
                return render_broll_track(
                    &normalized,
                    prepared_map,
                    w,
                    h,
                    fit,
                    total_dur,
                    sync_offset_sec.unwrap_or(0.),
                    loop_active,
                    need_audio,
                    out_path,
                    tools,
                    filter_threads,
                    timeout,
                    cancel,
                )
                .await;
            }
            SplitPart::Empty { .. } => {
                return render_empty_broll_piece(
                    w,
                    h,
                    total_frames,
                    need_audio,
                    false,
                    out_path,
                    tools,
                    filter_threads,
                    timeout,
                    cancel,
                )
                .await;
            }
            SplitPart::Banners { .. } => bail!("banners part is invalid for two-panel split"),
        }
    }

    let piece_dir = tempfile::tempdir_in(out_path.parent().context("no B-roll output directory")?)?;
    // (start_cut_idx, piece_filename, duration_sec)
    let mut ordered_pieces: Vec<(usize, String, f64)> = Vec::new();

    for (p_idx, part) in parts.iter().enumerate() {
        match part {
            SplitPart::Empty {
                primary_cut_indices,
            } => {
                for (start_cut, run_len) in contiguous_index_runs(primary_cut_indices) {
                    let run_frames: u64 = cut_frames[start_cut..start_cut + run_len].iter().sum();
                    let run_dur = run_frames as f64 / 30.;
                    let name = format!("run-{start_cut}.mov");
                    render_empty_broll_piece(
                        w,
                        h,
                        run_frames,
                        need_audio,
                        true,
                        &piece_dir.path().join(&name),
                        tools,
                        filter_threads,
                        timeout,
                        cancel,
                    )
                    .await?;
                    ordered_pieces.push((start_cut, name, run_dur));
                }
            }
            SplitPart::Broll {
                primary_cut_indices,
                split_timeline,
                sync_offset_sec,
                loop_secondary,
            } => {
                let part_frames: u64 = primary_cut_indices.iter().map(|&idx| cut_frames[idx]).sum();
                let part_dur = part_frames as f64 / 30.;
                let has_video = split_timeline
                    .iter()
                    .any(|seg| prepared_map.get(&seg.clip_id).is_some_and(|c| !c.is_image));
                let loop_active = loop_secondary.unwrap_or(false) && has_video;
                let normalized = llm::normalize_split_timeline_for_mode(
                    split_timeline.clone(),
                    part_dur,
                    catalog,
                    0.2,
                    true,
                    loop_active,
                );
                let part_track = piece_dir.path().join(format!("part-{p_idx}.mp4"));
                render_broll_track(
                    &normalized,
                    prepared_map,
                    w,
                    h,
                    fit,
                    part_dur,
                    sync_offset_sec.unwrap_or(0.),
                    loop_active,
                    need_audio,
                    &part_track,
                    tools,
                    filter_threads,
                    timeout,
                    cancel,
                )
                .await?;

                let mut frame_cursor = 0_u64;
                for (start_cut, run_len) in contiguous_index_runs(primary_cut_indices) {
                    let run_frames: u64 = cut_frames[start_cut..start_cut + run_len].iter().sum();
                    let f0 = frame_cursor;
                    let f1 = frame_cursor + run_frames;
                    frame_cursor = f1;
                    let run_dur = run_frames as f64 / 30.;
                    let name = format!("run-{start_cut}.mov");
                    let mut cmd = tools::ffmpeg_threaded(&tools.ffmpeg, filter_threads);
                    cmd.arg("-i").arg(&part_track);
                    let mut graph = format!(
                        "[0:v:0]trim=start_frame={f0}:end_frame={f1},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration={run_dur:.6},trim=end_frame={run_frames},setpts=PTS-STARTPTS[v]"
                    );
                    if need_audio {
                        graph.push_str(&format!(
                            ";[0:a:0]aresample=44100,aformat=channel_layouts=stereo,atrim=start_sample={}:end_sample={},asetpts=PTS-STARTPTS,apad=whole_dur={run_dur:.6},atrim=end_sample={}[a]",
                            f0 * 1470,
                            f1 * 1470,
                            run_frames * 1470
                        ));
                    }
                    cmd.args(["-filter_complex", &graph, "-map", "[v]", "-r", "30"]);
                    tools::video_encoder_intermediate(&mut cmd);
                    if need_audio {
                        cmd.args([
                            "-map",
                            "[a]",
                            "-c:a",
                            "pcm_s16le",
                            "-ac",
                            "2",
                            "-ar",
                            "44100",
                        ]);
                    }
                    tools::run(
                        cmd.args(["-t", &format!("{run_dur:.6}")])
                            .arg(piece_dir.path().join(&name)),
                        timeout,
                        cancel,
                    )
                    .await?;
                    ordered_pieces.push((start_cut, name, run_dur));
                }
            }
            SplitPart::Banners { .. } => bail!("banners part is invalid for two-panel split"),
        }
    }

    ordered_pieces.sort_by_key(|(start_cut, _, _)| *start_cut);
    let mut list = String::from("ffconcat version 1.0\n");
    for (_, name, dur) in &ordered_pieces {
        list.push_str(&format!("file {name}\nduration {dur:.6}\n"));
    }
    let list_path = piece_dir.path().join("pieces.ffconcat");
    fs::write(&list_path, list)?;
    let mut cmd = tools::ffmpeg(&tools.ffmpeg);
    cmd.args(["-f", "concat", "-i"])
        .arg(list_path)
        .args(["-map", "0:v:0", "-c:v", "copy"]);
    if need_audio {
        cmd.args(["-map", "0:a:0", "-c:a", "aac", "-ac", "2", "-ar", "44100"]);
    }
    tools::run(
        cmd.args(["-t", &format!("{total_dur:.6}")]).arg(out_path),
        timeout,
        cancel,
    )
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn render_three_panel_banner_track(
    runs: &[(PathBuf, u64)],
    w: u32,
    h: u32,
    fit: SplitPanelFit,
    frame: PanelFrame,
    out_path: &Path,
    tools: &ToolPaths,
    filter_threads: Option<u32>,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<()> {
    if runs.is_empty() {
        bail!("empty banner runs");
    }
    let total_frames: u64 = runs.iter().map(|(_, f)| *f).sum();
    if total_frames == 0 {
        bail!("empty banner frame budget");
    }
    let total_dur = total_frames as f64 / 30.;
    let piece_dir = tempfile::tempdir_in(out_path.parent().context("no banner output directory")?)?;
    let mut list = String::from("ffconcat version 1.0\n");
    let mut encoded: HashMap<(PathBuf, u64), String> = HashMap::new();

    for (i, (img_path, frames)) in runs.iter().enumerate() {
        if *frames == 0 {
            continue;
        }
        let dur = *frames as f64 / 30.;
        let key = (img_path.clone(), *frames);
        let name = if let Some(existing) = encoded.get(&key) {
            existing.clone()
        } else {
            let piece_name = format!("banner-{i}.mov");
            let mut cmd = tools::ffmpeg_threaded(&tools.ffmpeg, filter_threads);
            cmd.arg("-i").arg(img_path);
            let mut graph = "[0:v:0]trim=end_frame=1,setpts=PTS-STARTPTS[norm];".to_owned();
            graph.push_str(&framed_panel_filter("[norm]", w, h, fit, frame, "[fit]"));
            graph.push_str(&format!(
                ";[fit]format=yuv420p,loop=loop={}:size=1:start=0,settb=1/30,setpts=N[v]",
                frames - 1
            ));
            cmd.args(["-filter_complex", &graph, "-map", "[v]", "-r", "30"]);
            tools::video_encoder_intermediate(&mut cmd);
            tools::run(
                cmd.args(["-t", &format!("{dur:.6}")])
                    .arg(piece_dir.path().join(&piece_name)),
                timeout,
                cancel,
            )
            .await?;
            encoded.insert(key, piece_name.clone());
            piece_name
        };
        list.push_str(&format!("file {name}\nduration {dur:.6}\n"));
    }

    let list_path = piece_dir.path().join("banners.ffconcat");
    fs::write(&list_path, list)?;
    let mut cmd = tools::ffmpeg(&tools.ffmpeg);
    cmd.args(["-f", "concat", "-i"])
        .arg(list_path)
        .args([
            "-map",
            "0:v:0",
            "-c:v",
            "copy",
            "-t",
            &format!("{total_dur:.6}"),
        ])
        .arg(out_path);
    tools::run(&mut cmd, timeout, cancel).await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn extract_split_cover_frame(
    ffmpeg: &Path,
    primary: (&Path, f64),
    secondary: (&Path, f64, bool),
    bottom: Option<&Path>,
    config: &SplitScreenConfig,
    primary_framing: PrimaryPanelFraming<'_>,
    subtitle_filter: Option<&str>,
    out_path: &Path,
    cancel: &CancellationToken,
) -> Result<()> {
    let layout = split_panel_dims_for(config);
    let mut graph = if bottom.is_some() {
        three_panel_graph_from("[0:v]", config, primary_framing)
    } else {
        let mut g = vec![
            "[0:v:0]setpts=PTS-STARTPTS[pcover]".to_owned(),
            "[1:v:0]setpts=PTS-STARTPTS[scover]".to_owned(),
        ];
        g.extend(primary_framing.graph(
            "[pcover]",
            layout.primary_w,
            layout.primary_h,
            config.primary_fit,
            "[primary]",
        ));
        g.push(fit_panel_filter(
            "[scover]",
            layout.secondary_w,
            layout.secondary_h,
            config.secondary_fit,
            "[secondary]",
        ));
        g.push(stack_panels(layout));
        g
    };
    let mut label = "[stacked]";
    if let Some(filter) = subtitle_filter {
        graph.push(format!("[stacked]{filter}[subtitled]"));
        label = "[subtitled]";
    }
    let mut cmd = tools::ffmpeg(ffmpeg);
    cmd.args(["-ss", &format!("{:.6}", primary.1), "-i"])
        .arg(primary.0);
    if secondary.2 {
        cmd.arg("-i").arg(secondary.0);
    } else {
        cmd.args(["-ss", &format!("{:.6}", secondary.1), "-i"])
            .arg(secondary.0);
    }
    if let Some(path) = bottom {
        cmd.arg("-i").arg(path);
    }
    tools::run(
        cmd.args([
            "-filter_complex",
            &graph.join(";"),
            "-map",
            label,
            "-frames:v",
            "1",
            "-update",
            "1",
        ])
        .arg(out_path),
        Duration::from_secs(30),
        cancel,
    )
    .await?;
    if fs::metadata(out_path)?.len() == 0 {
        bail!("empty split-screen frame");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        models::{FrameRequest, JobData},
        pipeline::PipelineConfig,
    };
    use image::GenericImageView;
    use serde_json::json;

    #[test]
    fn ratios_keep_the_same_seam_when_swapped() {
        for (ratio, top, seam) in [
            (SplitScreenRatio::FiftyFifty, 960, 0.5),
            (SplitScreenRatio::FortySixty, 768, 0.4),
            (SplitScreenRatio::SixtyForty, 1152, 0.6),
        ] {
            for swap in [false, true] {
                let dims = split_panel_dims(ratio, swap);
                assert_eq!((dims.primary_w, dims.secondary_w), (1080, 1080));
                let heights = if swap {
                    (dims.secondary_h, dims.primary_h)
                } else {
                    (dims.primary_h, dims.secondary_h)
                };
                assert_eq!(heights, (top, 1920 - top));
                assert_eq!(dims.primary_on_top, !swap);
                assert_eq!(dims.seam_y_frac, seam);
            }
        }
    }

    #[test]
    fn both_panel_filters_produce_labeled_outputs() {
        assert_eq!(
            fit_panel_filter("[in]", 1080, 960, SplitPanelFit::Cover, "[out]"),
            "[in]scale=1080:960:force_original_aspect_ratio=increase,crop=1080:960,setsar=1[out]"
        );
        let graph = fit_panel_filter("[in]", 1080, 960, SplitPanelFit::ContainBlur, "[out]");
        assert!(graph.contains("[out_bg]scale=270:240:force_original_aspect_ratio=increase,crop=270:240,gblur=sigma=6,scale=1080:960:flags=bilinear[out_blur]"));
        assert!(graph.contains("force_original_aspect_ratio=decrease[out_sharp]"));
        assert!(graph.ends_with("overlay=(W-w)/2:(H-h)/2,setsar=1[out]"));
        for fit in [SplitPanelFit::Cover, SplitPanelFit::ContainBlur] {
            assert_eq!(
                framed_panel_filter(
                    "[in]",
                    1080,
                    480,
                    fit,
                    PanelFrame::new(Some(1.), Some(0.), None),
                    "[out]"
                ),
                fit_panel_filter("[in]", 1080, 480, fit, "[out]")
            );
        }
        let frame = PanelFrame::new(Some(1.5), Some(50.), Some(-100.));
        assert_eq!(
            framed_panel_filter("[in]", 1080, 480, SplitPanelFit::Cover, frame, "[out]"),
            "[in]scale=1620:720:force_original_aspect_ratio=increase,crop=1080:480:(in_w-1080)*0.2500:(in_h-480)*1.0000,setsar=1[out]"
        );
        let graph = framed_panel_filter(
            "[in]",
            1080,
            480,
            SplitPanelFit::ContainBlur,
            frame,
            "[out]",
        );
        assert!(graph.contains("scale=1620:720:force_original_aspect_ratio=decrease[out_sharp]"));
        assert!(graph
            .ends_with("overlay=(W-w)/2+0.2500*abs(W-w):(H-h)/2-0.5000*abs(H-h),setsar=1[out]"));
    }

    #[test]
    fn three_panel_holds_still_panels_and_shades_with_one_frame() {
        let config: SplitScreenConfig = serde_json::from_value(
            json!({"enabled": true, "layout": "three_panel", "topFit": "contain_blur"}),
        )
        .unwrap();
        let graph = three_panel_graph(&config).join(";");
        assert!(!graph.contains("blend="));
        assert!(graph.contains("[1:v]trim=end_frame=1,setpts=PTS-STARTPTS[top_src]"));
        assert!(graph.contains("[2:v]trim=end_frame=1,setpts=PTS-STARTPTS[bottom_src]"));
        assert!(graph.contains(
            "[top_fit]format=yuv420p,loop=loop=-1:size=1:start=0,settb=1/30,setpts=N[top]"
        ));
        assert!(graph.contains("color=black:s=2x960:r=30,trim=end_frame=1,"));
        assert!(graph.contains("[center][shade]overlay=0:0:eof_action=repeat:format=auto[shaded]"));
    }

    #[tokio::test]
    async fn three_panel_banner_zoom_and_pan_move_the_image_in_both_fit_modes() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "unused".into(),
        };
        if std::process::Command::new(&tools.ffmpeg)
            .arg("-version")
            .output()
            .is_err()
        {
            return;
        }
        let cancel = CancellationToken::new();
        tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=white:s=320x180:r=30",
                    "-t",
                    "1",
                    "-c:v",
                    "libx264",
                ])
                .arg(dir.path().join("primary.mp4")),
            Duration::from_secs(60),
            &cancel,
        )
        .await
        .unwrap();
        // Left half red, right half blue.
        let two_tone = |w: u32, h: u32| {
            image::RgbImage::from_fn(w, h, |x, _| {
                image::Rgb(if x < w / 2 { [255, 0, 0] } else { [0, 0, 255] })
            })
        };
        two_tone(200, 100).save(dir.path().join("top.png")).unwrap();
        two_tone(100, 100)
            .save(dir.path().join("bottom.png"))
            .unwrap();
        let pipeline = Pipeline::new(PipelineConfig::new(tools.clone(), dir.path()));
        let render = |name: &str, frames: serde_json::Value| {
            let mut split = json!({
                "enabled": true, "layout": "three_panel", "topFit": "cover", "bottomFit": "contain_blur",
                "clips": [
                    {"id": "panel-top", "kind": "upload", "mediaType": "image", "filePath": "top.png"},
                    {"id": "panel-bottom", "kind": "upload", "mediaType": "image", "filePath": "bottom.png"}
                ]
            });
            split
                .as_object_mut()
                .unwrap()
                .extend(frames.as_object().unwrap().clone());
            serde_json::from_value::<FrameRequest>(json!({
                "primarySource": {"kind": "upload", "filePath": "primary.mp4"},
                "splitScreen": split, "atSec": 0.2, "outPath": format!(".frames/{name}.jpg"),
                "aspectRatio": "9:16", "captions": false
            }))
            .unwrap()
        };
        let red = |p: [u8; 3]| p[0] > 180 && p[2] < 80;
        let blue = |p: [u8; 3]| p[2] > 180 && p[0] < 80;

        // Top: fill, zoom 2. Pan right shows the image's left (red) half at the center.
        // Bottom: fit, 480px square centered; x=400 lands on its red half by default.
        for (name, frames, top_red, bottom_red) in [
            ("frame-default", json!({}), None, true),
            (
                "frame-right",
                json!({"topZoom": 2, "topPanX": 100}),
                Some(true),
                true,
            ),
            (
                "frame-left",
                json!({"topZoom": 2, "topPanX": -100, "bottomPanX": -100}),
                Some(false),
                false,
            ),
        ] {
            let res = pipeline
                .run_frame(&render(name, frames), &cancel)
                .await
                .unwrap();
            let img = image::open(dir.path().join(res.file)).unwrap().to_rgb8();
            let top = img.get_pixel(540, 240).0;
            let bottom = img.get_pixel(400, 1680).0;
            if let Some(expect_red) = top_red {
                assert!(
                    if expect_red { red(top) } else { blue(top) },
                    "{name} top: {top:?}"
                );
            }
            assert!(
                if bottom_red {
                    red(bottom)
                } else {
                    blue(bottom)
                },
                "{name} bottom: {bottom:?}"
            );
        }
    }

    #[test]
    fn selects_generic_media_labels_and_rejects_unsafe_paths() {
        assert!(needs_visual_summary("VID_20260101.mp4"));
        assert!(needs_visual_summary("B-roll 2"));
        assert!(needs_visual_summary("https://example.com/watch?v=20"));
        assert!(needs_visual_summary(""));
        assert!(!needs_visual_summary("Crowd cheers after the goal.mp4"));
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        fs::write(root.path().join("clip.mp4"), b"clip").unwrap();
        assert!(resolve_local_media_path(root.path(), "clip.mp4").is_ok());
        for path in ["../clip.mp4", "..\\clip.mp4", "C:\\clip.mp4", "/clip.mp4"] {
            assert!(resolve_local_media_path(root.path(), path).is_err());
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path(), root.path().join("link.mp4")).unwrap();
            assert!(resolve_local_media_path(root.path(), "link.mp4").is_err());
        }
    }

    #[tokio::test]
    async fn three_panel_frame_and_export_preserve_panels_gradients_and_audio() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "unused".into(),
        };
        if std::process::Command::new(&tools.ffmpeg)
            .arg("-version")
            .output()
            .is_err()
        {
            return;
        }
        let cancel = CancellationToken::new();
        let timeout = Duration::from_secs(60);
        tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=white:s=320x180:r=30",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440",
                    "-t",
                    "1",
                    "-c:v",
                    "libx264",
                    "-c:a",
                    "aac",
                ])
                .arg(dir.path().join("primary.mp4")),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        for (name, color) in [("top.png", [255u8, 0, 0]), ("bottom.png", [0, 0, 255])] {
            image::RgbImage::from_pixel(48, 32, image::Rgb(color))
                .save(dir.path().join(name))
                .unwrap();
        }
        let mut payload = json!({"primarySource":{"kind":"upload","filePath":"primary.mp4"},"splitScreen":{"enabled":true,"layout":"three_panel","clips":[{"id":"a","kind":"upload","mediaType":"image","filePath":"top.png"},{"id":"b","kind":"upload","mediaType":"image","filePath":"bottom.png"}]},"atSec":0.2,"outPath":".frames/three.jpg","aspectRatio":"9:16","captions":false});
        let pipeline = Pipeline::new(PipelineConfig::new(tools.clone(), dir.path()));
        let frame: FrameRequest = serde_json::from_value(payload.clone()).unwrap();
        let frame = dir
            .path()
            .join(pipeline.run_frame(&frame, &cancel).await.unwrap().file);
        payload["jobId"] = json!("three");
        payload["mode"] = json!("manual");
        payload["ranges"] = json!([{"start":0,"end":1}]);
        let result = pipeline
            .run_job(&JobData::from_json(payload).unwrap(), &cancel, |_| {
                std::future::ready(())
            })
            .await
            .unwrap();
        let video = dir.path().join("three").join(&result.clips[0].file);
        let info = tools::probe_media(&tools.ffprobe, &video).await.unwrap();
        assert!(info.has_audio && (info.duration - 1.).abs() < 0.08);
        let sample = dir.path().join("sample.png");
        tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .args(["-ss", "0.5", "-i"])
                .arg(&video)
                .args(["-frames:v", "1"])
                .arg(&sample),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        for file in [&frame, &sample] {
            let img = image::open(file).unwrap();
            assert_eq!(img.dimensions(), (1080, 1920));
            let px = |y| img.get_pixel(540, y).0;
            assert!(px(240)[0] > 200 && px(240)[2] < 40 && px(1680)[2] > 200 && px(1680)[0] < 40);
            assert!(px(960)[0] > 230 && px(482)[0] < px(500)[0] && px(500)[0] < px(520)[0]);
            assert!(px(1437)[0] < px(1420)[0] && px(1420)[0] < px(1400)[0]);
        }
        if let Some(path) = std::env::var_os("THREE_PANEL_TEST_ARTIFACTS") {
            let path = PathBuf::from(path);
            fs::create_dir_all(&path).unwrap();
            fs::copy(frame, path.join("preview.jpg")).unwrap();
            fs::copy(video, path.join("export.mp4")).unwrap();
        }
    }

    #[tokio::test]
    async fn broll_sync_offsets_shift_frames_and_audio() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "unused".into(),
        };
        if [&tools.ffmpeg, &tools.ffprobe].iter().any(|path| {
            !std::process::Command::new(path)
                .arg("-version")
                .output()
                .is_ok_and(|output| output.status.success())
        }) {
            return;
        }
        let cancel = CancellationToken::new();
        let timeout = Duration::from_secs(30);
        let source = dir.path().join("colors.mov");
        tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=red:s=64x64:r=30:d=1",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=lime:s=64x64:r=30:d=1",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=blue:s=64x64:r=30:d=1",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:sample_rate=44100:duration=3",
                    "-filter_complex",
                    "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
                    "-map",
                    "[v]",
                    "-map",
                    "3:a",
                    "-c:v",
                    "libx264",
                    "-c:a",
                    "pcm_s16le",
                ])
                .arg(&source),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        let clips = HashMap::from([(
            "colors".into(),
            PreparedBrollClip {
                id: "colors".into(),
                label: "Colors".into(),
                description: None,
                path: source,
                duration_sec: 3.,
                source_start_sec: 0.,
                fps: 30.,
                is_image: false,
            },
        )]);
        let segments = [SplitScreenSegment {
            at_start: 0.,
            at_end: 3.,
            clip_id: "colors".into(),
            source_start_sec: None,
            source_end_sec: None,
            reason: None,
        }];
        let repeated = [
            SplitScreenSegment {
                at_end: 1.5,
                ..segments[0].clone()
            },
            SplitScreenSegment {
                at_start: 1.5,
                ..segments[0].clone()
            },
        ];
        for (timeline, offset, colors, audible) in [
            (
                &segments[..],
                0.,
                [0, 1, 1, 2, 2],
                [true, true, true, true, true],
            ),
            (
                &segments[..],
                1.,
                [0, 0, 0, 1, 1],
                [false, true, true, true, true],
            ),
            (
                &segments[..],
                -1.,
                [1, 2, 2, 2, 2],
                [true, true, true, false, false],
            ),
            (&segments[..], -300., [2, 2, 2, 2, 2], [false; 5]),
            (&segments[..], 300., [0, 0, 0, 0, 0], [false; 5]),
            (
                &repeated[..],
                0.5,
                [0, 0, 1, 0, 0],
                [false, true, true, true, true],
            ),
            (
                &repeated[..],
                -0.5,
                [0, 0, 0, 1, 1],
                [true, true, true, true, false],
            ),
        ] {
            let out = dir.path().join(format!("offset-{offset}.mp4"));
            render_broll_track(
                timeline,
                &clips,
                64,
                64,
                SplitPanelFit::Cover,
                3.,
                offset,
                false,
                true,
                &out,
                &tools,
                Some(1),
                timeout,
                &cancel,
            )
            .await
            .unwrap();
            let meta = tools::probe_media(&tools.ffprobe, &out).await.unwrap();
            assert!(meta.has_audio && (meta.duration - 3.).abs() < 1. / 30.);
            let pcm = tools::run(
                tools::ffmpeg(&tools.ffmpeg)
                    .arg("-i")
                    .arg(&out)
                    .args(["-map", "0:a", "-ac", "1", "-f", "s16le", "-"]),
                timeout,
                &cancel,
            )
            .await
            .unwrap()
            .stdout;
            assert!(pcm.len().abs_diff(3 * 44100 * 2) < 2048 * 2);
            for (i, time) in ["0.25", "1.25", "1.75", "2.25", "2.75"]
                .into_iter()
                .enumerate()
            {
                let rgb = tools::run(
                    tools::ffmpeg(&tools.ffmpeg)
                        .args(["-ss", time, "-i"])
                        .arg(&out)
                        .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]),
                    timeout,
                    &cancel,
                )
                .await
                .unwrap()
                .stdout;
                let pixel = &rgb[..3];
                assert!(
                    pixel[colors[i]] > 200,
                    "offset {offset} at {time}: {pixel:?}"
                );
                let sample = (time.parse::<f64>().unwrap() * 44100.) as usize * 2;
                let has_tone = pcm[sample..sample + 8820]
                    .chunks_exact(2)
                    .any(|bytes| i16::from_le_bytes([bytes[0], bytes[1]]).unsigned_abs() > 500);
                assert_eq!(has_tone, audible[i], "offset {offset} at {time}");
            }
        }
    }

    #[tokio::test]
    async fn broll_track_mixes_image_and_video_pieces_at_30fps() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "unused".into(),
        };
        if [&tools.ffmpeg, &tools.ffprobe].iter().any(|path| {
            !std::process::Command::new(path)
                .arg("-version")
                .output()
                .is_ok_and(|output| output.status.success())
        }) {
            return;
        }
        let cancel = CancellationToken::new();
        let timeout = Duration::from_secs(30);
        let image = dir.path().join("still.png");
        let video = dir.path().join("video.mov");
        for (args, out) in [
            (
                &["-f", "lavfi", "-i", "color=red:s=64x64", "-frames:v", "1"][..],
                &image,
            ),
            (
                &[
                    "-f",
                    "lavfi",
                    "-i",
                    "color=blue:s=64x64:r=30:d=2",
                    "-c:v",
                    "libx264",
                ][..],
                &video,
            ),
        ] {
            tools::run(
                tools::ffmpeg(&tools.ffmpeg).args(args).arg(out),
                timeout,
                &cancel,
            )
            .await
            .unwrap();
        }
        let clip = |id: &str, path: &Path, is_image| PreparedBrollClip {
            id: id.into(),
            label: id.into(),
            description: None,
            path: path.into(),
            duration_sec: 2.,
            source_start_sec: 0.,
            fps: 30.,
            is_image,
        };
        let clips = HashMap::from([
            ("img".into(), clip("img", &image, true)),
            ("vid".into(), clip("vid", &video, false)),
        ]);
        let segment = |at_start, at_end, id: &str| SplitScreenSegment {
            at_start,
            at_end,
            clip_id: id.into(),
            source_start_sec: None,
            source_end_sec: None,
            reason: None,
        };
        let segments = [segment(0., 2., "img"), segment(2., 4., "vid")];
        let out = dir.path().join("mixed.mp4");
        render_broll_track(
            &segments,
            &clips,
            64,
            64,
            SplitPanelFit::Cover,
            4.,
            0.,
            false,
            true,
            &out,
            &tools,
            Some(1),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        let meta = tools::probe_media(&tools.ffprobe, &out).await.unwrap();
        assert!((meta.duration - 4.).abs() < 1. / 30., "{}", meta.duration);
        assert!((meta.fps - 30.).abs() < 1e-3, "{}", meta.fps);
        // Full decode: exactly 120 frames, no errors.
        let probe = tools::run(
            tokio::process::Command::new(&tools.ffprobe)
                .args(["-v", "error", "-count_frames", "-select_streams", "v:0"])
                .args(["-show_entries", "stream=nb_read_frames", "-of", "csv=p=0"])
                .arg(&out),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        assert_eq!(String::from_utf8_lossy(&probe.stdout).trim(), "120");
        assert!(
            probe.stderr.is_empty(),
            "{}",
            String::from_utf8_lossy(&probe.stderr)
        );
    }

    #[tokio::test]
    async fn synthetic_local_job_and_frame_render_split_screen() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "should-not-be-called".into(),
        };
        if [&tools.ffmpeg, &tools.ffprobe].into_iter().any(|program| {
            !std::process::Command::new(program)
                .arg("-version")
                .output()
                .is_ok_and(|out| out.status.success())
        }) {
            return;
        }
        let cancel = CancellationToken::new();
        let timeout = Duration::from_secs(60);
        for (filename, color, duration, audio) in [
            ("primary.mp4", "red", "3.2", true),
            ("blue.mp4", "blue", "2.0", false),
            ("green.mp4", "lime", "0.4", true),
        ] {
            let mut cmd = tools::ffmpeg(&tools.ffmpeg);
            let first_color_duration = if filename == "blue.mp4" {
                "1.6"
            } else {
                duration
            };
            cmd.args([
                "-f",
                "lavfi",
                "-i",
                &format!("color=c={color}:s=160x90:r=30:d={first_color_duration}"),
            ]);
            if filename == "blue.mp4" {
                cmd.args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=lime:s=160x90:r=30:d=0.4",
                    "-filter_complex",
                    "[0:v][1:v]concat=n=2:v=1:a=0",
                ]);
            }
            if audio {
                cmd.args([
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:sample_rate=44100",
                    "-c:a",
                    "aac",
                ]);
            }
            tools::video_encoder(&mut cmd, "libx264", "23");
            tools::run(
                cmd.args(["-t", duration]).arg(dir.path().join(filename)),
                timeout,
                &cancel,
            )
            .await
            .unwrap();
        }
        let mut payload = json!({"primarySource":{"kind":"upload","filePath":"primary.mp4"},"splitScreen":{"enabled":true,"ratio":"40:60","swap":true,"primaryFit":"contain_blur","secondaryVolume":0.5,"syncOffsetSec":0,"matchMode":"sequential","clips":[{"id":"b","kind":"upload","filePath":"blue.mp4"},{"id":"g","kind":"clip","filePath":"green.mp4"}]},"atSec":2.75,"outPath":".frames/split.jpg","aspectRatio":"9:16","captions":false});
        let pipeline = Pipeline::new(PipelineConfig::new(tools.clone(), dir.path()));
        let frame: FrameRequest = serde_json::from_value(payload.clone()).unwrap();
        let result = pipeline.run_frame(&frame, &cancel).await.unwrap();
        let assert_colors = |image: &image::DynamicImage, green: bool| {
            assert_eq!(image.dimensions(), (1080, 1920));
            let top = image.get_pixel(540, 740).0;
            let bottom = image.get_pixel(540, 794).0;
            assert!(
                if green {
                    top[1] > 145 && top[0] < 50 && top[2] < 50
                } else {
                    top[2] > 145 && top[0] < 50 && top[1] < 50
                },
                "top={top:?}"
            );
            assert!(
                bottom[0] > 145 && bottom[1] < 50 && bottom[2] < 50,
                "bottom={bottom:?}"
            );
        };
        assert_colors(&image::open(dir.path().join(result.file)).unwrap(), false);

        payload["jobId"] = json!("split-test");
        payload["mode"] = json!("manual");
        payload["ranges"] = json!([{"start":0.,"end":3.2,"splitTimeline":[{"atStart":0.,"atEnd":1.6,"clipId":"b"},{"atStart":1.6,"atEnd":3.2,"clipId":"g"}]}]);
        payload["normalizeAudio"] = json!(true);
        payload["hookBanner"] = json!(true);
        payload["outro"] = json!({"filePath":"green.mp4"});
        let job = JobData::from_json(payload).unwrap();
        let result = pipeline
            .run_job(&job, &cancel, |_| std::future::ready(()))
            .await
            .unwrap();
        let path = dir.path().join("split-test").join(&result.clips[0].file);
        let info = tools::probe_media(&tools.ffprobe, &path).await.unwrap();
        assert_eq!((info.width, info.height, info.fps), (1080, 1920, 30.));
        assert!(
            (info.duration - (3.2 + 0.4 + crate::hook_thumbnail::HOOK_INTRO_DURATION_SEC)).abs()
                < 0.07
        );
        assert!(info.has_audio);
        for (seek, green) in [("0.2", false), ("1.4", false), ("3.4", true)] {
            let screenshot = dir.path().join("sample.png");
            tools::run(
                tools::ffmpeg(&tools.ffmpeg)
                    .args(["-ss", seek, "-i"])
                    .arg(&path)
                    .args(["-frames:v", "1", "-update", "1"])
                    .arg(&screenshot),
                timeout,
                &cancel,
            )
            .await
            .unwrap();
            assert_colors(&image::open(&screenshot).unwrap(), green);
        }
    }

    #[tokio::test]
    async fn synthetic_mixed_image_and_video_split_screen_renders() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "should-not-be-called".into(),
        };
        if [&tools.ffmpeg, &tools.ffprobe].into_iter().any(|program| {
            !std::process::Command::new(program)
                .arg("-version")
                .output()
                .is_ok_and(|out| out.status.success())
        }) {
            return;
        }
        let cancel = CancellationToken::new();
        let timeout = Duration::from_secs(60);
        let mut cmd = tools::ffmpeg(&tools.ffmpeg);
        cmd.args([
            "-f",
            "lavfi",
            "-i",
            "color=c=red:s=160x90:r=30",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=44100",
            "-c:a",
            "aac",
        ]);
        tools::video_encoder(&mut cmd, "libx264", "23");
        tools::run(
            cmd.args(["-t", "3.0"]).arg(dir.path().join("primary.mp4")),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        // Create a solid blue PNG image as secondary split-screen asset.
        let blue_img = image::RgbImage::from_pixel(320, 180, image::Rgb([10, 40, 230]));
        blue_img.save(dir.path().join("photo.png")).unwrap();

        let payload = json!({
            "jobId": "split-img-test",
            "primarySource": {"kind": "upload", "filePath": "primary.mp4"},
            "splitScreen": {
                "enabled": true,
                "ratio": "50:50",
                "swap": false,
                "primaryFit": "cover",
                "secondaryFit": "cover",
                "secondaryVolume": 0.5,
                "matchMode": "sequential",
                "clips": [
                    {"id": "img1", "kind": "upload", "mediaType": "image", "filePath": "photo.png", "label": "Blue photo"}
                ]
            },
            "mode": "manual",
            "aspectRatio": "9:16",
            "captions": false,
            "ranges": [{"start": 0., "end": 3.0}],
            "atSec": 0.5,
            "outPath": ".frames/split-img.jpg"
        });
        let pipeline = Pipeline::new(PipelineConfig::new(tools.clone(), dir.path()));
        let frame: FrameRequest = serde_json::from_value(payload.clone()).unwrap();
        let f_res = pipeline.run_frame(&frame, &cancel).await.unwrap();
        let f_img = image::open(dir.path().join(f_res.file)).unwrap();
        assert_eq!(f_img.dimensions(), (1080, 1920));
        let top = f_img.get_pixel(540, 400).0;
        let bot = f_img.get_pixel(540, 1400).0;
        assert!(top[0] > 145 && top[2] < 50, "top={top:?}");
        assert!(bot[2] > 145 && bot[0] < 50, "bot={bot:?}");

        let job = JobData::from_json(payload).unwrap();
        let result = pipeline
            .run_job(&job, &cancel, |_| std::future::ready(()))
            .await
            .unwrap();
        let clip_path = dir
            .path()
            .join("split-img-test")
            .join(&result.clips[0].file);
        let info = tools::probe_media(&tools.ffprobe, &clip_path)
            .await
            .unwrap();
        assert_eq!((info.width, info.height), (1080, 1920));
        assert!((info.duration - 3.0).abs() < 0.1);
        assert!(info.has_audio);
    }

    #[test]
    fn custom_two_and_three_panel_dims_stay_even_and_clamped() {
        for pct in 20..=80 {
            let dims = split_panel_dims_with_pct(SplitScreenRatio::FiftyFifty, Some(pct), false);
            assert_eq!(dims.primary_h % 2, 0);
            assert_eq!(dims.secondary_h % 2, 0);
            assert_eq!(dims.primary_h + dims.secondary_h, 1920);
        }
        let d35 = split_panel_dims_with_pct(SplitScreenRatio::FiftyFifty, Some(35), false);
        assert_eq!((d35.primary_h, d35.secondary_h), (672, 1248));
        assert!((d35.seam_y_frac - 0.35).abs() < 1e-6);

        let clamped_low = split_panel_dims_with_pct(SplitScreenRatio::FiftyFifty, Some(5), false);
        assert_eq!(
            (clamped_low.primary_h, clamped_low.secondary_h),
            (384, 1536)
        );

        assert_eq!(three_panel_dims(None, None), (480, 960, 480));
        assert_eq!(three_panel_dims(Some(15), Some(35)), (288, 960, 672));
        assert_eq!(three_panel_dims(Some(20), Some(20)), (384, 1152, 384));

        // Clamps when top + bottom would leave < 20% center
        let (t, c, b) = three_panel_dims(Some(50), Some(50));
        assert_eq!(t % 2, 0);
        assert_eq!(c % 2, 0);
        assert_eq!(b % 2, 0);
        assert_eq!(t + c + b, 1920);
        assert!(c >= 384);
    }

    #[tokio::test]
    async fn custom_three_panel_and_two_panel_proportions_render_exact_regions() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "unused".into(),
        };
        if std::process::Command::new(&tools.ffmpeg)
            .arg("-version")
            .output()
            .is_err()
        {
            return;
        }
        let cancel = CancellationToken::new();
        let timeout = Duration::from_secs(60);
        tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=white:s=320x180:r=30",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440",
                    "-t",
                    "1",
                    "-c:v",
                    "libx264",
                    "-c:a",
                    "aac",
                ])
                .arg(dir.path().join("primary.mp4")),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        for (name, color) in [("top.png", [255u8, 0, 0]), ("bottom.png", [0, 0, 255])] {
            image::RgbImage::from_pixel(48, 32, image::Rgb(color))
                .save(dir.path().join(name))
                .unwrap();
        }
        let pipeline = Pipeline::new(PipelineConfig::new(tools.clone(), dir.path()));

        // Three-panel 15 / 50 / 35 => top: 0..288 (red), center: 288..1248 (white), bottom: 1248..1920 (blue)
        let three_payload = json!({
            "primarySource": {"kind": "upload", "filePath": "primary.mp4"},
            "splitScreen": {
                "enabled": true,
                "layout": "three_panel",
                "topPct": 15,
                "bottomPct": 35,
                "clips": [
                    {"id": "a", "kind": "upload", "mediaType": "image", "filePath": "top.png"},
                    {"id": "b", "kind": "upload", "mediaType": "image", "filePath": "bottom.png"}
                ]
            },
            "atSec": 0.2,
            "outPath": ".frames/three-custom.jpg",
            "aspectRatio": "9:16",
            "captions": false
        });
        let frame: FrameRequest = serde_json::from_value(three_payload).unwrap();
        let res = pipeline.run_frame(&frame, &cancel).await.unwrap();
        let img = image::open(dir.path().join(res.file)).unwrap();
        assert_eq!(img.dimensions(), (1080, 1920));
        let px = |y| img.get_pixel(540, y).0;
        assert!(
            px(140)[0] > 200 && px(140)[2] < 40,
            "top red: {:?}",
            px(140)
        );
        // y=400 would have been red under old fixed 25% (480px); now it must be center white!
        assert!(
            px(400)[0] > 200 && px(400)[1] > 200 && px(400)[2] > 200,
            "center white at y=400: {:?}",
            px(400)
        );
        // y=1350 would have been center white under old fixed 25% (1440px); now it must be bottom blue!
        assert!(
            px(1350)[2] > 200 && px(1350)[0] < 40,
            "bottom blue at y=1350: {:?}",
            px(1350)
        );

        // Two-panel 30:70 => top: 0..576 (white primary), bottom: 576..1920 (blue image)
        let two_payload = json!({
            "primarySource": {"kind": "upload", "filePath": "primary.mp4"},
            "splitScreen": {
                "enabled": true,
                "ratio": "50:50",
                "topPct": 30,
                "swap": false,
                "primaryFit": "cover",
                "secondaryFit": "cover",
                "secondaryVolume": 0.0,
                "matchMode": "sequential",
                "clips": [
                    {"id": "b1", "kind": "upload", "mediaType": "image", "filePath": "bottom.png"}
                ]
            },
            "atSec": 0.2,
            "outPath": ".frames/two-custom.jpg",
            "aspectRatio": "9:16",
            "captions": false
        });
        let frame2: FrameRequest = serde_json::from_value(two_payload).unwrap();
        let res2 = pipeline.run_frame(&frame2, &cancel).await.unwrap();
        let img2 = image::open(dir.path().join(res2.file)).unwrap();
        let px2 = |y| img2.get_pixel(540, y).0;
        assert!(
            px2(300)[0] > 200 && px2(300)[1] > 200 && px2(300)[2] > 200,
            "top white: {:?}",
            px2(300)
        );
        // y=700 would be top under 50:50; now under 30:70 (seam=576) it must be bottom blue!
        assert!(
            px2(700)[2] > 200 && px2(700)[0] < 40,
            "bottom blue at y=700: {:?}",
            px2(700)
        );
    }

    #[tokio::test]
    async fn three_panel_supports_independent_fit_modes_for_all_three_panels() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "unused".into(),
        };
        if std::process::Command::new(&tools.ffmpeg)
            .arg("-version")
            .output()
            .is_err()
        {
            return;
        }
        let cancel = CancellationToken::new();
        let timeout = Duration::from_secs(60);

        // Wide primary video (320x100): red center band (h=40) with blue top/bottom bars (30px each)
        // Actually simpler: solid green 320x100 video surrounded by black in contain_blur? No, contain_blur blurs the video itself!
        // Use a 2-color horizontal split: top/bottom edges blue, center bright red — OR portrait 100x320 image with left/right red and center green:
        // For top & bottom (panel is 1080x480 = wide 2.25:1):
        // Create a tall portrait image (100x200) whose left/right halves are pure red & center is pure green? No, portrait image placed in wide panel:
        // - under Cover (fill/crop): top/bottom of image are cropped off; full 1080 width is filled by the image's middle rows!
        //   So if top/bottom 40px of the portrait image are bright red and the middle 120px are pure green:
        //   - Cover: the entire 1080x480 panel is pure green (red cropped away).
        //   - ContainBlur: the entire 100x200 image is shrunk to 240x480 in the center (x=420..660), so top/bottom of the center column (x=540, y near top edge of panel) shows the red strips!
        // For center video (panel is 1080x960 = 1.125:1):
        // Create a very wide video (320x80 = 4:1) whose left & right 80px are pure red and middle 160px are pure green:
        // - Cover: cropped horizontally to ~90x80 (middle only) => pure green everywhere.
        // - ContainBlur: shrunk to 1080x270 centered vertically (y=480+345..480+615), so x=50 at y=960 (mid-center) shows pure red!
        let mut portrait = image::RgbImage::from_pixel(100, 200, image::Rgb([0, 255, 0]));
        for y in 0..45 {
            for x in 0..100 {
                portrait.put_pixel(x, y, image::Rgb([255, 0, 0]));
                portrait.put_pixel(x, 199 - y, image::Rgb([255, 0, 0]));
            }
        }
        portrait.save(dir.path().join("top.png")).unwrap();
        portrait.save(dir.path().join("bottom.png")).unwrap();

        let mut wide = image::RgbImage::from_pixel(320, 80, image::Rgb([0, 255, 0]));
        for y in 0..80 {
            for x in 0..80 {
                wide.put_pixel(x, y, image::Rgb([255, 0, 0]));
                wide.put_pixel(319 - x, y, image::Rgb([255, 0, 0]));
            }
        }
        wide.save(dir.path().join("wide.png")).unwrap();
        tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .args(["-loop", "1", "-framerate", "30", "-i"])
                .arg(dir.path().join("wide.png"))
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440",
                    "-t",
                    "1",
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:a",
                    "aac",
                ])
                .arg(dir.path().join("primary.mp4")),
            timeout,
            &cancel,
        )
        .await
        .unwrap();

        let pipeline = Pipeline::new(PipelineConfig::new(tools.clone(), dir.path()));
        let make_frame = |name: &str, top_fit: &str, primary_fit: &str, bottom_fit: &str| {
            serde_json::from_value::<FrameRequest>(json!({
                "primarySource": {"kind": "upload", "filePath": "primary.mp4"},
                "splitScreen": {
                    "enabled": true,
                    "layout": "three_panel",
                    "primaryFit": primary_fit,
                    "topFit": top_fit,
                    "bottomFit": bottom_fit,
                    "clips": [
                        {"id": "panel-top", "kind": "upload", "mediaType": "image", "filePath": "top.png"},
                        {"id": "panel-bottom", "kind": "upload", "mediaType": "image", "filePath": "bottom.png"}
                    ]
                },
                "atSec": 0.2,
                "outPath": format!(".frames/{name}.jpg"),
                "aspectRatio": "9:16",
                "captions": false
            }))
            .unwrap()
        };

        // Case 1: top=contain_blur, center=cover, bottom=cover
        let res1 = pipeline
            .run_frame(
                &make_frame("fit-top-only", "contain_blur", "cover", "cover"),
                &cancel,
            )
            .await
            .unwrap();
        let img1 = image::open(dir.path().join(res1.file)).unwrap();
        // Top panel (0..480) in contain_blur keeps top red strip at x=540, y=30
        let top_px1 = img1.get_pixel(540, 30).0;
        assert!(
            top_px1[0] > 180 && top_px1[1] < 80,
            "top contain_blur should keep red edge: {:?}",
            top_px1
        );
        // Center panel (480..1440) in cover crops wide red sides away => x=50, y=960 is green
        let center_px1 = img1.get_pixel(50, 960).0;
        assert!(
            center_px1[1] > 180 && center_px1[0] < 80,
            "center cover should crop red sides: {:?}",
            center_px1
        );
        // Bottom panel (1440..1920) in cover crops portrait red top/bottom away => x=540, y=1470 is green
        let bottom_px1 = img1.get_pixel(540, 1470).0;
        assert!(
            bottom_px1[1] > 180 && bottom_px1[0] < 80,
            "bottom cover should crop red edge: {:?}",
            bottom_px1
        );

        // Case 2: top=cover, center=contain_blur, bottom=contain_blur
        let res2 = pipeline
            .run_frame(
                &make_frame("fit-center-bottom", "cover", "contain_blur", "contain_blur"),
                &cancel,
            )
            .await
            .unwrap();
        let img2 = image::open(dir.path().join(res2.file)).unwrap();
        // Top panel in cover crops red edge away => green
        let top_px2 = img2.get_pixel(540, 30).0;
        assert!(
            top_px2[1] > 180 && top_px2[0] < 80,
            "top cover should crop red edge: {:?}",
            top_px2
        );
        // Center panel in contain_blur preserves wide red left side => x=50, y=960 is red
        let center_px2 = img2.get_pixel(50, 960).0;
        assert!(
            center_px2[0] > 180 && center_px2[1] < 80,
            "center contain_blur should keep red side: {:?}",
            center_px2
        );
        // Bottom panel in contain_blur keeps portrait red top strip => x=540, y=1470 is red
        let bottom_px2 = img2.get_pixel(540, 1470).0;
        assert!(
            bottom_px2[0] > 180 && bottom_px2[1] < 80,
            "bottom contain_blur should keep red edge: {:?}",
            bottom_px2
        );
    }

    #[tokio::test]
    async fn three_panel_per_moment_overrides_and_partial_globals_render_distinct_panels() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "unused".into(),
        };
        if std::process::Command::new(&tools.ffmpeg)
            .arg("-version")
            .output()
            .is_err()
        {
            return;
        }
        let cancel = CancellationToken::new();
        let timeout = Duration::from_secs(60);
        tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=white:s=320x180:r=30",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440",
                    "-t",
                    "2.4",
                    "-c:v",
                    "libx264",
                    "-c:a",
                    "aac",
                ])
                .arg(dir.path().join("primary.mp4")),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        for (name, color) in [
            ("red.png", [255u8, 0, 0]),
            ("green.png", [0, 255, 0]),
            ("blue.png", [0, 0, 255]),
            ("yellow.png", [255, 255, 0]),
        ] {
            image::RgbImage::from_pixel(48, 32, image::Rgb(color))
                .save(dir.path().join(name))
                .unwrap();
        }
        let pipeline = Pipeline::new(PipelineConfig::new(tools.clone(), dir.path()));

        // Partial global (only panel-bottom = blue) + 2 ranges:
        // Range 1 overrides top=red & bottom=green. Range 2 overrides top=yellow & falls back to bottom=blue.
        let payload = json!({
            "jobId": "three-per-moment",
            "mode": "manual",
            "aspectRatio": "9:16",
            "captions": false,
            "primarySource": {"kind": "upload", "filePath": "primary.mp4"},
            "splitScreen": {
                "enabled": true,
                "layout": "three_panel",
                "clips": [
                    {"id": "panel-bottom", "kind": "upload", "mediaType": "image", "filePath": "blue.png", "label": "Blue"}
                ]
            },
            "ranges": [
                {
                    "start": 0.0,
                    "end": 1.0,
                    "panelImages": {
                        "top": {"kind": "upload", "mediaType": "image", "filePath": "red.png"},
                        "bottom": {"kind": "upload", "mediaType": "image", "filePath": "green.png"}
                    }
                },
                {
                    "start": 1.1,
                    "end": 2.1,
                    "panelImages": {
                        "top": {"kind": "upload", "mediaType": "image", "filePath": "yellow.png"}
                    }
                }
            ]
        });
        let job = JobData::from_json(payload).unwrap();
        let result = pipeline
            .run_job(&job, &cancel, |_| std::future::ready(()))
            .await
            .unwrap();
        assert_eq!(result.clips.len(), 2);

        let sample_px = |clip_file: &str, sample_name: &str| {
            let tools = tools.clone();
            let dir_path = dir.path().to_path_buf();
            let clip_file = clip_file.to_owned();
            let sample_name = sample_name.to_owned();
            let cancel = cancel.clone();
            async move {
                let video = dir_path.join("three-per-moment").join(&clip_file);
                let sample = dir_path.join(sample_name);
                tools::run(
                    tools::ffmpeg(&tools.ffmpeg)
                        .args(["-ss", "0.4", "-i"])
                        .arg(&video)
                        .args(["-frames:v", "1", "-update", "1"])
                        .arg(&sample),
                    timeout,
                    &cancel,
                )
                .await
                .unwrap();
                let img = image::open(sample).unwrap();
                (img.get_pixel(540, 240).0, img.get_pixel(540, 1680).0)
            }
        };

        let (c1_top, c1_bot) = sample_px(&result.clips[0].file, "s1.png").await;
        assert!(
            c1_top[0] > 200 && c1_top[1] < 40 && c1_top[2] < 40,
            "clip1 top red: {c1_top:?}"
        );
        assert!(
            c1_bot[1] > 200 && c1_bot[0] < 40 && c1_bot[2] < 40,
            "clip1 bot green: {c1_bot:?}"
        );

        let (c2_top, c2_bot) = sample_px(&result.clips[1].file, "s2.png").await;
        assert!(
            c2_top[0] > 200 && c2_top[1] > 200 && c2_top[2] < 40,
            "clip2 top yellow: {c2_top:?}"
        );
        assert!(
            c2_bot[2] > 200 && c2_bot[0] < 40 && c2_bot[1] < 40,
            "clip2 bot blue: {c2_bot:?}"
        );

        // Zero global clips + missing bottom on range must fail fast
        let missing = JobData::from_json(json!({
            "jobId": "three-missing",
            "mode": "manual",
            "aspectRatio": "9:16",
            "captions": false,
            "primarySource": {"kind": "upload", "filePath": "primary.mp4"},
            "splitScreen": {"enabled": true, "layout": "three_panel", "clips": []},
            "ranges": [{
                "start": 0.0,
                "end": 1.0,
                "panelImages": {
                    "top": {"kind": "upload", "mediaType": "image", "filePath": "red.png"}
                }
            }]
        }))
        .unwrap();
        assert!(pipeline
            .run_job(&missing, &cancel, |_| std::future::ready(()))
            .await
            .is_err());
    }

    fn prepared(id: &str, duration_sec: f64) -> PreparedBrollClip {
        PreparedBrollClip {
            id: id.into(),
            label: id.into(),
            description: None,
            path: format!("{id}.mp4").into(),
            duration_sec,
            source_start_sec: 0.,
            fps: 30.,
            is_image: false,
        }
    }

    fn seg(
        id: &str,
        at_start: f64,
        at_end: f64,
        source_start: f64,
        source_end: Option<f64>,
    ) -> SplitScreenSegment {
        SplitScreenSegment {
            at_start,
            at_end,
            clip_id: id.into(),
            source_start_sec: Some(source_start),
            source_end_sec: source_end,
            reason: None,
        }
    }

    #[test]
    fn loop_cycle_quantizes_offsets_and_expands_mid_cycle_fragments() {
        assert_eq!(quantize_offset_frames(0.5), 15);
        assert_eq!(quantize_offset_frames(-0.5), -15);
        assert_eq!(quantize_offset_frames(1. / 60.), 1);
        assert_eq!(30 * 1470, 44_100);

        let mut prepared_map = HashMap::new();
        prepared_map.insert("a".into(), prepared("a", 4.));
        prepared_map.insert("b".into(), prepared("b", 3.));
        let segments = vec![seg("a", 0., 2., 0., Some(1.)), seg("b", 2., 2.5, 0.5, None)];
        let slices = build_loop_base_cycle(&segments, &prepared_map).unwrap();
        assert_eq!(slices[0].frames, 30);
        assert_eq!(slices[1].frames, 15);
        assert_eq!(slices[1].prefix_end, 45);

        let lead = expand_loop_cycle_plan(&slices, 60, 15);
        assert_eq!(lead[0].key, LoopFragmentKey::LeadHold);
        assert!(lead[0].hold);
        assert_eq!(lead[0].frames, 15);
        assert_eq!(lead.iter().map(|f| f.frames).sum::<u64>(), 60);

        let negative = expand_loop_cycle_plan(&slices, 20, -15);
        assert!(!negative[0].hold);
        assert_eq!(negative[0].key, LoopFragmentKey::PartialHead);
        assert_eq!(negative[0].frames, 15);
        assert!((negative[0].source_start - 0.5).abs() < 1e-9);
        assert_eq!(negative[1].key, LoopFragmentKey::PartialTail);
        assert_eq!(negative[1].frames, 5);
        assert_eq!(negative.iter().map(|f| f.frames).sum::<u64>(), 20);

        let short = expand_loop_cycle_plan(&slices, 50, 0);
        assert_eq!(short.iter().map(|f| f.frames).sum::<u64>(), 50);
        assert_eq!(short.last().unwrap().key, LoopFragmentKey::PartialTail);
        assert_eq!(short.last().unwrap().frames, 5);
    }

    #[test]
    fn loop_secondary_defaults_off_and_stays_off_for_three_panel() {
        let off: crate::models::SplitScreenConfig =
            serde_json::from_value(json!({"enabled": true})).unwrap();
        assert!(!off.loop_secondary_active());
        let on: crate::models::SplitScreenConfig =
            serde_json::from_value(json!({"enabled": true, "loopSecondary": true})).unwrap();
        assert!(on.loop_secondary_active());
        let three: crate::models::SplitScreenConfig = serde_json::from_value(
            json!({"enabled": true, "layout": "three_panel", "loopSecondary": true}),
        )
        .unwrap();
        assert!(three.loop_secondary);
        assert!(!three.loop_secondary_active());
    }

    #[test]
    fn split_parts_validation_enforces_invariants() {
        use crate::models::{
            MediaCutSegment, SplitPart, SplitScreenConfig, ThreePanelImageSource, ThreePanelImages,
        };

        let cuts = vec![
            MediaCutSegment {
                start_sec: 10.,
                end_sec: 12.,
            },
            MediaCutSegment {
                start_sec: 30.,
                end_sec: 33.,
            },
            MediaCutSegment {
                start_sec: 50.,
                end_sec: 52.,
            },
        ];
        let two_panel: SplitScreenConfig = serde_json::from_value(json!({
            "enabled": true,
            "clips": [
                {"id": "b1", "kind": "url", "url": "https://example.com/1.mp4", "label": "B1"},
                {"id": "b2", "kind": "upload", "mediaType": "image", "mediaId": "m2", "label": "Img"}
            ]
        }))
        .unwrap();
        let three_panel: SplitScreenConfig = serde_json::from_value(json!({
            "enabled": true,
            "layout": "three_panel",
            "clips": [
                {"id": "panel-top", "kind": "upload", "mediaType": "image", "mediaId": "t1", "label": "Top"},
                {"id": "panel-bottom", "kind": "upload", "mediaType": "image", "mediaId": "b1", "label": "Bottom"}
            ]
        }))
        .unwrap();

        // Valid interleaved broll + empty
        let valid = vec![
            SplitPart::Broll {
                primary_cut_indices: vec![0, 2],
                split_timeline: vec![seg("b1", 0., 4., 0., None)],
                sync_offset_sec: Some(0.5),
                loop_secondary: Some(true),
            },
            SplitPart::Empty {
                primary_cut_indices: vec![1],
            },
        ];
        let norm =
            SplitPart::validate_and_normalize(&valid, &cuts, Some(&two_panel), true).unwrap();
        assert_eq!(norm.len(), 2);

        // 31 parts rejected
        let too_many: Vec<SplitPart> = (0..31)
            .map(|i| SplitPart::Empty {
                primary_cut_indices: vec![i],
            })
            .collect();
        assert!(
            SplitPart::validate_and_normalize(&too_many, &cuts, Some(&two_panel), true).is_err()
        );

        // Duplicate / missing index rejected
        let dup = vec![
            SplitPart::Empty {
                primary_cut_indices: vec![0, 1],
            },
            SplitPart::Empty {
                primary_cut_indices: vec![1, 2],
            },
        ];
        assert!(SplitPart::validate_and_normalize(&dup, &cuts, Some(&two_panel), true).is_err());
        let missing = vec![SplitPart::Empty {
            primary_cut_indices: vec![0, 2],
        }];
        assert!(
            SplitPart::validate_and_normalize(&missing, &cuts, Some(&two_panel), true).is_err()
        );

        // Layout mismatch rejected
        let bad_banners = vec![SplitPart::Banners {
            primary_cut_indices: vec![0, 1, 2],
            panel_images: None,
        }];
        assert!(
            SplitPart::validate_and_normalize(&bad_banners, &cuts, Some(&two_panel), true).is_err()
        );
        let bad_empty = vec![SplitPart::Empty {
            primary_cut_indices: vec![0, 1, 2],
        }];
        assert!(
            SplitPart::validate_and_normalize(&bad_empty, &cuts, Some(&three_panel), true).is_err()
        );

        // Client filePath rejected when reject_client_file_paths=true
        let with_fp = vec![SplitPart::Banners {
            primary_cut_indices: vec![0, 1, 2],
            panel_images: Some(ThreePanelImages {
                top: Some(ThreePanelImageSource {
                    kind: MediaSourceKind::Upload,
                    media_type: crate::models::MediaType::Image,
                    media_id: Some("t1".into()),
                    file_path: Some("/etc/passwd".into()),
                    label: None,
                }),
                bottom: None,
            }),
        }];
        assert!(
            SplitPart::validate_and_normalize(&with_fp, &cuts, Some(&three_panel), true).is_err()
        );
        assert!(
            SplitPart::validate_and_normalize(&with_fp, &cuts, Some(&three_panel), false).is_ok()
        );
    }

    #[tokio::test]
    async fn render_broll_parts_track_handles_preserve_interleaved_shared_and_three_panel_banners()
    {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "unused".into(),
        };
        if [&tools.ffmpeg, &tools.ffprobe].iter().any(|path| {
            !std::process::Command::new(path)
                .arg("-version")
                .output()
                .is_ok_and(|output| output.status.success())
        }) {
            return;
        }
        let cancel = CancellationToken::new();
        let timeout = Duration::from_secs(30);

        // Synthetic video A: 1s red + 1s lime with 440Hz sine audio (2s total)
        let vid_a = dir.path().join("a.mov");
        tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=red:s=64x64:r=30:d=1",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=lime:s=64x64:r=30:d=1",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:sample_rate=44100:duration=2",
                    "-filter_complex",
                    "[0:v][1:v]concat=n=2:v=1:a=0[v]",
                    "-map",
                    "[v]",
                    "-map",
                    "2:a",
                    "-c:v",
                    "libx264",
                    "-c:a",
                    "pcm_s16le",
                ])
                .arg(&vid_a),
            timeout,
            &cancel,
        )
        .await
        .unwrap();

        // Synthetic still image B: solid blue PNG
        let img_b = dir.path().join("b.png");
        image::RgbImage::from_pixel(64, 64, image::Rgb([0, 0, 255]))
            .save(&img_b)
            .unwrap();
        // Synthetic still image C: solid yellow PNG (for 3-panel changing banners)
        let img_c = dir.path().join("c.png");
        image::RgbImage::from_pixel(64, 64, image::Rgb([255, 255, 0]))
            .save(&img_c)
            .unwrap();

        let prepared_map = HashMap::from([
            (
                "vidA".into(),
                PreparedBrollClip {
                    id: "vidA".into(),
                    label: "Vid A".into(),
                    description: None,
                    path: vid_a,
                    duration_sec: 2.,
                    source_start_sec: 0.,
                    fps: 30.,
                    is_image: false,
                },
            ),
            (
                "imgB".into(),
                PreparedBrollClip {
                    id: "imgB".into(),
                    label: "Img B".into(),
                    description: None,
                    path: img_b.clone(),
                    duration_sec: 0.,
                    source_start_sec: 0.,
                    fps: 30.,
                    is_image: true,
                },
            ),
        ]);
        let catalog: Vec<BrollCatalogItem> =
            prepared_map.values().map(BrollCatalogItem::from).collect();

        let probe_frames = |path: PathBuf| {
            let ffprobe = tools.ffprobe.clone();
            let cancel = cancel.clone();
            async move {
                let out = tools::run(
                    tokio::process::Command::new(&ffprobe)
                        .args([
                            "-v",
                            "error",
                            "-count_frames",
                            "-select_streams",
                            "v:0",
                            "-show_entries",
                            "stream=nb_read_frames",
                            "-of",
                            "csv=p=0",
                        ])
                        .arg(&path),
                    Duration::from_secs(20),
                    &cancel,
                )
                .await
                .unwrap();
                String::from_utf8_lossy(&out.stdout)
                    .trim()
                    .parse::<u64>()
                    .unwrap()
            }
        };
        let sample_rgb = |path: PathBuf, sec: &str| {
            let ffmpeg = tools.ffmpeg.clone();
            let sec = sec.to_owned();
            let cancel = cancel.clone();
            async move {
                let rgb = tools::run(
                    tools::ffmpeg(&ffmpeg)
                        .args(["-ss", &sec, "-i"])
                        .arg(&path)
                        .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]),
                    Duration::from_secs(20),
                    &cancel,
                )
                .await
                .unwrap()
                .stdout;
                [rgb[0], rgb[1], rgb[2]]
            }
        };

        // 1. Preserve-mode: cut 0 (2s, vidA loop+offset 0.5s), cut 1 (1s, empty black+silence), cut 2 (1s, imgB still)
        let preserve_out = dir.path().join("preserve.mp4");
        let preserve_parts = vec![
            SplitPart::Broll {
                primary_cut_indices: vec![0],
                split_timeline: vec![seg("vidA", 0., 2., 0., None)],
                sync_offset_sec: Some(0.5),
                loop_secondary: Some(true),
            },
            SplitPart::Empty {
                primary_cut_indices: vec![1],
            },
            SplitPart::Broll {
                primary_cut_indices: vec![2],
                split_timeline: vec![seg("imgB", 0., 1., 0., None)],
                sync_offset_sec: None,
                loop_secondary: None,
            },
        ];
        render_broll_parts_track(
            &preserve_parts,
            &[60, 30, 30],
            &catalog,
            &prepared_map,
            64,
            64,
            SplitPanelFit::Cover,
            true,
            &preserve_out,
            &tools,
            Some(1),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        assert_eq!(probe_frames(preserve_out.clone()).await, 120);
        // At 0.25s (hold red due to +0.5s offset), 1.75s (lime), 2.5s (black empty), 3.5s (blue still)
        let p0 = sample_rgb(preserve_out.clone(), "0.25").await;
        assert!(p0[0] > 200 && p0[1] < 40, "expected red at 0.25s: {p0:?}");
        let p1 = sample_rgb(preserve_out.clone(), "1.75").await;
        assert!(p1[1] > 200 && p1[0] < 40, "expected lime at 1.75s: {p1:?}");
        let p2 = sample_rgb(preserve_out.clone(), "2.50").await;
        assert!(
            p2[0] < 30 && p2[1] < 30 && p2[2] < 30,
            "expected black empty at 2.5s: {p2:?}"
        );
        let p3 = sample_rgb(preserve_out.clone(), "3.50").await;
        assert!(
            p3[2] > 200 && p3[0] < 40,
            "expected blue still at 3.5s: {p3:?}"
        );

        // Check audio: audible during part 0 playback (1.0s), silent during empty part 1 (2.4s)
        let pcm = tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .arg("-i")
                .arg(&preserve_out)
                .args(["-map", "0:a", "-ac", "1", "-f", "s16le", "-"]),
            timeout,
            &cancel,
        )
        .await
        .unwrap()
        .stdout;
        let has_tone = |sec: f64| {
            let s = (sec * 44100.) as usize * 2;
            pcm[s..s + 8820]
                .chunks_exact(2)
                .any(|b| i16::from_le_bytes([b[0], b[1]]).unsigned_abs() > 500)
        };
        assert!(has_tone(1.0), "part 0 should have audio");
        assert!(!has_tone(2.4), "empty part 1 should be silent");

        // 2. Interleaved indices: A=[0, 2] (1s + 1s = 2s of vidA: 1s red then 1s lime), B=[1] (1s of imgB: blue)
        // Output must play: 0..1s red (A[0..1]), 1..2s blue (B[0..1]), 2..3s lime (A[1..2], NO phase reset!)
        let inter_out = dir.path().join("interleaved.mp4");
        let inter_parts = vec![
            SplitPart::Broll {
                primary_cut_indices: vec![0, 2],
                split_timeline: vec![seg("vidA", 0., 2., 0., None)],
                sync_offset_sec: None,
                loop_secondary: None,
            },
            SplitPart::Broll {
                primary_cut_indices: vec![1],
                split_timeline: vec![seg("imgB", 0., 1., 0., None)],
                sync_offset_sec: None,
                loop_secondary: None,
            },
        ];
        render_broll_parts_track(
            &inter_parts,
            &[30, 30, 30],
            &catalog,
            &prepared_map,
            64,
            64,
            SplitPanelFit::Cover,
            true,
            &inter_out,
            &tools,
            Some(1),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        assert_eq!(probe_frames(inter_out.clone()).await, 90);
        let i0 = sample_rgb(inter_out.clone(), "0.50").await;
        assert!(i0[0] > 200 && i0[1] < 40, "cut 0 should be red: {i0:?}");
        let i1 = sample_rgb(inter_out.clone(), "1.50").await;
        assert!(i1[2] > 200 && i1[0] < 40, "cut 1 should be blue: {i1:?}");
        let i2 = sample_rgb(inter_out.clone(), "2.50").await;
        assert!(
            i2[1] > 200 && i2[0] < 40,
            "cut 2 should continue to lime without phase reset: {i2:?}"
        );

        // 3. Shared single-part loop covering [0, 1, 2] (90 frames = 3s looping 2s vidA)
        let shared_out = dir.path().join("shared.mp4");
        let shared_parts = vec![SplitPart::Broll {
            primary_cut_indices: vec![0, 1, 2],
            split_timeline: vec![seg("vidA", 0., 2., 0., None)],
            sync_offset_sec: None,
            loop_secondary: Some(true),
        }];
        render_broll_parts_track(
            &shared_parts,
            &[30, 30, 30],
            &catalog,
            &prepared_map,
            64,
            64,
            SplitPanelFit::Cover,
            false,
            &shared_out,
            &tools,
            Some(1),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        assert_eq!(probe_frames(shared_out.clone()).await, 90);
        let s2 = sample_rgb(shared_out.clone(), "2.50").await;
        assert!(
            s2[0] > 200 && s2[1] < 40,
            "shared loop should wrap back to red at 2.5s: {s2:?}"
        );

        // 4. Three-panel changing banner track (30 frames blue -> 30 frames yellow)
        let banner_out = dir.path().join("banner_track.mp4");
        render_three_panel_banner_track(
            &[(img_b, 30), (img_c, 30)],
            64,
            64,
            SplitPanelFit::Cover,
            PanelFrame::default(),
            &banner_out,
            &tools,
            Some(1),
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        assert_eq!(probe_frames(banner_out.clone()).await, 60);
        let b0 = sample_rgb(banner_out.clone(), "0.50").await;
        assert!(
            b0[2] > 200 && b0[0] < 40,
            "banner part 0 should be blue: {b0:?}"
        );
        let b1 = sample_rgb(banner_out.clone(), "1.50").await;
        assert!(
            b1[0] > 200 && b1[1] > 200 && b1[2] < 40,
            "banner part 1 should be yellow: {b1:?}"
        );
    }

    #[tokio::test]
    async fn independent_broll_continuity_offset_loop_and_swap_parity() {
        let dir = tempfile::tempdir().unwrap();
        let tools = ToolPaths {
            ffmpeg: "ffmpeg".into(),
            ffprobe: "ffprobe".into(),
            ytdlp: "unused".into(),
        };
        if [&tools.ffmpeg, &tools.ffprobe].iter().any(|path| {
            !std::process::Command::new(path)
                .arg("-version")
                .output()
                .is_ok_and(|output| output.status.success())
        }) {
            return;
        }
        let cancel = CancellationToken::new();
        let timeout = Duration::from_secs(60);

        // Synthetic 10s B-roll: 0..4s red, 4..7s lime, 7..10s blue with 440Hz audio.
        let b_path = dir.path().join("broll_10s.mov");
        tools::run(
            tools::ffmpeg(&tools.ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=red:s=64x64:r=30:d=4",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=lime:s=64x64:r=30:d=3",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=blue:s=64x64:r=30:d=3",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:sample_rate=44100:duration=10",
                    "-filter_complex",
                    "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
                    "-map",
                    "[v]",
                    "-map",
                    "3:a",
                    "-c:v",
                    "libx264",
                    "-c:a",
                    "pcm_s16le",
                ])
                .arg(&b_path),
            timeout,
            &cancel,
        )
        .await
        .unwrap();

        let clips = HashMap::from([(
            "b1".into(),
            PreparedBrollClip {
                id: "b1".into(),
                label: "B1".into(),
                description: None,
                path: b_path,
                duration_sec: 10.,
                source_start_sec: 0.,
                fps: 30.,
                is_image: false,
            },
        )]);

        let sample_rgb = |video: &Path, at_sec: &str| -> (u8, u8, u8) {
            let out = std::process::Command::new(&tools.ffmpeg)
                .args([
                    "-v",
                    "error",
                    "-ss",
                    at_sec,
                    "-i",
                    video.to_str().unwrap(),
                    "-frames:v",
                    "1",
                    "-f",
                    "rawvideo",
                    "-pix_fmt",
                    "rgb24",
                    "-",
                ])
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            assert!(out.stdout.len() >= 3);
            (out.stdout[0], out.stdout[1], out.stdout[2])
        };

        // 1. 7s middle-cut fixture with untouched explicit B [0,10): exact 210 frames,
        //    B at 3.8s is red (source 3.8s) and at 4.2s is lime (source 4.2s, NOT blue 7.2s).
        let explicit = vec![seg("b1", 0., 10., 0., None)];
        let out_7s = dir.path().join("out_7s.mov");
        render_broll_track(
            &explicit,
            &clips,
            64,
            64,
            SplitPanelFit::Cover,
            7.,
            0.,
            false,
            true,
            &out_7s,
            &tools,
            None,
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        let probe_frames = std::process::Command::new(&tools.ffprobe)
            .args([
                "-v",
                "error",
                "-count_frames",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=nb_read_frames",
                "-of",
                "csv=p=0",
                out_7s.to_str().unwrap(),
            ])
            .output()
            .unwrap();
        let frames: u64 = String::from_utf8_lossy(&probe_frames.stdout)
            .trim()
            .parse()
            .unwrap();
        assert_eq!(frames, 210);
        let before_join = sample_rgb(&out_7s, "3.8");
        let after_join = sample_rgb(&out_7s, "4.2");
        assert!(
            before_join.0 > 180 && before_join.1 < 80,
            "expected red before join: {before_join:?}"
        );
        assert!(
            after_join.1 > 180 && after_join.2 < 80,
            "expected lime after join: {after_join:?}"
        );

        // 2. Signed -2s offset on 3s output brings late segment [4,10) (source 7..10 = blue) into [2,3).
        let late_segs = vec![seg("b1", 0., 4., 0., None), seg("b1", 4., 10., 7., None)];
        let out_neg = dir.path().join("out_neg.mov");
        render_broll_track(
            &late_segs,
            &clips,
            64,
            64,
            SplitPanelFit::Cover,
            3.,
            -2.,
            false,
            true,
            &out_neg,
            &tools,
            None,
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        let at_2_5 = sample_rgb(&out_neg, "2.5");
        assert!(
            at_2_5.2 > 180 && at_2_5.0 < 80,
            "expected blue late segment at 2.5s: {at_2_5:?}"
        );

        // 3. Preserved 10s loop cycle with -3s offset on 3s output plays source 5.0s (lime) at 2.0s.
        let out_loop = dir.path().join("out_loop.mov");
        render_broll_track(
            &explicit,
            &clips,
            64,
            64,
            SplitPanelFit::Cover,
            3.,
            -3.,
            true,
            false,
            &out_loop,
            &tools,
            None,
            timeout,
            &cancel,
        )
        .await
        .unwrap();
        let loop_at_2 = sample_rgb(&out_loop, "2.0");
        assert!(
            loop_at_2.1 > 180 && loop_at_2.0 < 80,
            "expected lime at 2.0s (source 5.0s): {loop_at_2:?}"
        );

        // 4. Both swap stack orders place primary/secondary in the expected panel without changing duration.
        let normal_cfg = crate::models::SplitScreenConfig {
            enabled: true,
            swap: false,
            ..Default::default()
        };
        let swapped_cfg = crate::models::SplitScreenConfig {
            enabled: true,
            swap: true,
            ..Default::default()
        };
        let layout_normal = split_panel_dims_for(&normal_cfg);
        let layout_swapped = split_panel_dims_for(&swapped_cfg);
        assert!(layout_normal.primary_on_top);
        assert!(stack_panels(layout_normal).starts_with("[primary][secondary]"));
        assert!(!layout_swapped.primary_on_top);
        assert!(stack_panels(layout_swapped).starts_with("[secondary][primary]"));
    }

    #[tokio::test]
    async fn layered_free_crop_split_screen_two_panel_three_panel_and_cover() {
        let dir = tempfile::tempdir().unwrap();
        let Ok(tools) = ToolPaths::for_merge(dir.path()) else {
            return;
        };
        let primary = dir.path().join("primary.mp4");
        let secondary = dir.path().join("secondary.mp4");
        let banner_top = dir.path().join("top.png");
        let banner_bot = dir.path().join("bot.png");
        // Primary: left=red, right=lime, 320x180, 6 frames @ 30fps
        assert!(std::process::Command::new(&tools.ffmpeg)
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=red:s=160x180:r=30:d=0.2",
                "-f",
                "lavfi",
                "-i",
                "color=c=lime:s=160x180:r=30:d=0.2",
                "-filter_complex",
                "[0:v][1:v]hstack=inputs=2,format=yuv420p[v]",
                "-map",
                "[v]",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(&primary)
            .status()
            .unwrap()
            .success());
        // Secondary: solid blue
        assert!(std::process::Command::new(&tools.ffmpeg)
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:s=320x180:r=30:d=0.2",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p"
            ])
            .arg(&secondary)
            .status()
            .unwrap()
            .success());
        // Static banners: yellow top, magenta bottom
        for (color, path) in [("yellow", &banner_top), ("magenta", &banner_bot)] {
            assert!(std::process::Command::new(&tools.ffmpeg)
                .args([
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("color=c={color}:s=128x128:d=0.1"),
                    "-frames:v",
                    "1"
                ])
                .arg(path)
                .status()
                .unwrap()
                .success());
        }

        let sample_rgb = |path: &Path, x: u32, y: u32| -> (u8, u8, u8) {
            let out = std::process::Command::new(&tools.ffmpeg)
                .args(["-hide_banner", "-loglevel", "error", "-i"])
                .arg(path)
                .args([
                    "-vf",
                    &format!("format=rgb24,crop=1:1:{x}:{y}"),
                    "-frames:v",
                    "1",
                    "-f",
                    "rawvideo",
                    "-",
                ])
                .output()
                .unwrap();
            assert!(out.status.success() && out.stdout.len() >= 3);
            (out.stdout[0], out.stdout[1], out.stdout[2])
        };

        // Layered primary: lime right half placed in top-left of primary panel, red left half in bottom-right
        let layers = vec![
            crate::models::FreeCropLayer {
                x: 0.5,
                y: 0.0,
                width: 0.5,
                height: 1.0,
                out_x: 0.0,
                out_y: 0.0,
                out_width: 0.5,
                out_height: 0.5,
            },
            crate::models::FreeCropLayer {
                x: 0.0,
                y: 0.0,
                width: 0.5,
                height: 1.0,
                out_x: 0.5,
                out_y: 0.5,
                out_width: 0.5,
                out_height: 0.5,
            },
        ];
        let crop = FreeCrop::Layered { layers };
        let layers = crop.layers().unwrap();
        let framing = PrimaryPanelFraming {
            reframe: ReframeMode::FreeCrop,
            free_crop: Some(&crop),
            ..Default::default()
        };
        let cancel = CancellationToken::new();

        // 1. Two-panel 50/50 + swapped + 40/60 cover JPEGs with layered primary
        for (ratio, swap, tag) in [
            (SplitScreenRatio::FiftyFifty, false, "50_50"),
            (SplitScreenRatio::FiftyFifty, true, "50_50_swap"),
            (SplitScreenRatio::SixtyForty, false, "60_40"),
        ] {
            let cfg = SplitScreenConfig {
                enabled: true,
                ratio,
                swap,
                ..Default::default()
            };
            let layout = split_panel_dims_for(&cfg);
            let out = dir.path().join(format!("cover_{tag}.jpg"));
            extract_split_cover_frame(
                &tools.ffmpeg,
                (&primary, 0.0),
                (&secondary, 0.0, false),
                None,
                &cfg,
                framing,
                None,
                &out,
                &cancel,
            )
            .await
            .unwrap();
            let primary_y_off = if layout.primary_on_top {
                0
            } else {
                layout.secondary_h
            };
            let sec_y_mid = if layout.primary_on_top {
                layout.primary_h + layout.secondary_h / 2
            } else {
                layout.secondary_h / 2
            };
            let p0 = crate::models::compute_free_crop_layer_placement(
                &layers[0],
                320,
                180,
                layout.primary_w,
                layout.primary_h,
            );
            let lime_px = sample_rgb(
                &out,
                p0.draw.x + p0.draw.width / 2,
                primary_y_off + p0.draw.y + p0.draw.height / 2,
            );
            let blue_px = sample_rgb(&out, 540, sec_y_mid);
            assert!(
                lime_px.1 > 170 && lime_px.0 < 70,
                "expected layered lime in primary for {tag}: {lime_px:?}"
            );
            assert!(
                blue_px.2 > 170 && blue_px.0 < 70,
                "expected blue secondary for {tag}: {blue_px:?}"
            );
        }

        // 2. Three-panel static & timed graphs with layered primary
        let three_cfg = SplitScreenConfig {
            enabled: true,
            layout: Some("three_panel".into()),
            top_pct: Some(25),
            bottom_pct: Some(25),
            ..Default::default()
        };
        let static_graph = three_panel_graph_from("[0:v]", &three_cfg, framing).join(";");
        let out_static = dir.path().join("three_static.mp4");
        assert!(std::process::Command::new(&tools.ffmpeg)
            .args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
            .arg(&primary)
            .args(["-i"])
            .arg(&banner_top)
            .args(["-i"])
            .arg(&banner_bot)
            .args([
                "-filter_complex",
                &static_graph,
                "-map",
                "[stacked]",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p"
            ])
            .arg(&out_static)
            .status()
            .unwrap()
            .success());
        let (top_h, center_h, _) = three_panel_dims(three_cfg.top_pct, three_cfg.bottom_pct);
        let pc =
            crate::models::compute_free_crop_layer_placement(&layers[0], 320, 180, 1080, center_h);
        let center_lime = sample_rgb(
            &out_static,
            pc.draw.x + pc.draw.width / 2,
            top_h + pc.draw.y + pc.draw.height / 2,
        );
        let top_yellow = sample_rgb(&out_static, 540, top_h / 2);
        assert!(
            center_lime.1 > 170 && center_lime.0 < 70,
            "expected layered lime in 3-panel center: {center_lime:?}"
        );
        assert!(
            top_yellow.0 > 170 && top_yellow.1 > 170 && top_yellow.2 < 70,
            "expected yellow top banner: {top_yellow:?}"
        );

        let timed_graph = three_panel_graph_from_timed("[0:v]", &three_cfg, framing).join(";");
        assert!(timed_graph.contains("split_crop_s0") && timed_graph.contains("[center_fit]"));
    }

    #[test]
    fn clip_result_and_manual_range_roundtrip_resolved_split_timeline() {
        let segs = vec![SplitScreenSegment {
            clip_id: "b1".into(),
            at_start: 0.0,
            at_end: 8.5,
            source_start_sec: Some(40.0),
            source_end_sec: Some(48.5),
            reason: Some("auto match".into()),
        }];
        let clip = crate::models::ClipResult {
            title: "Resolved".into(),
            start: 10.0,
            end: 18.5,
            file: "clip-01.mp4".into(),
            resolved_split_timeline: Some(segs.clone()),
            ..Default::default()
        };
        let encoded = serde_json::to_value(&clip).unwrap();
        assert_eq!(encoded["resolvedSplitTimeline"][0]["clipId"], "b1");
        assert_eq!(encoded["resolvedSplitTimeline"][0]["sourceStartSec"], 40.0);
        let decoded: crate::models::ClipResult = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded.resolved_split_timeline, Some(segs.clone()));

        let empty = crate::models::ClipResult::default();
        assert!(serde_json::to_value(&empty)
            .unwrap()
            .get("resolvedSplitTimeline")
            .is_none());

        let job = crate::models::JobData::from_json(serde_json::json!({
            "jobId": "job-resolved-rt",
            "url": "https://www.youtube.com/watch?v=12345678901",
            "mode": "manual",
            "ranges": [{
                "start": 10.0,
                "end": 18.5,
                "resolvedSplitTimeline": [{
                    "clipId": "b1",
                    "atStart": 0.0,
                    "atEnd": 8.5,
                    "sourceStartSec": 40.0,
                    "sourceEndSec": 48.5
                }]
            }]
        }))
        .unwrap();
        assert_eq!(job.ranges[0].resolved_split_timeline.as_ref().map(Vec::len), Some(1));
        assert_eq!(
            job.ranges[0].resolved_split_timeline.as_ref().unwrap()[0].source_start_sec,
            Some(40.0)
        );
    }
}
