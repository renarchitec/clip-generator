use crate::{
    editor_source_cache::{self, CacheMeta},
    hook_thumbnail, live, live_chat,
    llm::{self, LlmClient},
    models::*,
    render_source_cache::{
        self, CacheKeyRequest, CacheLimits, CachePlan, CoverageKind, RenderSourceCachePolicy,
        RenderSourceCacheScope, RenderSourceRequestKind, RenderSourceRole, VerifiedCoverage,
    },
    source_watermark,
    split_screen::{self, PreparedBrollClip, PrimaryPanelFraming},
    stt::{self, SttConfig, Transcriber},
    subtitles,
    tools::{self, ToolPaths},
};
use anyhow::{anyhow, bail, Context, Result};
use std::{
    collections::{HashMap, HashSet},
    fs,
    future::Future,
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{process::Command, task::JoinSet};
pub use tokio_util::sync::CancellationToken;

pub type FacecamBox = (u32, u32, u32, u32);
pub type SpeakerSegment = (f64, f64, f64);
pub trait FaceAnalyzer: Send + Sync {
    /// Segment times are relative to the beginning of this render window.
    fn track_active_speaker(
        &self,
        video_path: &Path,
        start: f64,
        end: f64,
    ) -> Result<Vec<SpeakerSegment>>;
    fn detect_two_speakers(
        &self,
        video_path: &Path,
        start: f64,
        end: f64,
    ) -> Result<Option<(f64, f64)>>;
    fn detect_facecam_box(
        &self,
        video_path: &Path,
        start: f64,
        end: f64,
        cached: Option<FacecamBox>,
    ) -> Result<Option<FacecamBox>>;
    fn detect_cover_face_focus(&self, image_path: &Path) -> Option<(f32, f32)>;
}
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopFaceAnalyzer;
impl FaceAnalyzer for NoopFaceAnalyzer {
    fn track_active_speaker(&self, _: &Path, _: f64, _: f64) -> Result<Vec<SpeakerSegment>> {
        Ok(vec![])
    }
    fn detect_two_speakers(&self, _: &Path, _: f64, _: f64) -> Result<Option<(f64, f64)>> {
        Ok(None)
    }
    fn detect_facecam_box(
        &self,
        _: &Path,
        _: f64,
        _: f64,
        _: Option<FacecamBox>,
    ) -> Result<Option<FacecamBox>> {
        Ok(None)
    }
    fn detect_cover_face_focus(&self, _: &Path) -> Option<(f32, f32)> {
        None
    }
}
#[derive(Debug, Clone)]
pub struct PipelineConfig {
    pub tools: ToolPaths,
    pub clips_dir: PathBuf,
    pub temp_root: Option<PathBuf>,
    pub font_dir: Option<PathBuf>,
    pub video_encoder: String,
    pub render_timeout: Duration,
    /// FFmpeg filter threads for multi-frame renders; `None` = FFmpeg auto.
    pub filter_threads: Option<u32>,
    pub render_source_cache: RenderSourceCachePolicy,
    /// Enables deno, node and bun as yt-dlp JavaScript runtimes. Only for yt-dlp builds that
    /// accept `--js-runtimes`; older ones abort on the unknown option.
    pub ytdlp_js_runtimes: bool,
}
impl PipelineConfig {
    pub fn new(tools: ToolPaths, clips_dir: impl Into<PathBuf>) -> Self {
        Self {
            tools,
            clips_dir: clips_dir.into(),
            temp_root: None,
            font_dir: None,
            video_encoder: "libx264".into(),
            render_timeout: Duration::from_secs(900),
            filter_threads: Some(1),
            render_source_cache: RenderSourceCachePolicy::default(),
            ytdlp_js_runtimes: false,
        }
    }
}

pub(crate) struct RenderJobCacheCtx {
    pub(crate) scope: Option<RenderSourceCacheScope>,
    pub(crate) is_live_dvr: bool,
    pub(crate) root: PathBuf,
    pub(crate) limits: CacheLimits,
}
#[derive(Clone)]
pub struct Pipeline {
    pub config: PipelineConfig,
    faces: Arc<dyn FaceAnalyzer>,
    llm: Option<LlmClient>,
    stt_config: Option<SttConfig>,
}

#[derive(Debug)]
pub struct MergedClip {
    pub duration_sec: f64,
    pub width: u32,
    pub height: u32,
    pub aspect_ratio: AspectRatio,
    pub first_trimmed: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeClipInput {
    pub path: PathBuf,
    #[serde(default, alias = "trim_start_sec")]
    pub trim_start_sec: f64,
}

#[derive(Clone, serde::Deserialize)]
pub struct MergeIntroHook {
    pub text: String,
    #[serde(default)]
    pub template: HookTemplate,
    #[serde(default)]
    pub motion: HookMotion,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AcquisitionOrigin {
    CacheHitExact,
    CacheHitSupersetSection,
    CacheHitSupersetFull,
    Downloaded,
}

impl AcquisitionOrigin {
    pub(crate) fn is_cache_hit(self) -> bool {
        !matches!(self, Self::Downloaded)
    }

    pub(crate) fn is_superset(self) -> bool {
        matches!(
            self,
            Self::CacheHitSupersetSection | Self::CacheHitSupersetFull
        )
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum AcquiredSourceTiming {
    Verified(VerifiedCoverage),
    LegacyOrigin { source_origin_sec: f64 },
}

impl AcquiredSourceTiming {
    pub(crate) fn verified(&self) -> Option<&VerifiedCoverage> {
        match self {
            Self::Verified(cov) => Some(cov),
            Self::LegacyOrigin { .. } => None,
        }
    }

    pub(crate) fn playback_origin_sec(&self) -> f64 {
        match self {
            Self::Verified(cov) => cov.playback_origin_sec(),
            Self::LegacyOrigin { source_origin_sec } => *source_origin_sec,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct AcquiredMedia {
    pub(crate) path: PathBuf,
    pub(crate) timing: AcquiredSourceTiming,
    pub(crate) origin: AcquisitionOrigin,
}

#[derive(Debug)]
pub(crate) enum BrollDownloadOutcome {
    ExactSection(PathBuf),
    NeedsTrimOrFull {
        path: PathBuf,
        verified_coverage: Option<VerifiedCoverage>,
    },
}

impl BrollDownloadOutcome {
    #[cfg(test)]
    pub(crate) fn is_exact_section(&self) -> bool {
        matches!(self, Self::ExactSection(_))
    }
}

#[derive(Clone)]
struct PrimaryCutInput<'a> {
    video: &'a Path,
    start: f64,
    raw_span: f64,
    frames: u64,
    has_audio: bool,
    verified_slice: Option<(VerifiedCoverage, f64, f64)>,
}
impl Pipeline {
    pub fn new(config: PipelineConfig) -> Self {
        Self {
            config,
            faces: Arc::new(NoopFaceAnalyzer),
            llm: None,
            stt_config: None,
        }
    }
    pub fn with_face_analyzer(mut self, faces: Arc<dyn FaceAnalyzer>) -> Self {
        self.faces = faces;
        self
    }
    pub fn with_llm(mut self, llm: LlmClient) -> Self {
        self.llm = Some(llm);
        self
    }
    pub fn with_stt(mut self, stt: SttConfig) -> Self {
        self.stt_config = Some(stt);
        self
    }
    fn transcriber(&self) -> Result<Transcriber> {
        let cfg = self.stt_config.as_ref().filter(|cfg| cfg.is_configured()).ok_or_else(|| {
            anyhow!("Transkripsi audio belum dikonfigurasi. Atur provider STT atau STT_BASE_URL dan STT_API_KEY.")
        })?;
        Transcriber::new(cfg.clone(), self.config.tools.clone())
    }
    /// Speech-to-text of a rendered clip, for clips saved without a transcript.
    pub async fn transcribe_clip(
        &self,
        clip: &Path,
        language: &str,
        cancel: &CancellationToken,
    ) -> Result<String> {
        let stt = self.transcriber()?;
        let dir = self.workdir("caption-stt-")?;
        let cues = stt
            .media(clip, None, 0., language, dir.path(), cancel)
            .await?;
        Ok(llm::clip_transcript(&cues, 0., f64::INFINITY))
    }
    fn workdir(&self, prefix: &str) -> Result<tempfile::TempDir> {
        let mut b = tempfile::Builder::new();
        b.prefix(prefix);
        if let Some(dir) = &self.config.temp_root {
            fs::create_dir_all(dir)?;
            Ok(b.tempdir_in(dir)?)
        } else {
            Ok(b.tempdir()?)
        }
    }
}
#[derive(Debug, Clone)]
pub struct RenderOptions {
    pub reframe: ReframeMode,
    pub free_crop: Option<FreeCrop>,
    pub aspect_ratio: AspectRatio,
    pub captions: bool,
    pub two_speakers: bool,
    pub facecam: bool,
    pub facecam_layout: Option<FacecamLayout>,
    pub caption_style: Option<CaptionStyle>,
    pub watermarks: Vec<(Watermark, PathBuf)>,
    pub source_watermark: Option<(SourceWatermark, PathBuf)>,
    pub normalize_audio: bool,
    pub timeline_offset: f64,
    pub primary_segments: Option<Vec<MediaCutSegment>>,
    pub split_screen: Option<Arc<PreparedSplitScreen>>,
    pub split_timeline: Option<Vec<SplitScreenSegment>>,
    pub resolved_split_timeline: Option<Vec<SplitScreenSegment>>,
    pub split_parts: Option<Vec<SplitPart>>,
    pub panel_images: Option<[PathBuf; 2]>,
    pub panel_part_images: Option<Vec<[PathBuf; 2]>>,
    pub exact_range: bool,
    pub editor_timeline_version: Option<u8>,
    pub editor_caption_source: Option<EditorCaptionSource>,
    pub caption_cue_edits: Option<Vec<CaptionCueEdit>>,
    pub motion_segments: Option<Vec<MotionSegment>>,
    pub composition_analysis: Option<EditorCompositionAnalysis>,
    pub composition_prep: Option<EditorCompositionPrepJob>,
}

#[derive(Debug)]
pub struct PreparedSplitScreen {
    config: SplitScreenConfig,
    catalog: Vec<llm::BrollCatalogItem>,
    clips: HashMap<String, PreparedBrollClip>,
}
impl Default for RenderOptions {
    fn default() -> Self {
        Self {
            reframe: ReframeMode::default(),
            free_crop: None,
            aspect_ratio: AspectRatio::Portrait,
            captions: true,
            two_speakers: false,
            facecam: false,
            facecam_layout: None,
            caption_style: None,
            watermarks: vec![],
            source_watermark: None,
            normalize_audio: false,
            timeline_offset: 0.,
            primary_segments: None,
            split_screen: None,
            split_timeline: None,
            resolved_split_timeline: None,
            split_parts: None,
            panel_images: None,
            panel_part_images: None,
            exact_range: false,
            editor_timeline_version: None,
            editor_caption_source: None,
            caption_cue_edits: None,
            motion_segments: None,
            composition_analysis: None,
            composition_prep: None,
        }
    }
}

#[derive(Clone, Copy)]
struct LiveHook<'a> {
    text: &'a str,
    template: HookTemplate,
    motion: HookMotion,
    duration: HookOverlayDuration,
}

impl LiveHook<'_> {
    fn end(self, clip_duration: f64) -> f64 {
        match self.duration {
            HookOverlayDuration::Seconds(seconds) => seconds.min(clip_duration),
            HookOverlayDuration::FullClip => clip_duration,
        }
    }
}

#[derive(Default)]
struct EngagementOverlays<'a> {
    hook: Option<LiveHook<'a>>,
    badge: Option<&'a str>,
}

const BADGE_WINDOW: OverlayWindow = OverlayWindow {
    start_offset_sec: None,
    from_end_sec: Some(3.2),
};

#[derive(Clone, Copy)]
struct OverlayTiming {
    start: f64,
    end: f64,
}

impl OverlayTiming {
    fn fade_in(self) -> String {
        let fade = 0.2_f64.min(self.end - self.start);
        format!("fade=t=in:st={:.3}:d={fade:.3}:alpha=1", self.start)
    }

    fn enable(self) -> String {
        format!(":enable='between(t,{:.3},{:.3})'", self.start, self.end)
    }
}

fn micro_prompt_filter(input: usize, base: &str, timing: OverlayTiming) -> [String; 2] {
    // Repeat the single badge frame only across its visible window.
    let frames = ((timing.end - timing.start) * 30.).ceil().max(0.) as u32 + 1;
    [
        format!(
            "[{input}:v]format=yuva420p,loop=loop={}:size=1:start=0,settb=AVTB,setpts=N/(30*TB)+{:.3}/TB,{}[microprompt]",
            frames - 1,
            timing.start,
            timing.fade_in()
        ),
        format!("{base}[microprompt]overlay=x=(main_w-overlay_w)/2:y=main_h*0.72-overlay_h:eof_action=pass:format=auto{}[badgeout]", timing.enable()),
    ]
}

pub fn center_crop(w: u32, h: u32) -> String {
    let ratio = w as f64 / h as f64;
    format!(
        "crop=w='min(in_w,ih*{ratio:.5})':h='min(in_h,iw/{ratio:.5})':x='(in_w-out_w)/2':y='(in_h-out_h)/2',scale={w}:{h},setsar=1"
    )
}
pub(crate) fn free_crop_filter(crop: LegacyFreeCrop, w: u32, h: u32) -> String {
    let ratio = w as f64 / h as f64;
    let LegacyFreeCrop {
        center_x,
        center_y,
        scale,
    } = crop;
    format!(
        "crop=w='max(hsub,min(iw,ih*{ratio}/sar)/{scale})':h='max(vsub,min(ih,iw*sar/{ratio})/{scale})':x='clip({center_x}*iw-ow/2,0,iw-ow)':y='clip({center_y}*ih-oh/2,0,ih-oh)',scale={w}:{h},setsar=1"
    )
}
pub(crate) fn layered_crop_for(
    reframe: ReframeMode,
    free_crop: Option<&FreeCrop>,
) -> Option<&[FreeCropLayer]> {
    if reframe == ReframeMode::FreeCrop {
        free_crop.and_then(FreeCrop::layers)
    } else {
        None
    }
}
pub(crate) fn layered_free_crop_graph(
    input_label: &str,
    layers: &[FreeCropLayer],
    target_w: u32,
    target_h: u32,
    out_label: &str,
    namespace: &str,
) -> Vec<String> {
    let dst_w = normalize_even_dimension(target_w);
    let dst_h = normalize_even_dimension(target_h);
    let n = layers.len();
    debug_assert!((1..=FREE_CROP_MAX_LAYERS).contains(&n));

    let mut graph = Vec::with_capacity(n * 2 + 2);
    let split_outs: String = (0..=n).map(|i| format!("[{namespace}s{i}]")).collect();
    graph.push(format!(
        "{input_label}scale=w='max(2,2*floor(iw*sar/2))':h='max(2,2*floor(ih/2))',setsar=1,format=yuv420p,split={}{split_outs}",
        n + 1
    ));
    graph.push(format!(
        "[{namespace}s0]scale={dst_w}:{dst_h},setsar=1,drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill[{namespace}c0]"
    ));

    for (idx, layer) in layers.iter().enumerate() {
        let (ax, slot_w) = snap_normalized_axis_even(layer.out_x, layer.out_width, dst_w);
        let (ay, slot_h) = snap_normalized_axis_even(layer.out_y, layer.out_height, dst_h);
        let x0 = layer.x;
        let x1 = (layer.x + layer.width).min(1.0);
        let y0 = layer.y;
        let y1 = (layer.y + layer.height).min(1.0);

        let sx_expr = format!("clip(2*floor({x0}*iw/2+0.5),0,iw-2)");
        let sw_expr = format!("clip(2*floor({x1}*iw/2+0.5),{sx_expr}+2,iw)-({sx_expr})");
        let sy_expr = format!("clip(2*floor({y0}*ih/2+0.5),0,ih-2)");
        let sh_expr = format!("clip(2*floor({y1}*ih/2+0.5),{sy_expr}+2,ih)-({sy_expr})");

        let layer_in = format!("[{namespace}s{}]", idx + 1);
        let layer_scaled = format!("[{namespace}l{idx}]");
        graph.push(format!(
            "{layer_in}crop=w='{sw_expr}':h='{sh_expr}':x='{sx_expr}':y='{sy_expr}',\
             scale=w='clip(2*floor(iw*min({slot_w}/iw,{slot_h}/ih)/2+0.5),2,{slot_w})':\
             h='clip(2*floor(ih*min({slot_w}/iw,{slot_h}/ih)/2+0.5),2,{slot_h})',\
             setsar=1{layer_scaled}"
        ));

        let prev = format!("[{namespace}c{idx}]");
        let next = if idx + 1 == n {
            out_label.to_owned()
        } else {
            format!("[{namespace}c{}]", idx + 1)
        };
        let dx_expr = format!("{ax}+2*floor(({slot_w}-overlay_w)/4)");
        let dy_expr = format!("{ay}+2*floor(({slot_h}-overlay_h)/4)");
        let tail = if idx + 1 == n { ",format=yuv420p" } else { "" };
        graph.push(format!(
            "{prev}{layer_scaled}overlay=x='{dx_expr}':y='{dy_expr}':shortest=1{tail}{next}"
        ));
    }

    graph
}
pub fn black_bars(w: u32, h: u32) -> String {
    format!("scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1")
}
pub fn blurred_fill(w: u32, h: u32) -> String {
    blurred_fill_with_labels(w, h, "")
}
fn blurred_fill_with_labels(w: u32, h: u32, suffix: &str) -> String {
    // Blur at quarter resolution: same look after upscale, 16x fewer pixels.
    let (bw, bh) = (quarter_even(w), quarter_even(h));
    format!("split=2[fg{suffix}][bg{suffix}];[bg{suffix}]scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh},boxblur=luma_radius=min(h\\,w)/10:luma_power=2,scale={w}:{h}:flags=bilinear[blurred{suffix}];[fg{suffix}]scale={w}:{h}:force_original_aspect_ratio=decrease[sharp{suffix}];[blurred{suffix}][sharp{suffix}]overlay=(main_w-overlay_w)/2:(main_h-overlay_h)/2,setsar=1")
}
pub(crate) fn quarter_even(n: u32) -> u32 {
    ((f64::from(n) / 8.).round() as u32 * 2).max(2)
}
fn center(cx: f64) -> f64 {
    if cx.is_finite() {
        cx.clamp(0., 1.)
    } else {
        0.5
    }
}
pub fn portrait_crop_filter(cx: f64, w: u32, h: u32) -> String {
    let ratio = w as f64 / h as f64;
    format!(
        "crop=ih*{ratio:.5}:ih:{:.5}*in_w-ih*{:.5}:0,scale={w}:{h}",
        center(cx),
        ratio / 2.
    )
}
pub fn cut_crop_filter(segments: &[SpeakerSegment], w: u32, h: u32) -> String {
    let ratio = w as f64 / h as f64;
    let mut segments: Vec<_> = segments
        .iter()
        .copied()
        .filter(|(s, e, _)| s.is_finite() && e.is_finite() && e > s)
        .collect();
    segments.sort_by(|a, b| a.0.total_cmp(&b.0));
    if segments.is_empty() {
        return center_crop(w, h);
    }
    let terms = segments
        .iter()
        .enumerate()
        .map(|(i, &(start, _, cx))| {
            let next = segments
                .get(i + 1)
                .map(|s| format!("*lt(t,{:.3})", s.0))
                .unwrap_or_default();
            let start = if i == 0 { 0. } else { start };
            format!("{:.4}*gte(t,{start:.3}){next}", center(cx))
        })
        .collect::<Vec<_>>()
        .join("+");
    format!("crop=w='min(iw,ih*{ratio:.5}/sar)':h='min(ih,iw*sar/{ratio:.5})':x='clip(({terms})*iw-ow/2,0,iw-ow)':y='(ih-oh)/2',scale={w}:{h}")
}
pub fn panel_crop_filter(cx: f64) -> String {
    format!("crop=w='min(ih*1.125,in_w)':h='if(gt(ih*1.125,in_w),in_w*0.88889,ih)':x='max(0,min({:.5}*in_w-out_w/2,in_w-out_w))':y='max(0,(in_h-out_h)/2)',scale=1080:960,setsar=1",center(cx))
}
fn standard_video_filter(base: &str, subtitle: Option<&str>) -> String {
    let mut filter = format!("setpts=PTS-STARTPTS,{base}");
    if let Some(sub) = subtitle {
        filter.push(',');
        filter.push_str(sub);
    }
    filter
}
fn add_subtitles(
    mut graph: Vec<String>,
    base: &str,
    subtitle_filter: Option<&str>,
) -> (Vec<String>, String) {
    if let Some(filter) = subtitle_filter {
        graph.push(format!("{base}{filter}[vout]"));
        (graph, "[vout]".into())
    } else {
        (graph, base.into())
    }
}
pub fn two_speaker_graph(
    left: f64,
    right: f64,
    subtitle_filter: Option<&str>,
) -> (Vec<String>, String) {
    let (graph, base) = two_speaker_graph_from("[0:v]", left, right);
    add_subtitles(graph, &base, subtitle_filter)
}
fn two_speaker_graph_from(input: &str, left: f64, right: f64) -> (Vec<String>, String) {
    (
        vec![
            format!("{input}setpts=PTS-STARTPTS,split=2[s0][s1]"),
            format!("[s0]{}[top]", panel_crop_filter(left)),
            format!("[s1]{}[bottom]", panel_crop_filter(right)),
            "[top][bottom]vstack=inputs=2[vstacked]".into(),
        ],
        "[vstacked]".into(),
    )
}
pub fn facecam_graph(
    (x, y, w, h): FacecamBox,
    subtitle_filter: Option<&str>,
) -> (Vec<String>, String) {
    let (graph, base) = facecam_graph_from("[0:v]", (x, y, w, h));
    add_subtitles(graph, &base, subtitle_filter)
}
fn facecam_graph_from(input: &str, (x, y, w, h): FacecamBox) -> (Vec<String>, String) {
    (
        vec![
            format!("{input}setpts=PTS-STARTPTS,split=2[fc0][fc1]"),
            format!("[fc0]crop={w}:{h}:{x}:{y},scale=1080:840,setsar=1[top]"),
            "[fc1]crop=w='min(ih*1080/1080,in_w)':h=ih:x='(in_w-out_w)/2':y=0,scale=1080:1080,setsar=1[bot]".into(),
            "[top][bot]vstack=inputs=2[v]".into(),
        ],
        "[v]".into(),
    )
}
fn manual_facecam_graph_from(
    input: &str,
    layout: FacecamLayout,
    width: u32,
    height: u32,
) -> (Vec<String>, String) {
    // Keep both heights even for 4:2:0 encoding, without changing the output size.
    let face_h = ((height as f64 * layout.ratio / 2.).round() as u32 * 2).clamp(2, height - 2);
    let panel = |label, out, crop: NormalizedCrop, h| {
        let NormalizedCrop { x, y, w, h: crop_h } = crop;
        format!("[{label}]crop=w='max(1,round((({x}+{w})*iw))-round({x}*iw))':h='max(1,round((({y}+{crop_h})*ih))-round({y}*ih))':x='round({x}*iw)':y='round({y}*ih)':exact=1,scale={width}:{h}:force_original_aspect_ratio=increase,crop={width}:{h},setsar=1[{out}]")
    };
    let order = if layout.swap {
        "[body][face]"
    } else {
        "[face][body]"
    };
    (
        vec![
            format!("{input}setpts=PTS-STARTPTS,split=2[face_src][body_src]"),
            panel("face_src", "face", layout.facecam, face_h),
            panel("body_src", "body", layout.content, height - face_h),
            format!("{order}vstack=inputs=2[reframed]"),
        ],
        "[reframed]".into(),
    )
}

pub fn motion_perspective_filter(segments: &[MotionSegment]) -> Option<String> {
    if segments.is_empty() {
        return None;
    }
    let ease = |u: &str, easing: MotionEasing| match easing {
        MotionEasing::Linear => u.to_owned(),
        MotionEasing::EaseInOut => format!("(({u})*({u})*(3-2*({u})))"),
    };
    let mut z_terms = Vec::with_capacity(segments.len());
    let mut hx_terms = Vec::new();
    for seg in segments {
        let (a, b) = seg.frame_bounds()?;
        let last = b.saturating_sub(1);
        let denom = (b - a).saturating_sub(1).max(1);
        let u = format!("((on-1-{a})/{denom})");
        let intensity = format!("{:.6}", seg.intensity);
        let (z, hx) = match seg.preset {
            MotionPreset::ZoomIn => {
                let e = ease(&u, seg.easing);
                (format!("(1+{intensity}*{e})"), None)
            }
            MotionPreset::ZoomOut => {
                let e = ease(&u, seg.easing);
                (format!("(1+{intensity}*(1-{e}))"), None)
            }
            MotionPreset::PunchIn => {
                let u_punch = format!("min(1,{u}/0.2)");
                let e = ease(&u_punch, seg.easing);
                (format!("(1+{intensity}*{e})"), None)
            }
            MotionPreset::PanLeft => {
                let e = ease(&u, seg.easing);
                (format!("(1+{intensity})"), Some(format!("(1-{e})")))
            }
            MotionPreset::PanRight => {
                let e = ease(&u, seg.easing);
                (format!("(1+{intensity})"), Some(e))
            }
        };
        z_terms.push((a, last, z));
        if let Some(hx) = hx {
            hx_terms.push((a, last, hx));
        }
    }
    let z_all = z_terms
        .into_iter()
        .rev()
        .fold("1".to_owned(), |acc, (a, last, expr)| {
            format!("if(between(on-1,{a},{last}),{expr},{acc})")
        });
    let hx_all = hx_terms
        .into_iter()
        .rev()
        .fold("0.5".to_owned(), |acc, (a, last, expr)| {
            format!("if(between(on-1,{a},{last}),{expr},{acc})")
        });
    let dx = format!("((1-({z_all}))*W*({hx_all}))");
    let dy = format!("((1-({z_all}))*H*0.5)");
    Some(format!(
        "fps=30:start_time=0,setsar=1,setpts=N/(30*TB),perspective=x0='{dx}':y0='{dy}':x1='W*({z_all})+{dx}':y1='{dy}':x2='{dx}':y2='H*({z_all})+{dy}':x3='W*({z_all})+{dx}':y3='H*({z_all})+{dy}':sense=destination:eval=frame:interpolation=linear"
    ))
}

pub fn chroma_key_filters(ck: &WatermarkChromaKey) -> Vec<String> {
    let hex = ck.color.trim_start_matches('#');
    let rgb = if hex.len() == 6 {
        u32::from_str_radix(hex, 16).unwrap_or(0x00ff00)
    } else {
        0x00ff00
    };
    let (r, g, b) = (
        (rgb >> 16) as f64,
        (rgb >> 8 & 255) as f64,
        (rgb & 255) as f64,
    );
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let opt = format!(
        "color=0x{rgb:06X}:similarity={:.3}:blend={:.3}",
        ck.similarity, ck.blend
    );
    if max == 0. || (max - min) / max < 0.15 {
        return vec![format!("colorkey={opt}")];
    }
    let mut filters = vec![format!("chromakey={opt}")];
    if g > r && g > b {
        filters.push("despill=type=green".into());
    } else if b > r && b > g {
        filters.push("despill=type=blue".into());
    }
    filters
}
pub fn watermark_chain(width: u32, wm: &Watermark, input: &str, output: &str) -> String {
    let w = ((width as f64 * wm.scale / 2.).round_ties_even() as u32)
        .saturating_mul(2)
        .max(2);
    let mut chain = Vec::new();
    if wm.is_video() {
        chain.push("setpts=PTS-STARTPTS".into());
    }
    // Scale before keying and hand overlay yuva420p: keying a full-size (e.g. 2560x1080) video
    // watermark and overlaying RGBA onto a yuv420p frame made renders ~9x slower.
    chain.push(format!("scale=w={w}:h=-2"));
    if let Some(ck) = wm.chroma_key.as_ref().filter(|c| c.enabled) {
        chain.extend(chroma_key_filters(ck));
    }
    chain.extend([
        "format=rgba".into(),
        format!("colorchannelmixer=aa={:.3}", wm.opacity),
        "format=yuva420p".into(),
    ]);
    format!("{input}{}{output}", chain.join(","))
}
pub fn watermark_overlay(label: &str, wm: &Watermark, wm_label: &str, output: &str) -> String {
    watermark_overlay_timed(label, wm, wm_label, output, "")
}
fn watermark_overlay_timed(
    label: &str,
    wm: &Watermark,
    wm_label: &str,
    output: &str,
    enable: &str,
) -> String {
    format!("{label}{wm_label}overlay=x='max(0,min(main_w-overlay_w,main_w*{:.4}-overlay_w/2))':y='max(0,min(main_h-overlay_h,main_h*{:.4}-overlay_h/2))':shortest=1:format=auto{enable}{output}",wm.x,wm.y)
}
pub fn with_watermarks(
    graph: Vec<String>,
    label: &str,
    width: u32,
    watermarks: &[Watermark],
    first_wm_input_idx: usize,
) -> (Vec<String>, String) {
    with_timed_watermarks(graph, label, width, watermarks, first_wm_input_idx, None)
}
fn with_timed_watermarks(
    mut graph: Vec<String>,
    label: &str,
    width: u32,
    watermarks: &[Watermark],
    first_wm_input_idx: usize,
    duration: Option<f64>,
) -> (Vec<String>, String) {
    let count = watermarks.len().min(WATERMARK_MAX_PER_JOB);
    let mut current = label.to_owned();
    for (i, wm) in watermarks.iter().take(count).enumerate() {
        let input = format!("[{}:v]", i + first_wm_input_idx);
        let wm_label = if count == 1 {
            "[wm]".into()
        } else {
            format!("[wm{i}]")
        };
        let output = if i + 1 == count {
            "[wmout]".into()
        } else {
            format!("[wmout{i}]")
        };
        if let Some(timing) = duration.and_then(|end| {
            wm.window
                .start(end)
                .map(|start| OverlayTiming { start, end })
        }) {
            let prepared = format!("[wmprepared{i}]");
            graph.push(watermark_chain(width, wm, &input, &prepared));
            graph.push(format!("{prepared}{}{wm_label}", timing.fade_in()));
            graph.push(watermark_overlay_timed(
                &current,
                wm,
                &wm_label,
                &output,
                &timing.enable(),
            ));
        } else {
            graph.push(watermark_chain(width, wm, &input, &wm_label));
            graph.push(watermark_overlay(&current, wm, &wm_label, &output));
        }
        current = output;
    }
    (graph, current)
}
pub fn with_source_watermark(
    mut graph: Vec<String>,
    label: &str,
    sw: &SourceWatermark,
    input_idx: usize,
) -> (Vec<String>, String) {
    let output = "[srcwmout]".to_owned();
    graph.push(format!(
        "{label}[{input_idx}:v]overlay=x='max(0,min(main_w-overlay_w,main_w*{:.4}-overlay_w/2))':y='max(0,min(main_h-overlay_h,main_h*{:.4}-overlay_h/2))':shortest=1:format=auto{output}",
        sw.x, sw.y
    ));
    (graph, output)
}
fn canonical_destination(path: &Path) -> Result<PathBuf> {
    let filename = path
        .file_name()
        .ok_or_else(|| anyhow!("invalid output path"))?;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    Ok(parent.canonicalize()?.join(filename))
}
fn escape_filter_option(path: &Path) -> String {
    // FFmpeg parses both the filter graph and then the filter's option list.
    let normalized = path.to_string_lossy().replace('\\', "/");
    let value = normalized.strip_prefix("//?/").unwrap_or(&normalized);
    let mut inner = String::new();
    for c in value.chars() {
        if matches!(c, ':' | '\'' | '\\' | ' ') {
            inner.push('\\');
        }
        inner.push(c);
    }
    let mut outer = String::new();
    for c in inner.chars() {
        if matches!(c, '[' | ']' | ';' | ',' | '\'' | '\\') {
            outer.push('\\');
        }
        outer.push(c);
    }
    outer
}
fn check_cancel(c: &CancellationToken) -> Result<()> {
    if c.is_cancelled() {
        bail!("job cancelled");
    }
    Ok(())
}
fn resolve_asset(root: &Path, name: &str) -> Option<PathBuf> {
    let normalized = name.replace('\\', "/");
    let relative = Path::new(&normalized);
    if normalized.contains(':')
        || relative
            .components()
            .any(|c| !matches!(c, Component::CurDir | Component::Normal(_)))
    {
        return None;
    }
    let root = root.canonicalize().ok()?;
    let path = root.join(relative).canonicalize().ok()?;
    (path.starts_with(&root) && path.is_file()).then_some(path)
}
fn usable_duration(duration: f64) -> bool {
    duration.is_finite() && duration > 0.
}

const SEPARATE_SEGMENT_GAP_SEC: f64 = 15.0;

fn primary_windows(cuts: &[MediaCutSegment], max_span: f64) -> Vec<(f64, f64)> {
    let mut windows: Vec<(f64, f64)> = Vec::new();
    for cut in cuts {
        match windows.last_mut() {
            Some((start, end))
                if cut.start_sec - *end <= SEPARATE_SEGMENT_GAP_SEC
                    && cut.end_sec - *start <= max_span =>
            {
                *end = cut.end_sec
            }
            _ => windows.push((cut.start_sec, cut.end_sec)),
        }
    }
    windows
}

fn primary_cut_inputs<'a>(
    video: &'a Path,
    cuts: &[MediaCutSegment],
    origin: f64,
    info: tools::MediaInfo,
    verified: Option<&VerifiedCoverage>,
    duration_tolerance: f64,
) -> Result<Vec<PrimaryCutInput<'a>>> {
    if let Some(cov) = verified {
        return cuts
            .iter()
            .map(|cut| {
                if !cov.covers_window((cut.start_sec, cut.end_sec)) {
                    bail!("primary cuts exceed source duration");
                }
                Ok(PrimaryCutInput {
                    video,
                    start: (cut.start_sec - cov.playback_origin_sec()).max(0.),
                    raw_span: (cut.end_sec - cut.start_sec).max(0.001),
                    frames: MediaCutSegment::frames(cut.start_sec, cut.end_sec),
                    has_audio: cov.has_audio && info.has_audio,
                    verified_slice: Some((cov.clone(), cut.start_sec, cut.end_sec)),
                })
            })
            .collect();
    }
    let end = origin + info.duration + duration_tolerance + 0.001;
    cuts.iter()
        .map(|cut| {
            if cut.start_sec < origin - 0.001 || cut.end_sec > end {
                bail!("primary cuts exceed source duration");
            }
            Ok(PrimaryCutInput {
                video,
                start: (cut.start_sec - origin).max(0.),
                raw_span: (cut.end_sec - cut.start_sec).max(0.001),
                frames: MediaCutSegment::frames(cut.start_sec, cut.end_sec),
                has_audio: info.has_audio,
                verified_slice: None,
            })
        })
        .collect()
}

impl Pipeline {
    async fn watermark_input(
        &self,
        wm: &Watermark,
        p: &Path,
        duration: f64,
        editor_clock: bool,
        cancel: &CancellationToken,
    ) -> Result<Vec<std::ffi::OsString>> {
        let mut args = Vec::new();
        let wm_dur = if editor_clock {
            format!("{:.6}", duration + 0.1)
        } else {
            format!("{duration:.3}")
        };
        if wm.is_video() {
            if p.extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("webm"))
                || wm
                    .mime_type
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case("video/webm"))
            {
                let output = tools::run(
                    Command::new(&self.config.tools.ffprobe)
                        .args([
                            "-v",
                            "error",
                            "-select_streams",
                            "v:0",
                            "-show_entries",
                            "stream=codec_name",
                            "-of",
                            "default=nw=1:nk=1",
                        ])
                        .arg(p),
                    Duration::from_secs(10),
                    cancel,
                )
                .await;
                check_cancel(cancel)?;
                if let Ok(output) = output {
                    let name = String::from_utf8_lossy(&output.stdout);
                    match name.trim() {
                        "vp9" => args.extend(["-c:v".into(), "libvpx-vp9".into()]),
                        "vp8" => args.extend(["-c:v".into(), "libvpx".into()]),
                        _ => {}
                    }
                }
            }
            args.extend([
                "-stream_loop".into(),
                "-1".into(),
                "-t".into(),
                wm_dur.into(),
                "-an".into(),
            ]);
        } else {
            args.extend(["-loop".into(), "1".into()]);
            if editor_clock {
                args.extend(["-framerate".into(), "30".into()]);
            }
            args.extend(["-t".into(), wm_dur.into()]);
        }
        args.extend(["-i".into(), p.as_os_str().to_owned()]);
        Ok(args)
    }
    pub async fn render_one(
        &self,
        video: &Path,
        moment: &Moment,
        cues: &[TranscriptCue],
        out: &Path,
        options: &RenderOptions,
        cancel: &CancellationToken,
    ) -> Result<()> {
        self.render_window(
            video,
            None,
            moment,
            cues,
            out,
            options,
            None,
            None,
            None,
            EngagementOverlays::default(),
            cancel,
        )
        .await
        .map(|_| ())
    }

    fn build_primary_stitch_command(
        &self,
        segments: &[PrimaryCutInput<'_>],
        preview_canvas: Option<(u32, u32)>,
    ) -> Result<(Command, u64, bool)> {
        let mut cmd = tools::ffmpeg_threaded(&self.config.tools.ffmpeg, self.config.filter_threads);
        let any_verified = segments.iter().any(|s| s.verified_slice.is_some());
        if any_verified {
            cmd.arg("-copyts");
        }
        let scale_tail = preview_canvas
            .map(|(tw, th)| format!(",scale={tw}:{th},format=yuv420p,setsar=1"))
            .unwrap_or_default();
        let mut filters = Vec::new();
        let mut inputs = String::new();
        let mut total_frames = 0;
        let has_audio = segments.iter().any(|segment| segment.has_audio);
        for (i, segment) in segments.iter().enumerate() {
            let PrimaryCutInput {
                video,
                start,
                raw_span,
                frames,
                has_audio: segment_has_audio,
                ref verified_slice,
            } = *segment;
            if let Some((cov, cut_start, cut_end)) = verified_slice {
                let s_pts = cov
                    .source_sec_to_file_pts_ceil(*cut_start)
                    .context("invalid primary cut start")?;
                let e_pts = cov
                    .source_sec_to_file_pts_ceil(*cut_end)
                    .context("invalid primary cut end")?;
                let (preroll, read_span) = cov.preroll_seek_and_span(*cut_start, *cut_end);
                if let Some(preroll) = preroll {
                    cmd.args(["-ss", &format!("{preroll:.6}")]);
                }
                cmd.args(["-t", &format!("{read_span:.6}"), "-i"])
                    .arg(video);
                filters.push(format!(
                    "[{i}:v:0]trim=start_pts={s_pts}:end_pts={e_pts},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=0.2,fps=30:start_time=0,trim=end_frame={frames},setpts=PTS-STARTPTS{scale_tail}[v{i}]"
                ));
                inputs.push_str(&format!("[v{i}]"));
                if has_audio {
                    let samples = frames * 1470;
                    filters.push(if segment_has_audio {
                        let (a_start, a_end) = cov.audio_trim_bounds(*cut_start, *cut_end);
                        format!("[{i}:a:0]atrim=start={a_start:.6}:end={a_end:.6},asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo,apad=whole_len={samples},atrim=end_sample={samples}[a{i}]")
                    } else {
                        format!("anullsrc=r=44100:cl=stereo,atrim=end_sample={samples}[a{i}]")
                    });
                    inputs.push_str(&format!("[a{i}]"));
                }
            } else if any_verified {
                let preroll = (start - 2.0).max(0.0);
                let read_span = (start - preroll) + raw_span + 1.0;
                if preroll > 0.05 {
                    cmd.args(["-ss", &format!("{preroll:.6}")]);
                }
                cmd.args(["-t", &format!("{read_span:.6}"), "-i"])
                    .arg(video);
                let end_rel = start + raw_span;
                filters.push(format!(
                    "[{i}:v:0]trim=start={start:.6}:end={end_rel:.6},setpts=PTS-STARTPTS,fps=30:start_time=0,tpad=stop_mode=clone:stop_duration=0.2,trim=end_frame={frames},setpts=PTS-STARTPTS{scale_tail}[v{i}]"
                ));
                inputs.push_str(&format!("[v{i}]"));
                if has_audio {
                    let samples = frames * 1470;
                    filters.push(if segment_has_audio {
                        format!("[{i}:a:0]atrim=start={start:.6}:end={end_rel:.6},asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo,apad=whole_len={samples},atrim=end_sample={samples}[a{i}]")
                    } else {
                        format!("anullsrc=r=44100:cl=stereo,atrim=end_sample={samples}[a{i}]")
                    });
                    inputs.push_str(&format!("[a{i}]"));
                }
            } else {
                cmd.args([
                    "-ss",
                    &format!("{start:.6}"),
                    "-t",
                    &format!("{raw_span:.6}"),
                    "-i",
                ])
                .arg(video);
                filters.push(format!(
                    "[{i}:v:0]trim=duration={raw_span:.6},setpts=PTS-STARTPTS,fps=30:start_time=0,tpad=stop_mode=clone:stop_duration=0.2,trim=end_frame={frames},setpts=PTS-STARTPTS{scale_tail}[v{i}]"
                ));
                inputs.push_str(&format!("[v{i}]"));
                if has_audio {
                    let samples = frames * 1470;
                    filters.push(if segment_has_audio {
                        format!("[{i}:a:0]aresample=44100,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,atrim=duration={raw_span:.6},apad=whole_len={samples},atrim=end_sample={samples}[a{i}]")
                    } else {
                        format!("anullsrc=r=44100:cl=stereo,atrim=end_sample={samples}[a{i}]")
                    });
                    inputs.push_str(&format!("[a{i}]"));
                }
            }
            total_frames += frames;
        }
        let audio = usize::from(has_audio);
        let output = if has_audio { "[v][a]" } else { "[v]" };
        filters.push(format!(
            "{inputs}concat=n={}:v=1:a={audio}{output}",
            segments.len()
        ));
        cmd.args(["-filter_complex", &filters.join(";"), "-map", "[v]"]);
        Ok((cmd, total_frames, has_audio))
    }

    async fn stitch_primary_segments(
        &self,
        segments: &[PrimaryCutInput<'_>],
        out: &Path,
        cancel: &CancellationToken,
    ) -> Result<f64> {
        let (mut cmd, total_frames, has_audio) =
            self.build_primary_stitch_command(segments, None)?;
        tools::video_encoder_intermediate(&mut cmd);
        if has_audio {
            cmd.args([
                "-map",
                "[a]",
                "-c:a",
                "pcm_s16le",
                "-ar",
                "44100",
                "-ac",
                "2",
            ]);
        }
        tools::run(cmd.arg(out), self.config.render_timeout, cancel).await?;
        Ok(total_frames as f64 / 30.)
    }

    async fn stitch_editor_preview_segments(
        &self,
        segments: &[PrimaryCutInput<'_>],
        canvas: (u32, u32),
        out: &Path,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<tools::MediaInfo> {
        let (mut cmd, _, has_audio) = self.build_primary_stitch_command(segments, Some(canvas))?;
        cmd.args(EDITOR_PREVIEW_VIDEO);
        if has_audio {
            cmd.args(["-map", "[a]", "-c:a", "aac", "-b:a", "128k"]);
        }
        cmd.args([
            "-avoid_negative_ts",
            "make_zero",
            "-movflags",
            "+faststart",
            "-sn",
            "-f",
            "mp4",
        ])
        .arg(out);
        tools::run(&mut cmd, timeout, cancel).await?;
        let info = tools::probe_media_cancel(&self.config.tools.ffprobe, out, cancel).await?;
        if info.duration <= 0.
            || info.width == 0
            || info.height == 0
            || info.width % 2 != 0
            || info.height % 2 != 0
            || info.width > 1280
            || info.height > 720
        {
            bail!("Output editor sumber tidak valid untuk browser");
        }
        self.check_preview_starts(out, info.has_audio, cancel)
            .await?;
        Ok(info)
    }
}

struct RenderWindowResult {
    facebox: Option<FacecamBox>,
    frame_count: u64,
    analysis: EditorCompositionAnalysis,
}

impl Pipeline {
    #[allow(clippy::too_many_arguments)]
    async fn render_window(
        &self,
        video: &Path,
        primary_verified: Option<&VerifiedCoverage>,
        moment: &Moment,
        cues: &[TranscriptCue],
        out: &Path,
        options: &RenderOptions,
        cluster_inputs: Option<&[PrimaryCutInput<'_>]>,
        cached: Option<FacecamBox>,
        hook_cover: Option<&Path>,
        overlays: EngagementOverlays<'_>,
        cancel: &CancellationToken,
    ) -> Result<RenderWindowResult> {
        check_cancel(cancel)?;
        if moment.start < 0. || !usable_duration(moment.end - moment.start) {
            bail!("invalid clip range");
        }
        let mut video = video.canonicalize()?;
        let out = canonical_destination(out)?;
        let work = self.workdir("render-")?;
        let abs_start = moment.start + options.timeline_offset;
        let abs_end = moment.end + options.timeline_offset;
        let is_comp_prep = options.composition_prep.is_some();
        let editor_clock = options.editor_timeline_version == Some(1) || is_comp_prep;
        let edl_cuts = MediaCutSegment::effective_cuts(
            abs_start,
            abs_end,
            options.primary_segments.as_deref(),
        );
        let mut stitched_moment = None;
        let mut stitched_cues = None;
        let mut stitched_frames = None;
        if let Some(cuts) = options.primary_segments.as_deref() {
            if !MediaCutSegment::valid_for(cuts, None)
                || (primary_verified.is_none()
                    && cuts[0].start_sec < options.timeline_offset - 0.001)
            {
                bail!("invalid primary cuts");
            }
            if cluster_inputs.is_some()
                || cuts.len() > 1
                || (cuts[0].start_sec, cuts[0].end_sec) != (abs_start, abs_end)
            {
                let local;
                let inputs = if let Some(inputs) = cluster_inputs {
                    inputs
                } else {
                    let info =
                        tools::probe_media_cancel(&self.config.tools.ffprobe, &video, cancel)
                            .await?;
                    let tolerance = if options.timeline_offset > 0. {
                        0.1
                    } else {
                        0.
                    };
                    local = primary_cut_inputs(
                        &video,
                        cuts,
                        options.timeline_offset,
                        info,
                        primary_verified,
                        tolerance,
                    )?;
                    &local
                };
                let frames: u64 = inputs.iter().map(|i| i.frames).sum();
                let absolute: Vec<_> = cuts
                    .iter()
                    .map(|cut| (cut.start_sec, cut.end_sec))
                    .collect();
                let path = work.path().join("primary_cut.mov");
                let duration = self.stitch_primary_segments(inputs, &path, cancel).await?;
                video = path;
                stitched_frames = Some(frames);
                stitched_moment = Some(Moment {
                    start: 0.,
                    end: duration,
                    ..moment.clone()
                });
                stitched_cues = Some(subtitles::clip_caption_cues_segments(cues, &absolute));
            }
        }
        let canonical_single = stitched_moment.is_none() && editor_clock;
        let raw_span = moment.end - moment.start;
        let single_frames = MediaCutSegment::frames(abs_start, abs_end);
        if canonical_single && (raw_span < 0.2 - 1e-9 || single_frames < EDITOR_MIN_SEGMENT_FRAMES)
        {
            bail!("invalid primary cuts");
        }
        let verified_single = if stitched_moment.is_none() {
            if let Some(cov) = primary_verified {
                let eff_abs_end = if !editor_clock
                    && cov.kind == CoverageKind::FullPlaybackZero
                    && abs_end > cov.covered_end_sec
                {
                    cov.covered_end_sec
                } else {
                    abs_end
                };
                if !usable_duration(eff_abs_end - abs_start)
                    || !cov.covers_window((abs_start, eff_abs_end))
                {
                    bail!("invalid clip range");
                }
                let s_pts = cov
                    .source_sec_to_file_pts_ceil(abs_start)
                    .context("invalid clip range")?;
                let e_pts = cov
                    .source_sec_to_file_pts_ceil(eff_abs_end)
                    .context("invalid clip range")?;
                let (a_start, a_end) = cov.audio_trim_bounds(abs_start, eff_abs_end);
                let (preroll, read_span) = cov.preroll_seek_and_span(abs_start, eff_abs_end);
                Some((s_pts, e_pts, a_start, a_end, preroll, read_span))
            } else {
                None
            }
        } else {
            None
        };
        let target_frames = stitched_frames.unwrap_or(single_frames);
        let target_samples = target_frames * 1470;
        if !is_comp_prep {
            if let Some(motion) = options.motion_segments.as_deref() {
                MotionSegment::validate_list(motion, target_frames)?;
            }
            if let Some(edits) = options.caption_cue_edits.as_deref() {
                if let Some(src) = options.editor_caption_source.as_ref() {
                    src.validate_edits(edits, None)?;
                    if options.captions && !edits.is_empty() && !src.covers_edl(&edl_cuts) {
                        bail!("caption_source_incomplete");
                    }
                } else if options.captions && !edits.is_empty() {
                    bail!("caption_source_incomplete");
                }
            }
        }
        let moment = stitched_moment.as_ref().unwrap_or(moment);
        let (w, h) = options.aspect_ratio.output_size();
        let portrait = options.aspect_ratio == AspectRatio::Portrait;
        let landscape = options.aspect_ratio == AspectRatio::Landscape;
        let facecam_layout = options.facecam_layout;
        if facecam_layout.is_some_and(|layout| !layout.is_valid()) {
            bail!("invalid normalized facecamLayout");
        }
        let split = options
            .split_screen
            .as_deref()
            .filter(|_| portrait && facecam_layout.is_none());
        let panels = split.filter(|s| s.config.three_panel()).and_then(|s| {
            if let Some([top, bottom]) = options.panel_images.as_ref() {
                return Some([top.as_path(), bottom.as_path()]);
            }
            let (top_id, bottom_id) = s.config.three_panel_default_ids();
            Some([
                s.clips.get(top_id?)?.path.as_path(),
                s.clips.get(bottom_id?)?.path.as_path(),
            ])
        });
        if split.is_some_and(|s| s.config.three_panel()) && panels.is_none() {
            bail!("three-panel layout requires two images");
        }
        let duration = if editor_clock {
            target_frames as f64 / 30.
        } else if split.is_some() || options.exact_range || stitched_moment.is_some() {
            moment.end - moment.start
        } else {
            (moment.end - moment.start).max(0.5)
        };
        let hook_path = work.path().join("live-hook.png");
        let badge_path = work.path().join("micro-prompt.png");
        let hook_end = (!is_comp_prep)
            .then(|| overlays.hook.map(|hook| hook.end(duration)))
            .flatten();
        let badge_timing = (!is_comp_prep)
            .then(|| {
                overlays
                    .badge
                    .and_then(|_| BADGE_WINDOW.start(duration))
                    .map(|start| OverlayTiming {
                        start,
                        end: duration,
                    })
            })
            .flatten();
        if hook_end.is_some() || badge_timing.is_some() {
            let fonts = self.config.font_dir.clone().unwrap_or_default();
            let hook = overlays
                .hook
                .map(|hook| (hook.text.to_owned(), hook.template, hook_path.clone()));
            let badge = overlays
                .badge
                .map(|text| (text.to_owned(), badge_path.clone()));
            tokio::task::spawn_blocking(move || -> Result<()> {
                if let Some((text, template, path)) = hook {
                    hook_thumbnail::render_live_banner(&text, w, h, &fonts, template, &path)?;
                }
                if let Some((text, path)) = badge {
                    hook_thumbnail::render_micro_prompt(&text, w, h, &path)?;
                }
                Ok(())
            })
            .await??;
            check_cancel(cancel)?;
        }
        let banner_h = if hook_end.is_some() {
            image::image_dimensions(&hook_path)?.1
        } else {
            0
        };
        let layout = split
            .filter(|_| panels.is_none())
            .map(|split| split_screen::split_panel_dims_for(&split.config));
        let style = subtitles::with_split_seam(
            options.caption_style.as_ref(),
            layout.map(|l| l.seam_y_frac),
        );
        let two = facecam_layout.is_none() && split.is_none() && portrait && options.two_speakers;
        let ass_content = if is_comp_prep || !options.captions {
            None
        } else if let Some(src) = options
            .editor_caption_source
            .as_ref()
            .filter(|src| src.covers_edl(&edl_cuts))
        {
            let parts = subtitles::resolve_editor_caption_parts(
                src,
                options.caption_cue_edits.as_deref(),
                &edl_cuts,
            )?;
            (!parts.is_empty()).then(|| {
                subtitles::ass_text_for_editor_plan(
                    &parts,
                    w,
                    h,
                    two,
                    style.as_ref(),
                    badge_timing.map(|timing| timing.start),
                )
            })
        } else {
            let clip_cues = stitched_cues
                .clone()
                .unwrap_or_else(|| subtitles::clip_caption_cues(cues, abs_start, abs_end));
            (!clip_cues.is_empty()).then(|| {
                subtitles::ass_text_avoiding_badge(
                    &clip_cues,
                    w,
                    h,
                    two,
                    style.as_ref(),
                    badge_timing.map(|timing| timing.start),
                )
            })
        };
        let subtitle = if let Some(ass) = ass_content {
            fs::write(work.path().join("caption.ass"), ass)?;
            let fonts = self
                .config
                .font_dir
                .as_ref()
                .map(|p| p.canonicalize().unwrap_or_else(|_| p.clone()));
            Some(match fonts {
                Some(fonts) => format!(
                    "subtitles=caption.ass:fontsdir={}",
                    escape_filter_option(&fonts)
                ),
                None => "subtitles=caption.ass".into(),
            })
        } else {
            None
        };
        let mut broll = None;
        let mut resolved_split_timeline = None;
        if let (Some(split), Some(layout)) = (split, layout) {
            let path = work.path().join("broll_track.mp4");
            let vol = split.config.secondary_volume.clamp(0., 1.);
            if let Some(parts) = options.split_parts.as_deref().filter(|p| !p.is_empty()) {
                let cut_frames: Vec<u64> = options
                    .primary_segments
                    .as_deref()
                    .filter(|c| !c.is_empty())
                    .map_or_else(
                        || vec![MediaCutSegment::frames(moment.start, moment.end)],
                        |cuts| {
                            cuts.iter()
                                .map(|c| MediaCutSegment::frames(c.start_sec, c.end_sec))
                                .collect()
                        },
                    );
                split_screen::render_broll_parts_track(
                    parts,
                    &cut_frames,
                    &split.catalog,
                    &split.clips,
                    layout.secondary_w,
                    layout.secondary_h,
                    split.config.secondary_fit,
                    vol > 0.001,
                    &path,
                    &self.config.tools,
                    self.config.filter_threads,
                    self.config.render_timeout,
                    cancel,
                )
                .await?;
            } else {
                let match_start = if stitched_moment.is_some() {
                    0.
                } else {
                    abs_start
                };
                let locked_split = options
                    .composition_analysis
                    .as_ref()
                    .and_then(|a| a.split_timeline.as_deref())
                    .or(options.split_timeline.as_deref())
                    .or(options.resolved_split_timeline.as_deref());
                let segments = self
                    .split_timeline(
                        split,
                        (match_start, match_start + duration),
                        stitched_cues.as_deref().unwrap_or(cues),
                        locked_split,
                        cancel,
                    )
                    .await?;
                resolved_split_timeline = Some(segments.clone());
                split_screen::render_broll_track(
                    &segments,
                    &split.clips,
                    layout.secondary_w,
                    layout.secondary_h,
                    split.config.secondary_fit,
                    duration,
                    split.config.sync_offset(),
                    split.config.loop_secondary_active(),
                    vol > 0.001,
                    &path,
                    &self.config.tools,
                    self.config.filter_threads,
                    self.config.render_timeout,
                    cancel,
                )
                .await?;
            }
            broll = Some((path, vol));
        }
        let mut timed_panel_paths: Option<[PathBuf; 2]> = None;
        if let (Some(split), Some(per_cut_pairs)) = (
            split.filter(|s| s.config.three_panel()),
            options
                .panel_part_images
                .as_deref()
                .filter(|p| !p.is_empty()),
        ) {
            let cut_frames: Vec<u64> = options
                .primary_segments
                .as_deref()
                .filter(|c| !c.is_empty())
                .map_or_else(
                    || vec![MediaCutSegment::frames(moment.start, moment.end)],
                    |cuts| {
                        cuts.iter()
                            .map(|c| MediaCutSegment::frames(c.start_sec, c.end_sec))
                            .collect()
                    },
                );
            let coalesce_runs = |side: usize| -> Vec<(PathBuf, u64)> {
                let mut runs: Vec<(PathBuf, u64)> = Vec::new();
                for (pair, &frames) in per_cut_pairs.iter().zip(cut_frames.iter()) {
                    if let Some(last) = runs.last_mut().filter(|(p, _)| *p == pair[side]) {
                        last.1 += frames;
                    } else {
                        runs.push((pair[side].clone(), frames));
                    }
                }
                runs
            };
            let (top_h, _center_h, bottom_h) =
                split_screen::three_panel_dims(split.config.top_pct, split.config.bottom_pct);
            let (top_fit, _center_fit, bottom_fit) = split.config.three_panel_fits();
            let (top_frame, bottom_frame) = split.config.three_panel_frames();
            let top_track = work.path().join("panel_top_track.mp4");
            let bottom_track = work.path().join("panel_bottom_track.mp4");
            split_screen::render_three_panel_banner_track(
                &coalesce_runs(0),
                1080,
                top_h,
                top_fit,
                top_frame,
                &top_track,
                &self.config.tools,
                self.config.filter_threads,
                self.config.render_timeout,
                cancel,
            )
            .await?;
            split_screen::render_three_panel_banner_track(
                &coalesce_runs(1),
                1080,
                bottom_h,
                bottom_fit,
                bottom_frame,
                &bottom_track,
                &self.config.tools,
                self.config.filter_threads,
                self.config.render_timeout,
                cancel,
            )
            .await?;
            timed_panel_paths = Some([top_track, bottom_track]);
        }
        let timed_panels = timed_panel_paths.is_some();
        let active_panels = timed_panel_paths
            .as_ref()
            .map(|[a, b]| [a.as_path(), b.as_path()])
            .or(panels);
        let require_facecam =
            facecam_layout.is_none() && split.is_none() && portrait && options.facecam && !two;
        let (facebox, centers, segments) = if let Some(locked) = &options.composition_analysis {
            (
                locked.facecam_box,
                locked.two_speaker_centers,
                locked.speaker_segments.clone(),
            )
        } else {
            let faces = self.faces.clone();
            let src = video.clone();
            let (start, end) = (moment.start, moment.end);
            let reframe = options.reframe;
            tokio::task::spawn_blocking(move || {
                let facebox = if require_facecam {
                    match faces.detect_facecam_box(&src, start, end, cached) {
                        Ok(Some(box_ @ (_, _, w, h))) if w > 0 && h > 0 => {
                            log::debug!("Facecam selected for {start:.2}..{end:.2}s: {box_:?}");
                            Some(box_)
                        }
                        Ok(_) => None,
                        Err(err) => {
                            log::warn!(
                                "Facecam detection failed for {} ({start:.2}..{end:.2}s): {err:#}",
                                src.display()
                            );
                            None
                        }
                    }
                } else {
                    None
                };
                let centers = if two {
                    faces.detect_two_speakers(&src, start, end).ok().flatten()
                } else {
                    None
                };
                let segments = if facecam_layout.is_none()
                    && !two
                    && facebox.is_none()
                    && !landscape
                    && reframe == ReframeMode::FaceTracking
                {
                    faces
                        .track_active_speaker(&src, start, end)
                        .unwrap_or_default()
                } else {
                    vec![]
                };
                (facebox, centers, segments)
            })
            .await?
        };
        let primary_framing = |reframe| PrimaryPanelFraming {
            reframe,
            free_crop: options.free_crop.as_ref(),
            speakers: &segments,
        };
        if let (Some(dest), Some(split)) = (hook_cover.filter(|_| !is_comp_prep), split) {
            let inputs = panels
                .map(|[top, bottom]| ((top, 0., true), Some(bottom)))
                .or_else(|| {
                    broll
                        .as_ref()
                        .map(|(path, _)| ((path.as_path(), 0., false), None))
                });
            if let Some((secondary, bottom)) = inputs {
                let result = split_screen::extract_split_cover_frame(
                    &self.config.tools.ffmpeg,
                    (&video, moment.start),
                    secondary,
                    bottom,
                    &split.config,
                    primary_framing(options.reframe),
                    None,
                    dest,
                    cancel,
                )
                .await;
                if bottom.is_some() {
                    result?;
                } else if result.is_err() {
                    let _ = fs::remove_file(dest);
                }
                check_cancel(cancel)?;
            }
        }
        let analysis = EditorCompositionAnalysis {
            facecam_box: facebox,
            two_speaker_centers: centers,
            speaker_segments: segments.clone(),
            split_timeline: resolved_split_timeline,
        };
        let clean_reframe_graph = |reframe, norm_single: bool, use_verified_pts: bool| {
            let mut prefix = Vec::new();
            let v_slice = use_verified_pts.then_some(verified_single).flatten();
            let (in_v, in_v0) = if let Some((s_pts, e_pts, ..)) = v_slice {
                if norm_single {
                    prefix.push(format!(
                        "[0:v:0]trim=start_pts={s_pts}:end_pts={e_pts},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=0.2,fps=30:start_time=0,trim=end_frame={single_frames},setpts=PTS-STARTPTS[v0_norm]"
                    ));
                } else {
                    prefix.push(format!(
                        "[0:v:0]trim=start_pts={s_pts}:end_pts={e_pts},setpts=PTS-STARTPTS[v0_norm]"
                    ));
                }
                ("[v0_norm]", "[v0_norm]")
            } else if norm_single {
                prefix.push(format!(
                    "[0:v:0]trim=duration={raw_span:.6},setpts=PTS-STARTPTS,fps=30:start_time=0,tpad=stop_mode=clone:stop_duration=0.2,trim=end_frame={single_frames},setpts=PTS-STARTPTS[v0_norm]"
                ));
                ("[v0_norm]", "[v0_norm]")
            } else {
                ("[0:v]", "[0:v:0]")
            };
            if let Some(layout) = facecam_layout {
                let (g, base) = manual_facecam_graph_from(in_v, layout, w, h);
                prefix.extend(g);
                (prefix, base, None)
            } else if let Some(split) = split.filter(|_| active_panels.is_some()) {
                if timed_panels {
                    prefix.extend(split_screen::three_panel_graph_from_timed(
                        in_v,
                        &split.config,
                        primary_framing(reframe),
                    ));
                } else {
                    prefix.extend(split_screen::three_panel_graph_from(
                        in_v,
                        &split.config,
                        primary_framing(reframe),
                    ));
                }
                (prefix, "[stacked]".into(), None)
            } else if let (Some(split), Some(layout)) = (split, layout) {
                let sec_tail = if editor_clock {
                    format!(
                        ",tpad=stop_mode=clone:stop_duration=0.2,trim=end_frame={target_frames},setpts=PTS-STARTPTS"
                    )
                } else {
                    String::new()
                };
                prefix.push(format!("{in_v0}setpts=PTS-STARTPTS,fps=30[src]"));
                prefix.extend(primary_framing(reframe).graph(
                    "[src]",
                    layout.primary_w,
                    layout.primary_h,
                    split.config.primary_fit,
                    "[primary]",
                ));
                prefix.extend([
                    format!("[1:v:0]setpts=PTS-STARTPTS,fps=30{sec_tail}[secondary]"),
                    split_screen::stack_panels(layout),
                ]);
                (prefix, "[stacked]".into(), None)
            } else if two {
                let (left, right) = centers.unwrap_or((0.25, 0.75));
                let (g, base) = two_speaker_graph_from(in_v, left, right);
                prefix.extend(g);
                (prefix, base, None)
            } else if let Some(b) = facebox {
                let (g, base) = facecam_graph_from(in_v, b);
                prefix.extend(g);
                (prefix, base, None)
            } else if let Some(layers) = layered_crop_for(reframe, options.free_crop.as_ref()) {
                prefix.push(format!("{in_v}setpts=PTS-STARTPTS[fc_src]"));
                prefix.extend(layered_free_crop_graph(
                    "[fc_src]", layers, w, h, "[base]", "fc_",
                ));
                (prefix, "[base]".into(), None)
            } else {
                let vf = if reframe == ReframeMode::FreeCrop {
                    free_crop_filter(
                        options
                            .free_crop
                            .as_ref()
                            .and_then(FreeCrop::legacy)
                            .unwrap_or_default(),
                        w,
                        h,
                    )
                } else if landscape || reframe == ReframeMode::BlurredFill {
                    blurred_fill(w, h)
                } else if reframe == ReframeMode::BlackBars {
                    black_bars(w, h)
                } else if reframe == ReframeMode::CenterCrop {
                    center_crop(w, h)
                } else {
                    format!("{},setsar=1", cut_crop_filter(&segments, w, h))
                };
                let vf = standard_video_filter(&vf, None);
                prefix.push(format!("{in_v}{vf}[base]"));
                (
                    prefix,
                    "[base]".into(),
                    (!norm_single && v_slice.is_none()).then_some(vf),
                )
            }
        };
        if let Some(dest) = hook_cover.filter(|_| split.is_none() && !is_comp_prep) {
            let cover_reframe = if options.reframe == ReframeMode::FreeCrop
                && layered_crop_for(options.reframe, options.free_crop.as_ref()).is_none()
            {
                ReframeMode::CenterCrop
            } else {
                options.reframe
            };
            let (graph, base, simple) = clean_reframe_graph(cover_reframe, false, false);
            let complex = graph.join(";");
            let filter_args = match simple.as_deref() {
                Some(vf) => ["-vf", vf, "-map", "0:v:0"],
                None => ["-filter_complex", &complex, "-map", &base],
            };
            // Only face tracking populates segments. Multiple segments need clip-relative time.
            if hook_thumbnail::cover_frame_filtered(
                &self.config.tools.ffmpeg,
                &video,
                (moment.start, duration),
                &filter_args,
                segments.len() > 1,
                dest,
                cancel,
            )
            .await
            .is_err()
            {
                // A missing cover falls back to source extraction in add_hook.
                let _ = fs::remove_file(dest);
            }
            check_cancel(cancel)?;
        }
        let (mut graph, mut base, mut simple) =
            clean_reframe_graph(options.reframe, canonical_single, true);
        if let Some(prep) = &options.composition_prep {
            let short = f64::from(prep.max_width.unwrap_or(540).clamp(180, 1080));
            let scale = (short / f64::from(w.min(h))).min(1.0);
            let pw = ((f64::from(w) * scale / 2.).round() as u32 * 2).max(2);
            let ph = ((f64::from(h) * scale / 2.).round() as u32 * 2).max(2);
            graph.push(format!(
                "{base}fps=30:start_time=0,scale={pw}:{ph},setsar=1,setpts=N/(30*TB)[compout]"
            ));
            base = "[compout]".into();
            simple = None;
        } else {
            if let Some(mf) = options
                .motion_segments
                .as_deref()
                .and_then(motion_perspective_filter)
            {
                graph.push(format!("{base}{mf}[motion]"));
                base = "[motion]".into();
                simple = None;
            }
            if let Some(sub) = subtitle.as_deref() {
                if let Some(vf) = simple.as_mut() {
                    vf.push(',');
                    vf.push_str(sub);
                }
                graph.push(format!("{base}{sub}[vout]"));
                base = "[vout]".into();
            }
        }
        let has_audio = if verified_single.is_some()
            || editor_clock
            || options.normalize_audio
            || broll.is_some()
        {
            !tools::run(
                Command::new(&self.config.tools.ffprobe)
                    .args([
                        "-v",
                        "error",
                        "-select_streams",
                        "a:0",
                        "-show_entries",
                        "stream=index",
                        "-of",
                        "csv=p=0",
                    ])
                    .arg(&video),
                Duration::from_secs(20),
                cancel,
            )
            .await?
            .stdout
            .is_empty()
        } else {
            false
        };
        let loudnorm = options.normalize_audio && has_audio && !is_comp_prep;
        let mix_vol = broll
            .as_ref()
            .map(|(_, vol)| *vol)
            .filter(|vol| *vol > 0.001);
        let mut layers = Vec::new();
        let mut wm_args = Vec::new();
        if !is_comp_prep {
            for (wm, path) in options.watermarks.iter().take(WATERMARK_MAX_PER_JOB) {
                if wm
                    .window
                    .start(duration)
                    .is_some_and(|start| start >= duration)
                {
                    continue;
                }
                let path = path.canonicalize().unwrap_or_else(|_| path.clone());
                wm_args.extend(
                    self.watermark_input(wm, &path, duration, editor_clock, cancel)
                        .await?,
                );
                layers.push(wm.clone());
            }
        }
        let src_wm = if is_comp_prep {
            None
        } else if let Some((sw, path)) = options.source_watermark.as_ref() {
            let path = path.canonicalize().unwrap_or_else(|_| path.clone());
            if path.is_file() {
                let sw_dur = if editor_clock {
                    duration + 0.1
                } else {
                    duration
                };
                wm_args.extend([
                    std::ffi::OsString::from("-loop"),
                    std::ffi::OsString::from("1"),
                    std::ffi::OsString::from("-framerate"),
                    std::ffi::OsString::from("30"),
                    std::ffi::OsString::from("-t"),
                    std::ffi::OsString::from(format!("{sw_dur:.6}")),
                    std::ffi::OsString::from("-i"),
                    path.into_os_string(),
                ]);
                Some(sw.clone())
            } else {
                None
            }
        } else {
            None
        };
        let has_overlays = !layers.is_empty() || src_wm.is_some();
        let tmp = tempfile::Builder::new()
            .prefix(".clip-")
            .suffix(".mp4")
            .tempfile_in(out.parent().unwrap())?;
        let input_span = if canonical_single { raw_span } else { duration };
        let build = |with_marks: bool| {
            let mut cmd =
                tools::ffmpeg_threaded(&self.config.tools.ffmpeg, self.config.filter_threads);
            cmd.current_dir(work.path());
            if let Some((_, _, _, _, preroll, read_span)) = verified_single {
                cmd.arg("-copyts");
                if let Some(preroll) = preroll {
                    cmd.args(["-ss", &format!("{preroll:.6}")]);
                }
                cmd.args(["-t", &format!("{read_span:.6}"), "-i"])
                    .arg(&video);
            } else {
                let seek_fmt = if editor_clock {
                    format!("{:.6}", moment.start)
                } else {
                    format!("{:.3}", moment.start)
                };
                let span_fmt = if editor_clock {
                    format!("{input_span:.6}")
                } else {
                    format!("{duration:.3}")
                };
                cmd.args(["-ss", &seek_fmt, "-t", &span_fmt, "-i"])
                    .arg(&video);
            }
            if let Some(paths) = active_panels {
                for path in paths {
                    cmd.arg("-i").arg(path);
                }
            }
            if let Some((path, _)) = &broll {
                cmd.arg("-i").arg(path);
            }
            let first_wm_idx = if active_panels.is_some() {
                3
            } else if broll.is_some() {
                2
            } else {
                1
            };
            let (mut chain, mut label) = if with_marks {
                cmd.arg("-xerror").args(&wm_args);
                let (mut g, mut lbl) = with_timed_watermarks(
                    graph.clone(),
                    &base,
                    w,
                    &layers,
                    first_wm_idx,
                    Some(duration),
                );
                if let Some(sw) = src_wm.as_ref() {
                    (g, lbl) = with_source_watermark(g, &lbl, sw, first_wm_idx + layers.len());
                }
                (g, lbl)
            } else {
                (graph.clone(), base.clone())
            };
            let mut input = first_wm_idx;
            if with_marks {
                input += layers.len() + usize::from(src_wm.is_some());
            }
            let mut image_input = |path: &Path| {
                // One decoded frame; the filters repeat it only where it changes.
                cmd.arg("-i").arg(path);
                let idx = input;
                input += 1;
                idx
            };
            if let Some((hook, end)) = overlays.hook.zip(hook_end) {
                chain.extend(hook_thumbnail::live_banner_filter(
                    image_input(&hook_path),
                    &label,
                    duration,
                    end,
                    banner_h,
                    hook.motion,
                ));
                label = "[livehookout]".into();
            }
            if let Some(timing) = badge_timing {
                chain.extend(micro_prompt_filter(
                    image_input(&badge_path),
                    &label,
                    timing,
                ));
                label = "[badgeout]".into();
            }
            if let Some(vol) = mix_vol {
                let norm = if loudnorm {
                    ",loudnorm=I=-14:TP=-1.5:LRA=11,aresample=44100,aformat=channel_layouts=stereo"
                } else {
                    ""
                };
                let tail = if editor_clock {
                    format!(
                        ",aresample=44100,aformat=channel_layouts=stereo,apad=whole_len={target_samples},atrim=end_sample={target_samples}"
                    )
                } else {
                    String::new()
                };
                let a0_head = if let Some((_, _, a_start, a_end, ..)) = verified_single {
                    let pad_tail = if canonical_single {
                        format!(
                            ",apad=whole_len={target_samples},atrim=end_sample={target_samples}"
                        )
                    } else {
                        String::new()
                    };
                    format!(
                        "atrim=start={a_start:.6}:end={a_end:.6},asetpts=PTS-STARTPTS,aformat=sample_rates=44100:channel_layouts=stereo{pad_tail}"
                    )
                } else {
                    let a0_trim = if canonical_single {
                        format!(",atrim=duration={raw_span:.6},apad=whole_len={target_samples},atrim=end_sample={target_samples}")
                    } else {
                        String::new()
                    };
                    format!("aformat=sample_rates=44100:channel_layouts=stereo,asetpts=PTS-STARTPTS{a0_trim}")
                };
                if has_audio {
                    chain.push(format!("[0:a:0]{a0_head}[a0];[1:a:0]aformat=sample_rates=44100:channel_layouts=stereo,asetpts=PTS-STARTPTS,volume={vol:.6}[a1];[a0][a1]amix=inputs=2:duration=first:dropout_transition=0:normalize=0{norm}{tail}[mixed]"));
                } else {
                    chain.push(format!(
                        "[1:a:0]asetpts=PTS-STARTPTS,volume={vol:.6}{tail}[mixed]"
                    ));
                }
            }
            if let Some(vf) = simple
                .as_ref()
                .filter(|_| !with_marks && hook_end.is_none() && badge_timing.is_none())
            {
                cmd.args(["-vf", vf, "-map", "0:v:0"]);
            } else {
                cmd.args(["-filter_complex", &chain.join(";"), "-map", &label]);
            }
            let omit_audio =
                (editor_clock || verified_single.is_some()) && mix_vol.is_none() && !has_audio;
            if omit_audio {
                cmd.arg("-an");
            } else {
                cmd.args([
                    "-map",
                    if mix_vol.is_some() {
                        "[mixed]"
                    } else if editor_clock || verified_single.is_some() {
                        "0:a:0"
                    } else {
                        "0:a:0?"
                    },
                ]);
            }
            tools::video_encoder(
                &mut cmd,
                &self.config.video_encoder,
                if is_comp_prep { "25" } else { "23" },
            );
            if !omit_audio {
                cmd.args([
                    "-c:a",
                    "aac",
                    "-b:a",
                    if loudnorm { "160k" } else { "128k" },
                ]);
            }
            if mix_vol.is_none() {
                if editor_clock && has_audio {
                    let norm = if loudnorm {
                        ",loudnorm=I=-14:TP=-1.5:LRA=11"
                    } else {
                        ""
                    };
                    let af = if let Some((_, _, a_start, a_end, ..)) = verified_single {
                        format!(
                            "atrim=start={a_start:.6}:end={a_end:.6},asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo{norm},aresample=44100,aformat=channel_layouts=stereo,apad=whole_len={target_samples},atrim=end_sample={target_samples}"
                        )
                    } else {
                        let trim = if canonical_single {
                            format!(",atrim=duration={raw_span:.6}")
                        } else {
                            String::new()
                        };
                        format!(
                            "aresample=44100,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS{trim}{norm},aresample=44100,aformat=channel_layouts=stereo,apad=whole_len={target_samples},atrim=end_sample={target_samples}"
                        )
                    };
                    cmd.args(["-af", &af, "-ar", "44100", "-ac", "2"]);
                } else if let Some((_, _, a_start, a_end, ..)) =
                    verified_single.filter(|_| has_audio)
                {
                    if loudnorm {
                        let af = format!(
                            "atrim=start={a_start:.6}:end={a_end:.6},asetpts=PTS-STARTPTS,loudnorm=I=-14:TP=-1.5:LRA=11"
                        );
                        cmd.args(["-af", &af, "-ar", "44100"]);
                    } else {
                        let af =
                            format!("atrim=start={a_start:.6}:end={a_end:.6},asetpts=PTS-STARTPTS");
                        cmd.args(["-af", &af]);
                    }
                } else {
                    let reset_pts = broll.is_some() && has_audio;
                    if loudnorm {
                        let norm = if reset_pts {
                            "asetpts=PTS-STARTPTS,loudnorm=I=-14:TP=-1.5:LRA=11"
                        } else {
                            "loudnorm=I=-14:TP=-1.5:LRA=11"
                        };
                        cmd.args(["-af", norm, "-ar", "44100"]);
                    } else if reset_pts {
                        cmd.args(["-af", "asetpts=PTS-STARTPTS"]);
                    }
                }
            }
            // Also bound the output: some image demuxers loop forever on a corrupt
            // watermark even with an input-side duration.
            if editor_clock {
                cmd.args([
                    "-frames:v",
                    &target_frames.to_string(),
                    "-movflags",
                    "+faststart",
                    "-sn",
                    "-f",
                    "mp4",
                ])
                .arg(tmp.path());
            } else {
                cmd.args([
                    "-t",
                    &format!("{duration:.3}"),
                    "-movflags",
                    "+faststart",
                    "-sn",
                    "-f",
                    "mp4",
                ])
                .arg(tmp.path());
            }
            cmd
        };
        let run = tools::run(&mut build(has_overlays), self.config.render_timeout, cancel).await;
        if let Err(e) = run {
            if !has_overlays || cancel.is_cancelled() {
                return Err(e);
            }
            tools::run(&mut build(false), self.config.render_timeout, cancel)
                .await
                .context("retry without watermarks")?;
        }
        check_cancel(cancel)?;
        if fs::metadata(tmp.path())?.len() == 0 {
            bail!("render output is empty");
        }
        tmp.persist(out)?;
        Ok(RenderWindowResult {
            facebox,
            frame_count: target_frames,
            analysis,
        })
    }

    pub async fn merge_clips(
        &self,
        inputs: &[MergeClipInput],
        output: &Path,
        new_hook: Option<&MergeIntroHook>,
        copy_poster_from: Option<&Path>,
        cancel: &CancellationToken,
    ) -> Result<MergedClip> {
        check_cancel(cancel)?;
        if inputs.len() < 2 || inputs.iter().any(|input| !input.path.is_file()) {
            bail!("merge requires at least two existing clips");
        }
        if inputs
            .iter()
            .any(|input| !input.trim_start_sec.is_finite() || input.trim_start_sec < 0.)
        {
            bail!("merge trim starts must be finite and non-negative");
        }
        if new_hook.is_some_and(|hook| {
            hook.text.trim().is_empty()
                || hook.text.encode_utf16().count() > CLIP_MERGE_HOOK_TEXT_MAX
                || hook.text.contains('\0')
        }) {
            bail!("invalid merge hook text");
        }
        let tools = &self.config.tools;
        let untrimmed = inputs.iter().all(|input| input.trim_start_sec == 0.);
        let mut media = Vec::with_capacity(inputs.len());
        let mut trims = Vec::with_capacity(inputs.len());
        let mut copyable = Vec::with_capacity(inputs.len());
        for input in inputs {
            let mut info = tools::probe_media_cancel(&tools.ffprobe, &input.path, cancel).await?;
            if info.width == 0 || info.height == 0 || !info.duration.is_finite() {
                bail!("invalid merge input dimensions or duration");
            }
            let trim = if info.duration > input.trim_start_sec + 0.1 {
                input.trim_start_sec
            } else {
                0.
            };
            if trim > 0. {
                info.duration = (info.duration - trim).max(0.05);
            }
            trims.push(trim);
            media.push(info);
            if untrimmed {
                copyable.push(
                    match tools::probe_copyable_video(&tools.ffprobe, &input.path, cancel).await {
                        Ok(video) => video,
                        Err(err) if cancel.is_cancelled() => return Err(err),
                        Err(_) => None,
                    },
                );
            }
        }
        let first = media[0];
        let (w, h) = ((first.width & !1).max(2), (first.height & !1).max(2));
        let fps = first.fps.clamp(1., 60.);
        let output = canonical_destination(output)?;
        let dir = tempfile::Builder::new()
            .prefix(".merge-")
            .tempdir_in(output.parent().unwrap())?;
        let tmp = dir.path().join("clip.mp4");
        let n = inputs.len();
        let mut copied = false;
        if untrimmed
            && (w, h, fps) == (first.width, first.height, first.fps)
            && copyable[0].is_some()
            && copyable[1..].iter().all(|video| *video == copyable[0])
        {
            let paths: Vec<_> = inputs.iter().map(|input| input.path.as_path()).collect();
            let duration = media.iter().map(|info| info.duration).sum();
            match tools::concat_video_copy(
                &tools.ffmpeg,
                &tools.ffprobe,
                &paths,
                |cmd| {
                    let mut graph = String::new();
                    let mut labels = String::new();
                    for (i, (input, info)) in inputs.iter().zip(&media).enumerate() {
                        if info.has_audio {
                            cmd.arg("-i").arg(&input.path);
                        } else {
                            tools::silence(cmd, info.duration);
                        }
                        graph.push_str(&tools::audio_filter(
                            &format!("{}:a:0", i + 1),
                            &format!("a{i}"),
                            info.duration,
                            "",
                        ));
                        graph.push(';');
                        labels.push_str(&format!("[a{i}]"));
                    }
                    format!("{graph}{labels}concat=n={n}:v=0:a=1[a]")
                },
                "128k",
                (w, h, duration),
                &tmp,
                self.config.filter_threads,
                cancel,
            )
            .await
            {
                Ok(()) => copied = true,
                Err(err) if cancel.is_cancelled() => return Err(err),
                Err(err) => log::warn!("merge stream copy failed, re-encoding: {err:#}"),
            }
        }
        if !copied {
            let mut cmd = tools::ffmpeg_threaded(&tools.ffmpeg, self.config.filter_threads);
            for (input, trim) in inputs.iter().zip(&trims) {
                if *trim > 0. {
                    cmd.args(["-ss", &format!("{trim:.3}")]);
                }
                cmd.arg("-i").arg(&input.path);
            }
            let ratio = f64::from(w) / f64::from(h);
            let mut next = n;
            let mut graph = String::new();
            let mut labels = String::new();
            for (i, info) in media.iter().enumerate() {
                let input_ratio = f64::from(info.width) / f64::from(info.height);
                let video = if (input_ratio / ratio - 1.).abs() < 0.01 {
                    format!("scale={w}:{h},setsar=1")
                } else {
                    blurred_fill_with_labels(w, h, &i.to_string())
                };
                let audio = if info.has_audio {
                    i
                } else {
                    tools::silence(&mut cmd, info.duration);
                    next += 1;
                    next - 1
                };
                // FPS conversion after the blur overlay can drop the last frame.
                graph.push_str(&format!(
                    "[{i}:v:0]setpts=PTS-STARTPTS,fps={fps:.3},{video},format=yuv420p[v{i}];{};",
                    tools::audio_filter(
                        &format!("{audio}:a:0"),
                        &format!("a{i}"),
                        info.duration,
                        ""
                    )
                ));
                labels.push_str(&format!("[v{i}][a{i}]"));
            }
            graph.push_str(&format!("{labels}concat=n={n}:v=1:a=1[v][a]"));
            cmd.args(["-filter_complex", &graph, "-map", "[v]", "-map", "[a]"]);
            tools::video_encoder(&mut cmd, &self.config.video_encoder, "23");
            cmd.args([
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-movflags",
                "+faststart",
                "-sn",
                "-f",
                "mp4",
            ])
            .arg(&tmp);
            tools::run(&mut cmd, self.config.render_timeout, cancel).await?;
        }
        if fs::metadata(&tmp)?.len() == 0 {
            bail!("merge output is empty");
        }
        let mut result = tools::probe_media_cancel(&tools.ffprobe, &tmp, cancel).await?;
        let temp_poster = hook_thumbnail::poster_path(&tmp);
        let first_trimmed = trims[0] > 0.;
        if let Some(hook) = new_hook {
            self.add_intro_hook(
                (&tmp, 0., result.duration),
                &tmp,
                None,
                hook.clone(),
                cancel,
            )
            .await?;
            result = tools::probe_media_cancel(&tools.ffprobe, &tmp, cancel).await?;
        } else if let Some(poster) = copy_poster_from.filter(|_| !first_trimmed) {
            if !matches!(fs::copy(poster, &temp_poster), Ok(size) if size > 0) {
                remove_hook_poster(&temp_poster)?;
            }
        }
        if !result.duration.is_finite()
            || !result.has_audio
            || (result.width, result.height) != (w, h)
        {
            bail!("merge output has invalid media streams");
        }
        let aspect_ratio = match w.cmp(&h) {
            std::cmp::Ordering::Less => AspectRatio::Portrait,
            std::cmp::Ordering::Equal => AspectRatio::Square,
            std::cmp::Ordering::Greater => AspectRatio::Landscape,
        };
        check_cancel(cancel)?;
        let poster = hook_thumbnail::poster_path(&output);
        if temp_poster.is_file() {
            fs::rename(temp_poster, &poster)?;
        } else {
            remove_hook_poster(&poster)?;
        }
        if let Err(error) = fs::rename(tmp, output) {
            let _ = remove_hook_poster(&poster);
            return Err(error.into());
        }
        Ok(MergedClip {
            duration_sec: result.duration,
            width: w,
            height: h,
            aspect_ratio,
            first_trimmed,
        })
    }

    pub async fn append_outro(
        &self,
        clip: &Path,
        outro: &Path,
        out: &Path,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let c = tools::probe_media_cancel(&self.config.tools.ffprobe, clip, cancel).await?;
        let o = tools::probe_media_cancel(&self.config.tools.ffprobe, outro, cancel).await?;
        let (w, h, fps) = (c.width, c.height, c.fps);
        let out = canonical_destination(out)?;
        let tmp = tempfile::Builder::new()
            .prefix(".outro-")
            .suffix(".mp4")
            .tempfile_in(out.parent().unwrap())?;
        match self.outro_copy(clip, outro, c, o, tmp.path(), cancel).await {
            Ok(()) => {
                tmp.persist(out)?;
                return Ok(());
            }
            Err(e) if cancel.is_cancelled() => return Err(e),
            Err(e) => log::warn!("outro re-encodes the whole clip: {e:#}"),
        }
        let mut cmd = tools::ffmpeg_threaded(&self.config.tools.ffmpeg, self.config.filter_threads);
        cmd.arg("-i").arg(clip).arg("-i").arg(outro);
        let mut next = 2;
        let mut audio = |i: u32, m: tools::MediaInfo| {
            if m.has_audio {
                format!("{i}:a:0")
            } else {
                tools::silence(&mut cmd, m.duration);
                let label = format!("{next}:a");
                next += 1;
                label
            }
        };
        let ca = audio(0, c);
        let oa = audio(1, o);
        let graph = [
            format!(
                "[0:v]scale={w}:{h},setsar=1,fps={fps:.3},format=yuv420p,setpts=PTS-STARTPTS[cv]"
            ),
            format!(
                "[1:v]{},fps={fps:.3},format=yuv420p,setpts=PTS-STARTPTS[ov]",
                blurred_fill(w, h)
            ),
            tools::audio_filter(&ca, "ca", c.duration, ""),
            tools::audio_filter(&oa, "oa", o.duration, ""),
            "[cv][ca][ov][oa]concat=n=2:v=1:a=1[v][a]".into(),
        ]
        .join(";");
        cmd.args(["-filter_complex", &graph, "-map", "[v]", "-map", "[a]"]);
        tools::video_encoder(&mut cmd, &self.config.video_encoder, "23");
        cmd.args([
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
            "-sn",
            "-f",
            "mp4",
        ])
        .arg(tmp.path());
        tools::run(&mut cmd, self.config.render_timeout, cancel).await?;
        if fs::metadata(tmp.path())?.len() == 0 {
            bail!("hasil outro kosong");
        }
        tmp.persist(out)?;
        Ok(())
    }

    /// Fast path: encode only the outro with the clip's H.264 headers and
    /// stream-copy the clip video in front of it. Errors mean "re-encode instead".
    async fn outro_copy(
        &self,
        clip: &Path,
        outro: &Path,
        c: tools::MediaInfo,
        o: tools::MediaInfo,
        out: &Path,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let t = &self.config.tools;
        let target = tools::probe_copyable_video(&t.ffprobe, clip, cancel)
            .await?
            .ok_or_else(|| anyhow!("clip video cannot be stream-copied"))?;
        let dir = self.workdir("outro-part-")?;
        let part = dir.path().join("outro.mp4");
        let (w, h, fps) = (c.width, c.height, c.fps);
        let mut cmd = tools::ffmpeg_threaded(&t.ffmpeg, self.config.filter_threads);
        cmd.arg("-i").arg(outro).args([
            "-filter_complex",
            &format!(
                "[0:v]{},fps={fps:.3},format=yuv420p,setpts=PTS-STARTPTS[ov]",
                blurred_fill(w, h)
            ),
            "-map",
            "[ov]",
            "-an",
        ]);
        tools::video_encoder_matching(&mut cmd, &self.config.video_encoder, &target);
        tools::run(
            cmd.args(["-f", "mp4"]).arg(&part),
            self.config.render_timeout,
            cancel,
        )
        .await?;
        if tools::probe_copyable_video(&t.ffprobe, &part, cancel)
            .await?
            .as_ref()
            != Some(&target)
        {
            bail!("outro H.264 headers differ from the clip");
        }
        tools::concat_video_copy(
            &t.ffmpeg,
            &t.ffprobe,
            &[clip, &part],
            |cmd| {
                let mut next = 1;
                let mut audio = |path: &Path, m: tools::MediaInfo| {
                    if m.has_audio {
                        cmd.arg("-i").arg(path);
                    } else {
                        tools::silence(cmd, m.duration);
                    }
                    next += 1;
                    format!("{}:a:0", next - 1)
                };
                let (ca, oa) = (audio(clip, c), audio(outro, o));
                [
                    tools::audio_filter(&ca, "ca", c.duration, ""),
                    tools::audio_filter(&oa, "oa", o.duration, ""),
                    "[ca][oa]concat=n=2:v=0:a=1[a]".into(),
                ]
                .join(";")
            },
            "128k",
            (w, h, c.duration + o.duration),
            out,
            Some(1),
            cancel,
        )
        .await
    }
}

const NO_LIVE_CHAT_LONG_VIDEO_ERROR: &str = "Live chat dan heatmap YouTube tidak tersedia. Transkripsi audio penuh dibatasi 20 menit; batasi durasi sumber atau pilih rentang secara manual.";
const NO_STT_CUES_ERROR: &str = "Transkripsi audio tidak menemukan dialog yang bisa digunakan.";
const NO_SUBTITLE_ERROR: &str = "Subtitle YouTube tidak tersedia untuk video ini.";
const EDITOR_SECTION_TIMEOUT_ERROR: &str = "Unduhan bagian klip melebihi batas waktu render editor. Coba pendekkan rentang klip lalu ulangi.";
// Monitor-only preview: <=480p first (about a third of 720p bytes on long VODs), then <=720p, then anything.
const EDITOR_SECTION_FORMAT: &str = "bv*[height<=480][vcodec^=avc1][ext=mp4][protocol^=http]+ba[ext=m4a][protocol^=http]/b[height<=480][ext=mp4][protocol^=http]/bv*[height<=480][ext=mp4][protocol^=http]+ba[ext=m4a][protocol^=http]/bv*[height<=720][vcodec^=avc1][ext=mp4][protocol^=http]+ba[ext=m4a][protocol^=http]/b[height<=720][ext=mp4][protocol^=http]/bv*[height<=720][ext=mp4][protocol^=http]+ba[ext=m4a][protocol^=http]/bv*[height<=720][protocol^=http]+ba[protocol^=http]/b[height<=720][protocol^=http]/bv*[ext=mp4][protocol^=http]+ba[ext=m4a][protocol^=http]/bv*+ba/b";
const EDITOR_PREVIEW_FILTER: &str = "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p,setsar=1";
const EDITOR_PREVIEW_VIDEO: [&str; 8] = [
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "ultrafast",
    "-crf",
    "28",
];
const EDITOR_PREVIEW_SEED_TIMEOUT: Duration = Duration::from_secs(60);

struct PreviewSeed<'a> {
    url: &'a str,
    path: &'a Path,
    input_origin: f64,
    window: (f64, f64),
    secondary_id: Option<&'a str>,
    workspace_scope: Option<&'a str>,
    reached_eof: bool,
}

impl PreviewSeed<'_> {
    fn max_span(&self) -> f64 {
        900.
    }
}

fn preview_canvas_size(width: u32, height: u32) -> (u32, u32) {
    let wf = width.max(2) as f64;
    let hf = height.max(2) as f64;
    let scale = (1280. / wf).min(720. / hf).min(1.);
    let tw = (((wf * scale).round() as u32) / 2 * 2).clamp(2, 1280);
    let th = (((hf * scale).round() as u32) / 2 * 2).clamp(2, 720);
    (tw, th)
}

fn sanitized_http_headers(
    format: &serde_json::Value,
    info: &serde_json::Value,
) -> Option<String> {
    let headers = format["http_headers"]
        .as_object()
        .or_else(|| info["http_headers"].as_object())?;
    let mut http_headers = String::new();
    for (name, value) in headers {
        if ["User-Agent", "Referer", "Origin"]
            .iter()
            .any(|allowed| name.eq_ignore_ascii_case(allowed))
        {
            if let Some(value) = value.as_str().filter(|value| !value.contains(['\r', '\n'])) {
                http_headers.push_str(&format!("{name}: {value}\r\n"));
            }
        }
    }
    (!http_headers.is_empty()).then_some(http_headers)
}

/// Picks the best render-quality video format URL and sanitized headers (up to 1080p, matching
/// `SECTION_FORMAT`) from yt-dlp `-j` JSON so `ffprobe` can read true coded dims, SAR, and rotation.
fn select_render_quality_video_stream<'a>(
    info: &'a serde_json::Value,
    requested_formats: &'a [serde_json::Value],
) -> Option<(&'a str, Option<String>)> {
    let valid_url = |obj: &'a serde_json::Value| -> Option<&'a str> {
        let u = obj["url"].as_str()?;
        let proto = obj["protocol"].as_str();
        if proto.is_none() || matches!(proto, Some("http" | "https")) {
            Some(u)
        } else {
            None
        }
    };
    if let Some(formats) = info["formats"].as_array() {
        let candidates: Vec<(u64, u32, &'a str, &'a serde_json::Value)> = formats
            .iter()
            .filter(|f| f["vcodec"].as_str() != Some("none"))
            .filter_map(|f| {
                let url = valid_url(f)?;
                let w = f["width"].as_u64().and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0)?;
                let h = f["height"].as_u64().and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0)?;
                Some(((w as u64) * (h as u64), h, url, f))
            })
            .collect();
        if let Some((_, _, url, fmt)) = candidates
            .iter()
            .copied()
            .filter(|(_, h, _, _)| *h <= 1080)
            .max_by_key(|(area, _, _, _)| *area)
        {
            return Some((url, sanitized_http_headers(fmt, info)));
        }
        if let Some((_, _, url, fmt)) = candidates.into_iter().max_by_key(|(area, _, _, _)| *area) {
            return Some((url, sanitized_http_headers(fmt, info)));
        }
    }
    requested_formats
        .first()
        .and_then(|fmt| valid_url(fmt).map(|u| (u, sanitized_http_headers(fmt, info))))
        .or_else(|| valid_url(info).map(|u| (u, sanitized_http_headers(info, info))))
}

#[allow(clippy::too_many_arguments)]
fn persist_single_editor_cache_seed(
    root: &Path,
    url: &str,
    start: f64,
    end: f64,
    source_mp4: &Path,
    duration_sec: f64,
    reached_eof: bool,
    workspace_scope: Option<&str>,
    source_display_dims: Option<(u32, u32)>,
) -> Result<()> {
    if end <= start || !duration_sec.is_finite() || duration_sec <= 0. {
        return Ok(());
    }
    let cache = destination_in(
        root,
        &Path::new(editor_source_cache::CACHE_DIRECTORY).join("placeholder"),
    )?;
    let cache = cache.parent().unwrap();
    editor_source_cache::prune(cache)?;
    let fingerprint = editor_source_cache::fingerprint(url, start, end, None, workspace_scope);
    let target = cache.join(&fingerprint);
    if target.exists() {
        return Ok(());
    }
    let Some(_stripe_lock) = editor_source_cache::try_lock_seed_stripe(cache, &fingerprint)? else {
        return Ok(());
    };
    if target.exists() {
        return Ok(());
    }
    let dir = tempfile::Builder::new()
        .prefix(".seed-")
        .tempdir_in(cache)?;
    let video = dir.path().join("source.mp4");
    fs::copy(source_mp4, &video)?;
    let key_start_sec = editor_source_cache::round_sec(start);
    let key_end_sec = editor_source_cache::round_sec(end);
    let meta = CacheMeta {
        url,
        start_sec: key_start_sec,
        end_sec: editor_source_cache::round_sec(end.min(start + duration_sec)),
        key_start_sec,
        key_end_sec,
        duration_sec,
        reached_eof,
        eof_verified: reached_eof,
        secondary_clip_id: None,
        workspace_scope,
        source_display_width: source_display_dims.map(|(w, _)| w),
        source_display_height: source_display_dims.map(|(_, h)| h),
        source_display_pre_encode: source_display_dims.is_some(),
    };
    if meta.end_sec <= meta.start_sec {
        return Ok(());
    }
    let metadata = dir.path().join("meta.json");
    fs::write(&metadata, serde_json::to_vec(&meta)?)?;
    editor_source_cache::readable(dir.path(), 0o755)?;
    editor_source_cache::readable(&metadata, 0o644)?;
    editor_source_cache::readable(&video, 0o644)?;
    match fs::rename(dir.path(), &target) {
        Ok(()) => editor_source_cache::prune(cache)?,
        Err(_) if target.is_dir() => {}
        Err(err) => return Err(err.into()),
    }
    Ok(())
}

const SECTION_FORMAT: &str = "bv*[height<=1080][vcodec^=avc1][ext=mp4][protocol^=http]+ba[ext=m4a][protocol^=http]/bv*[height<=1080][ext=mp4][protocol^=http]+ba[ext=m4a][protocol^=http]/bv*[ext=mp4][protocol^=http]+ba[ext=m4a][protocol^=http]/bv*[ext=mp4][protocol^=http]+ba[ext=mp4][protocol^=http]/b[ext=mp4][protocol^=http]";
const FULL_FORMAT: &str = "bv*[height<=1080][vcodec^=avc1][ext=mp4]+ba[ext=m4a]/bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[ext=mp4]+ba[ext=m4a]/bv*[ext=mp4]+ba[ext=mp4]/b[ext=mp4]/b";
const BROLL_SECTION_FORMAT: &str = "bv*[height<=1080][vcodec^=avc1][ext=mp4][protocol^=http]+ba[ext=m4a][protocol^=http]/bv*[height<=1080][ext=mp4][protocol^=http]+ba[ext=m4a][protocol^=http]/b[height<=1080][ext=mp4][protocol^=http]";
const BROLL_FULL_FORMAT: &str = "bv*[height<=1080][vcodec^=avc1][ext=mp4]+ba[ext=m4a]/bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*[height<=1080]+ba/b[height<=1080]";
const RENDER_FORCED_CUT_ARGS: &str = "ffmpeg_o:-preset veryfast";
const RENDER_PRESERVED_COPY_ARGS: &str =
    "ffmpeg_o:-copyts -start_at_zero -fps_mode:v passthrough -movie_timescale 282240000 -avoid_negative_ts disabled";
const RENDER_PRESERVED_FORCED_CUT_ARGS: &str =
    "ffmpeg_o:-copyts -start_at_zero -preset veryfast -fps_mode:v passthrough -enc_time_base:v -1 -movie_timescale 282240000 -avoid_negative_ts disabled";
const EDIT_CLIP_COLD_PAD_SEC: f64 = 15.0;
const EDIT_CLIP_MAX_PADDED_SPAN_SEC: f64 = 1800.0;
const LIVE_MATCH_FILTER: &str = "!is_live & live_status != is_upcoming & live_status != post_live";
const FULL_VIDEO_FALLBACK_MAX_SEC: f64 = 1200.;
const FULL_VIDEO_TOO_LONG: &str = "sumber terlalu panjang untuk unduh video penuh";
pub(crate) const FIND_MOMENT_MEDIA_TOLERANCE_SEC: f64 = 0.25;

pub(crate) struct AlignedMomentMedia {
    pub(crate) _dir: tempfile::TempDir,
    pub(crate) path: PathBuf,
    pub(crate) info: tools::MediaInfo,
}

pub(crate) struct BrollFindMomentOutput {
    pub(crate) result: FindMomentResult,
    pub(crate) reusable_media: Option<AlignedMomentMedia>,
}

fn explicit_manual_broll_ids(
    split: &SplitScreenConfig,
    ranges: &[(usize, &ManualRange)],
) -> Option<HashSet<String>> {
    if split.three_panel() || ranges.is_empty() {
        return None;
    }
    let mut allowed = HashSet::new();
    for (_, range) in ranges {
        if let Some(parts) = range.split_parts.as_deref().filter(|p| !p.is_empty()) {
            for part in parts {
                match part {
                    SplitPart::Broll { split_timeline, .. } => {
                        if split_timeline.is_empty() {
                            return None;
                        }
                        for seg in split_timeline {
                            if seg.clip_id.is_empty()
                                || !split.clips.iter().any(|clip| clip.id == seg.clip_id)
                                || !seg.at_start.is_finite()
                                || !seg.at_end.is_finite()
                                || seg.at_start < 0.
                                || seg.at_end <= seg.at_start
                            {
                                return None;
                            }
                            allowed.insert(seg.clip_id.clone());
                        }
                    }
                    SplitPart::Empty { .. } => {}
                    SplitPart::Banners { .. } => return None,
                }
            }
            continue;
        }
        let timeline = range
            .split_timeline
            .as_deref()
            .filter(|t| !t.is_empty())
            .or_else(|| {
                range
                    .resolved_split_timeline
                    .as_deref()
                    .filter(|t| !t.is_empty())
            })?;
        let mut starts_at_zero = false;
        for seg in timeline {
            if seg.clip_id.is_empty()
                || !split.clips.iter().any(|clip| clip.id == seg.clip_id)
                || !seg.at_start.is_finite()
                || !seg.at_end.is_finite()
                || seg.at_start < 0.
                || seg.at_end <= seg.at_start
            {
                return None;
            }
            if seg.at_start == 0. && seg.at_end > 0. {
                starts_at_zero = true;
            }
            allowed.insert(seg.clip_id.clone());
        }
        if !starts_at_zero {
            return None;
        }
    }
    Some(allowed)
}
fn render_source_format(role: RenderSourceRole, section: bool) -> &'static str {
    match (role, section) {
        (RenderSourceRole::Primary, true) => SECTION_FORMAT,
        (RenderSourceRole::Primary, false) => FULL_FORMAT,
        (RenderSourceRole::Secondary, true) => BROLL_SECTION_FORMAT,
        (RenderSourceRole::Secondary, false) => BROLL_FULL_FORMAT,
    }
}
fn source_format(prefix: &str, section: bool) -> &'static str {
    if prefix == "editor-src" {
        EDITOR_SECTION_FORMAT
    } else if prefix.starts_with("broll_") {
        render_source_format(RenderSourceRole::Secondary, section)
    } else {
        render_source_format(RenderSourceRole::Primary, section)
    }
}
fn full_video_fallback_allowed(duration: Option<f64>) -> bool {
    duration.is_some_and(|seconds| {
        seconds.is_finite() && seconds > 0. && seconds <= FULL_VIDEO_FALLBACK_MAX_SEC
    })
}
fn parse_duration_print(stdout: &[u8]) -> Option<f64> {
    String::from_utf8_lossy(stdout)
        .lines()
        .map(str::trim)
        .find_map(|line| line.parse::<f64>().ok())
        .filter(|seconds| seconds.is_finite() && *seconds > 0.)
}
fn parse_metadata_duration(value: &serde_json::Value) -> Option<f64> {
    match value {
        serde_json::Value::Number(num) => num.as_f64(),
        serde_json::Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|seconds| seconds.is_finite() && *seconds > 0.)
}
fn verify_editor_source_duration(
    start: f64,
    end: f64,
    actual_sec: f64,
    source_duration_sec: Option<f64>,
) -> std::result::Result<bool, EditorSourceErrorKind> {
    if !actual_sec.is_finite() || actual_sec <= 0. {
        return Err(EditorSourceErrorKind::DownloadFailed);
    }
    let tol = editor_source_cache::EOF_TOLERANCE_SEC;
    match source_duration_sec.filter(|d| d.is_finite() && *d > 0.) {
        Some(vod_dur) => {
            if vod_dur <= start + 0.05 {
                return Err(EditorSourceErrorKind::InvalidRange);
            }
            let expected_span = (end.min(vod_dur) - start).max(0.);
            if actual_sec + tol < expected_span {
                return Err(EditorSourceErrorKind::Truncated);
            }
            Ok(end >= vod_dur - 0.05 && start + actual_sec + tol >= vod_dur)
        }
        None => {
            if actual_sec + tol < end - start {
                return Err(EditorSourceErrorKind::Truncated);
            }
            Ok(false)
        }
    }
}
fn classify_editor_source_err(err: &anyhow::Error) -> (EditorSourceErrorKind, &'static str) {
    if let Some(typed) = err.downcast_ref::<EditorSourceError>() {
        return (typed.kind, typed.note.unwrap_or(typed.kind.as_code()));
    }
    let msg = err.to_string();
    if msg.contains("job cancelled") {
        (EditorSourceErrorKind::Cancelled, "cancelled")
    } else if msg.contains("timed out after") {
        (EditorSourceErrorKind::Timeout, "timeout")
    } else if msg.contains("playable recording")
        || msg.contains("match-filters")
        || msg.contains("does not pass filter")
    {
        (EditorSourceErrorKind::LiveUnsupported, "live_unsupported")
    } else if msg.contains("403") {
        (EditorSourceErrorKind::DownloadFailed, "http_403")
    } else if msg.contains("section A/V tidak sinkron")
        || msg.contains("out of sync")
        || msg.contains("does not start at zero")
    {
        (EditorSourceErrorKind::DownloadFailed, "av_desync")
    } else if msg.contains("tidak valid untuk browser") || msg.contains("empty editor preview") {
        (EditorSourceErrorKind::DownloadFailed, "invalid_output")
    } else {
        (EditorSourceErrorKind::DownloadFailed, "tool_failed")
    }
}
fn now_unix_ms() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
}
fn remaining_budget(deadline_ms: Option<u64>) -> Option<Duration> {
    let deadline = deadline_ms?;
    let now = now_unix_ms().unwrap_or(deadline);
    Some(Duration::from_millis(deadline.saturating_sub(now)))
}
fn section_artifact_snapshot(dir: &Path, prefix: &str) -> String {
    read_files(dir)
        .into_iter()
        .filter(|path| filename(path).starts_with(prefix))
        .filter_map(|path| {
            let size = fs::metadata(&path).ok()?.len();
            Some(format!("{}={}B", filename(&path), size))
        })
        .collect::<Vec<_>>()
        .join(", ")
}
fn remove_prefix_files(dir: &Path, prefix: &str) {
    for file in read_files(dir)
        .into_iter()
        .filter(|path| filename(path).starts_with(prefix))
    {
        let _ = fs::remove_file(file);
    }
}
fn with_section_artifacts(err: anyhow::Error, artifacts: &str) -> anyhow::Error {
    if artifacts.is_empty() {
        err
    } else {
        anyhow!("{err}; artifacts: {artifacts}")
    }
}
fn manual_section_attempt_timeout(
    window: (f64, f64),
    timeout: Duration,
    deadline_ms: Option<u64>,
) -> Option<Duration> {
    deadline_ms.map(|deadline| {
        let cap = Duration::from_secs_f64(((window.1 - window.0).max(0.) * 2.).clamp(90., 240.));
        let remaining = remaining_budget(Some(deadline)).unwrap_or(timeout);
        timeout.min(cap).min(remaining)
    })
}
fn deadline_instant(deadline_ms: Option<u64>) -> Option<Instant> {
    remaining_budget(deadline_ms).map(|rem| Instant::now() + rem)
}
fn legacy_section_cut_args(exact_cut: bool) -> String {
    if exact_cut {
        format!("--force-keyframes-at-cuts\0{RENDER_FORCED_CUT_ARGS}")
    } else {
        format!(
            "stream-copy-first;desync-fallback:--force-keyframes-at-cuts\0{RENDER_FORCED_CUT_ARGS}"
        )
    }
}
fn preserved_pts_section_cut_args(exact_cut: bool) -> String {
    if exact_cut {
        format!(
            "pts-preserved-v1;forced:--force-keyframes-at-cuts\0{RENDER_PRESERVED_FORCED_CUT_ARGS}"
        )
    } else {
        format!(
            "pts-preserved-v1;copy:{RENDER_PRESERVED_COPY_ARGS};desync-fallback:--force-keyframes-at-cuts\0{RENDER_PRESERVED_FORCED_CUT_ARGS}"
        )
    }
}
fn preserved_pts_strategy_name(forced: bool) -> &'static str {
    if forced {
        "ytdlp-ffmpeg-copyts-forced-v1"
    } else {
        "ytdlp-ffmpeg-copyts-v1"
    }
}
fn compute_edit_clip_padded_window(
    window: (f64, f64),
    known_total_duration: Option<f64>,
    deadline_ms: Option<u64>,
) -> Option<(f64, f64)> {
    let total = known_total_duration.filter(|d| d.is_finite() && *d > 0.)?;
    if !window.0.is_finite() || !window.1.is_finite() || window.0 < 0. || window.1 <= window.0 {
        return None;
    }
    if remaining_budget(deadline_ms).is_some_and(|rem| rem < Duration::from_secs(45)) {
        return None;
    }
    let orig_span = window.1 - window.0;
    if orig_span >= EDIT_CLIP_MAX_PADDED_SPAN_SEC || total < window.1 {
        return None;
    }
    let max_padded_span =
        (orig_span + 2. * EDIT_CLIP_COLD_PAD_SEC).min(EDIT_CLIP_MAX_PADDED_SPAN_SEC);
    let mut pad_start = (window.0 - EDIT_CLIP_COLD_PAD_SEC).max(0.);
    let mut pad_end = (window.1 + EDIT_CLIP_COLD_PAD_SEC).min(total);
    if pad_end - pad_start > max_padded_span {
        let excess = (pad_end - pad_start) - max_padded_span;
        let trim_right = excess.min((pad_end - window.1).max(0.));
        pad_end -= trim_right;
        let rem_excess = (excess - trim_right).max(0.);
        pad_start = (pad_start + rem_excess).min(window.0);
    }
    let pad_start = (pad_start * 1000.).round() / 1000.;
    let pad_end = (pad_end * 1000.).round() / 1000.;
    let orig_s = (window.0 * 1000.).round() / 1000.;
    let orig_e = (window.1 * 1000.).round() / 1000.;
    if pad_end <= pad_start || (pad_start >= orig_s - 0.001 && pad_end <= orig_e + 0.001) {
        return None;
    }
    Some((pad_start, pad_end))
}
fn read_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<_> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|v| v.ok().map(|e| e.path()))
        .filter(|p| p.is_file())
        .collect();
    files.sort();
    files
}
fn filename(p: &Path) -> &str {
    p.file_name().and_then(|s| s.to_str()).unwrap_or_default()
}
fn media_file(dir: &Path, prefix: &str) -> Option<PathBuf> {
    let mp4 = dir.join(format!("{prefix}.mp4"));
    if mp4.is_file() {
        return Some(mp4);
    }
    read_files(dir).into_iter().find(|p| {
        let name = filename(p).to_ascii_lowercase();
        name.starts_with(prefix)
            && !name.contains(".part")
            && [".mp4", ".webm", ".mkv", ".mov"]
                .iter()
                .any(|e| name.ends_with(e))
    })
}
fn within_limit(cues: Vec<TranscriptCue>, limit: Option<u32>) -> Vec<TranscriptCue> {
    let Some(limit) = limit.map(f64::from) else {
        return cues;
    };
    cues.into_iter()
        .filter(|c| c.start < limit)
        .map(|mut c| {
            if c.end > limit {
                c.end = limit;
                c.words.retain(|w| w.start < limit);
                for w in &mut c.words {
                    w.end = w.end.min(limit);
                }
            }
            c
        })
        .collect()
}
fn validate_url(url: &str) -> Result<()> {
    if !reqwest::Url::parse(url)
        .is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.host().is_some())
    {
        bail!("URL video harus http atau https");
    }
    Ok(())
}

impl Pipeline {
    fn local_primary(
        &self,
        source: Option<&PrimaryMediaSource>,
        url: &str,
    ) -> Result<Option<PathBuf>> {
        match source.filter(|s| s.kind != MediaSourceKind::Url) {
            Some(source) => split_screen::resolve_local_media_path(
                &self.config.clips_dir,
                source
                    .file_path
                    .as_deref()
                    .context("missing local primary file path")?,
            )
            .map(Some),
            None => {
                validate_url(url)?;
                Ok(None)
            }
        }
    }

    async fn local_cues(
        &self,
        path: &Path,
        info: tools::MediaInfo,
        bounds: Option<(f64, f64)>,
        language: &str,
        dir: &Path,
        cancel: &CancellationToken,
    ) -> Result<Vec<TranscriptCue>> {
        if !info.has_audio {
            return Ok(vec![]);
        }
        let (start, end) = bounds.unwrap_or((0., info.duration));
        let end = end.min(info.duration);
        if end <= start {
            return Ok(vec![]);
        }
        self.transcriber()?
            .media(path, Some((start, end)), start, language, dir, cancel)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn prepare_split(
        &self,
        config: Option<&SplitScreenConfig>,
        allowed_video_ids: Option<&HashSet<String>>,
        dir: &Path,
        vision: bool,
        require_full_three_panel: bool,
        render_cache: Option<&RenderJobCacheCtx>,
        cancel: &CancellationToken,
    ) -> Result<Option<Arc<PreparedSplitScreen>>> {
        let Some(config) = config.filter(|c| c.is_active()) else {
            return Ok(None);
        };
        if config.three_panel() {
            if config.clips.len() > 2 || config.clips.iter().any(|c| !c.is_image()) {
                bail!("three-panel layout requires two images");
            }
            if require_full_three_panel && config.clips.len() != 2 {
                bail!("three-panel layout requires two images");
            }
        }
        let sources = split_screen::prepare_broll_sources_cached(
            self,
            config,
            allowed_video_ids,
            dir,
            vision && config.auto_match(),
            self.llm.as_ref(),
            render_cache,
            cancel,
        )
        .await?;
        let catalog = sources.iter().map(llm::BrollCatalogItem::from).collect();
        let clips = sources
            .into_iter()
            .map(|clip| (clip.id.clone(), clip))
            .collect();
        Ok(Some(Arc::new(PreparedSplitScreen {
            config: config.clone(),
            catalog,
            clips,
        })))
    }

    fn resolve_three_panel_images(
        &self,
        split: &PreparedSplitScreen,
        overrides: Option<&ThreePanelImages>,
    ) -> Result<[PathBuf; 2]> {
        let (default_top_id, default_bottom_id) = split.config.three_panel_default_ids();
        let resolve_side = |override_src: Option<&ThreePanelImageSource>,
                            default_id: Option<&str>,
                            side: &str|
         -> Result<PathBuf> {
            if let Some(src) = override_src {
                let rel = src
                    .file_path
                    .as_deref()
                    .with_context(|| format!("missing three-panel {side} image path"))?;
                let path = split_screen::resolve_local_media_path(&self.config.clips_dir, rel)?;
                image::image_dimensions(&path)
                    .with_context(|| format!("invalid three-panel {side} image file"))?;
                return Ok(path);
            }
            if let Some(id) = default_id {
                if let Some(clip) = split.clips.get(id) {
                    return Ok(clip.path.clone());
                }
            }
            bail!("three-panel layout requires {side} image");
        };
        let top = resolve_side(
            overrides.and_then(|o| o.top.as_ref()),
            default_top_id,
            "top",
        )?;
        let bottom = resolve_side(
            overrides.and_then(|o| o.bottom.as_ref()),
            default_bottom_id,
            "bottom",
        )?;
        Ok([top, bottom])
    }

    fn resolve_three_panel_part_images(
        &self,
        split: &PreparedSplitScreen,
        parts: &[SplitPart],
        cut_count: usize,
    ) -> Result<([PathBuf; 2], Option<Vec<[PathBuf; 2]>>)> {
        let mut per_cut: Vec<Option<[PathBuf; 2]>> = vec![None; cut_count];
        for part in parts {
            let SplitPart::Banners {
                primary_cut_indices,
                panel_images,
            } = part
            else {
                bail!("three-panel splitParts permits only banners entries");
            };
            let resolved = self.resolve_three_panel_images(split, panel_images.as_ref())?;
            for &idx in primary_cut_indices {
                if idx >= cut_count {
                    bail!("splitParts primaryCutIndex {idx} out of range");
                }
                per_cut[idx] = Some(resolved.clone());
            }
        }
        let pairs: Vec<[PathBuf; 2]> = per_cut
            .into_iter()
            .enumerate()
            .map(|(i, p)| p.with_context(|| format!("missing banners splitPart for cut {i}")))
            .collect::<Result<Vec<_>>>()?;
        let first = pairs[0].clone();
        let all_same = pairs.iter().all(|p| *p == first);
        Ok((first, (!all_same).then_some(pairs)))
    }

    async fn split_timeline(
        &self,
        split: &PreparedSplitScreen,
        (start, end): (f64, f64),
        cues: &[TranscriptCue],
        manual: Option<&[SplitScreenSegment]>,
        cancel: &CancellationToken,
    ) -> Result<Vec<SplitScreenSegment>> {
        let loop_active =
            split.config.loop_secondary_active() && split.catalog.iter().any(|item| !item.is_image);
        if let Some(segments) = manual.filter(|s| !s.is_empty()) {
            return Ok(llm::normalize_split_timeline_for_mode(
                segments.to_vec(),
                end - start,
                &split.catalog,
                0.2,
                true,
                loop_active,
            ));
        }
        let offset = split.config.sync_offset();
        if loop_active {
            if split.catalog.len() > 1 {
                if let Some(llm) = self
                    .llm
                    .as_ref()
                    .filter(|_| split.config.auto_match() && !cues.is_empty())
                {
                    let result = tokio::select! { biased; _ = cancel.cancelled() => bail!("job cancelled"), result = llm.plan_split_screen_timeline(start, end, cues, &split.catalog) => result };
                    if let Some(timeline) = result.filter(|s| !s.is_empty()) {
                        return Ok(timeline);
                    }
                }
            }
            return Ok(llm::build_single_pass_timeline(end - start, &split.catalog));
        }
        if offset.abs() > 1e-4 && split.catalog.len() == 1 && !split.catalog[0].is_image {
            return Ok(llm::build_sequential_timeline(
                end - start,
                &split.catalog,
                offset,
            ));
        }
        if let Some(llm) = self
            .llm
            .as_ref()
            .filter(|_| split.config.auto_match() && !cues.is_empty())
        {
            let result = tokio::select! { biased; _ = cancel.cancelled() => bail!("job cancelled"), result = llm.plan_split_screen_timeline(start, end, cues, &split.catalog) => result };
            if let Some(timeline) = result.filter(|s| !s.is_empty()) {
                return Ok(timeline);
            }
        }
        Ok(llm::build_sequential_timeline(
            end - start,
            &split.catalog,
            offset,
        ))
    }

    pub(crate) async fn download_broll(
        &self,
        url: &str,
        dir: &Path,
        prefix: &str,
        start: Option<f64>,
        end: Option<f64>,
        render_cache: Option<&RenderJobCacheCtx>,
        cancel: &CancellationToken,
    ) -> Result<BrollDownloadOutcome> {
        validate_url(url)?;
        if start.is_some() || end.is_some() {
            let start = start.unwrap_or(0.);
            if !start.is_finite() || start < 0. {
                bail!("invalid B-roll download range");
            }
            let (resolved_end, known_duration) = match end {
                Some(end) => {
                    if !end.is_finite() {
                        bail!("invalid B-roll download range");
                    }
                    (Some(end), None)
                }
                None => {
                    let duration = match self.video_metadata(url, cancel).await {
                        Ok(meta) => parse_metadata_duration(&meta["duration"]),
                        Err(_) => {
                            check_cancel(cancel)?;
                            None
                        }
                    };
                    (duration, duration)
                }
            };
            if let Some(end) = resolved_end {
                if end <= start {
                    bail!("invalid B-roll download range");
                }
                let res = match render_cache {
                    Some(ctx) => self
                        .render_section_acquired(
                            ctx,
                            RenderSourceRole::Secondary,
                            url,
                            dir,
                            prefix,
                            (start, end),
                            true,
                            Duration::from_secs(600),
                            None,
                            None,
                            None,
                            || async {},
                            cancel,
                        )
                        .await
                        .map(|acq| match (&acq.timing, acq.origin.is_superset()) {
                            (AcquiredSourceTiming::LegacyOrigin { .. }, false) => {
                                BrollDownloadOutcome::ExactSection(acq.path)
                            }
                            _ => BrollDownloadOutcome::NeedsTrimOrFull {
                                path: acq.path,
                                verified_coverage: acq.timing.verified().cloned(),
                            },
                        }),
                    None => self
                        .section(
                            url,
                            dir,
                            prefix,
                            (start, end),
                            true,
                            Duration::from_secs(600),
                            None,
                            cancel,
                        )
                        .await
                        .map(BrollDownloadOutcome::ExactSection),
                };
                match res {
                    Ok(outcome) => return Ok(outcome),
                    Err(err) => {
                        let msg = err.to_string();
                        self.require_short_full_fallback(url, known_duration, &msg, cancel)
                            .await?;
                    }
                }
            } else {
                self.require_short_full_fallback(
                    url,
                    None,
                    "durasi sumber B-roll tidak diketahui",
                    cancel,
                )
                .await?;
            }
        }
        check_cancel(cancel)?;
        match render_cache {
            Some(ctx) => {
                let acq = self
                    .render_download_full_acquired(
                        ctx,
                        RenderSourceRole::Secondary,
                        url,
                        dir,
                        prefix,
                        Duration::from_secs(900),
                        || async {},
                        cancel,
                    )
                    .await?;
                Ok(BrollDownloadOutcome::NeedsTrimOrFull {
                    path: acq.path,
                    verified_coverage: acq.timing.verified().cloned(),
                })
            }
            None => {
                let path = self
                    .download_source(url, dir, prefix, None, Duration::from_secs(900), cancel)
                    .await?;
                Ok(BrollDownloadOutcome::NeedsTrimOrFull {
                    path,
                    verified_coverage: None,
                })
            }
        }
    }

    pub(crate) async fn download_broll_image(
        &self,
        url: &str,
        dir: &Path,
        prefix: &str,
        cancel: &CancellationToken,
    ) -> Result<PathBuf> {
        validate_url(url)?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .build()?;
        let resp = tokio::select! {
            biased;
            _ = cancel.cancelled() => bail!("job cancelled"),
            r = client.get(url).send() => r.map_err(|e| anyhow!("{}", e.without_url()))?,
        };
        if !resp.status().is_success() {
            bail!("Gagal mengunduh gambar B-roll (HTTP {})", resp.status());
        }
        let bytes = tokio::select! {
            biased;
            _ = cancel.cancelled() => bail!("job cancelled"),
            b = resp.bytes() => b.map_err(|e| anyhow!("{}", e.without_url()))?,
        };
        if bytes.is_empty() || bytes.len() > 15 * 1024 * 1024 {
            bail!("Ukuran gambar B-roll tidak valid (maksimal 15 MB)");
        }
        let ext = if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
            "png"
        } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
            "webp"
        } else {
            "jpg"
        };
        let path = dir.join(format!("{prefix}.{ext}"));
        fs::write(&path, &bytes)?;
        Ok(path)
    }

    pub async fn run_generate_image(
        &self,
        request: &GenerateImageRequest,
        cancel: &CancellationToken,
    ) -> Result<GenerateImageResult> {
        check_cancel(cancel)?;
        let llm = self
            .llm
            .as_ref()
            .ok_or_else(|| anyhow!("LLM belum dikonfigurasi"))?;
        let normalized = request.out_path.replace('\\', "/");
        let relative = relative_output(&normalized)?;
        fs::create_dir_all(&self.config.clips_dir)?;
        let root = self.config.clips_dir.canonicalize()?;
        let dest = destination_in(&root, &relative)?;
        let (mut bytes, mut mime_type) = tokio::select! {
            biased;
            _ = cancel.cancelled() => bail!("job cancelled"),
            res = llm.generate_image(&request.prompt, request.aspect_ratio.as_deref(), request.image_model.as_deref()) => res?,
        };
        let decoded = image::load_from_memory(&bytes).context("Gambar AI tidak dapat dibaca")?;
        let mut decoded = decoded;
        if bytes.len() >= 2 * 1024 * 1024 {
            loop {
                bytes.clear();
                if decoded.color().has_alpha() {
                    decoded.write_to(
                        &mut std::io::Cursor::new(&mut bytes),
                        image::ImageFormat::Png,
                    )?;
                    mime_type = "image/png".into();
                } else {
                    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 86)
                        .encode_image(&decoded)?;
                    mime_type = "image/jpeg".into();
                }
                if bytes.len() < 2 * 1024 * 1024 {
                    break;
                }
                decoded = decoded.thumbnail(
                    (decoded.width() * 3 / 4).max(1),
                    (decoded.height() * 3 / 4).max(1),
                );
            }
        }
        let width = decoded.width();
        let height = decoded.height();
        let ext = if mime_type == "image/png" {
            ".png"
        } else if mime_type == "image/webp" {
            ".webp"
        } else {
            ".jpg"
        };
        let tmp = tempfile::Builder::new()
            .suffix(ext)
            .tempfile_in(dest.parent().unwrap())?;
        fs::write(tmp.path(), &bytes)?;
        let size_bytes = bytes.len() as u64;
        tmp.persist(&dest)?;
        Ok(GenerateImageResult {
            file: relative.to_string_lossy().replace('\\', "/"),
            mime_type,
            width,
            height,
            size_bytes,
        })
    }

    pub async fn run_editor_source(
        &self,
        request: &EditorSourceRequest,
        cancel: &CancellationToken,
    ) -> Result<EditorSourceResult> {
        if request.segments.is_some() {
            return self.run_editor_source_multipart(request, cancel).await;
        }
        let started = std::time::Instant::now();
        let (start, end) = (request.start_sec, request.end_sec);
        let requested_sec = if start.is_finite() && end.is_finite() && end > start {
            end - start
        } else {
            0.
        };
        let fail = |kind, stage, actual_sec, source_duration_sec, note| -> anyhow::Error {
            EditorSourceError {
                kind,
                stage,
                requested_sec,
                actual_sec,
                source_duration_sec,
                elapsed_sec: started.elapsed().as_secs_f64(),
                note,
            }
            .into()
        };
        if cancel.is_cancelled() {
            return Err(fail(
                EditorSourceErrorKind::Cancelled,
                EditorSourceStage::Validate,
                None,
                None,
                None,
            ));
        }
        if validate_url(&request.url).is_err() {
            return Err(fail(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                None,
                None,
                Some("invalid_url"),
            ));
        }
        if !start.is_finite()
            || !end.is_finite()
            || start < 0.
            || end <= start
            || requested_sec > 1800.
        {
            return Err(fail(
                EditorSourceErrorKind::InvalidRange,
                EditorSourceStage::Validate,
                None,
                None,
                Some("invalid_bounds"),
            ));
        }
        let relative = relative_output(&request.out_path.replace('\\', "/")).map_err(|_| {
            fail(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                None,
                None,
                Some("output_path"),
            )
        })?;
        fs::create_dir_all(&self.config.clips_dir).map_err(|_| {
            fail(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                None,
                None,
                Some("output_dir"),
            )
        })?;
        let root = self.config.clips_dir.canonicalize().map_err(|_| {
            fail(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                None,
                None,
                Some("output_root"),
            )
        })?;
        let dest = destination_in(&root, &relative).map_err(|_| {
            fail(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                None,
                None,
                Some("output_dest"),
            )
        })?;
        let attempt_budget = editor_source_attempt_budget(requested_sec);
        let total_budget = editor_source_work_budget(requested_sec);
        let mut known_source_duration = None;
        let direct_tmp = tempfile::Builder::new()
            .suffix(".mp4")
            .tempfile_in(dest.parent().unwrap())
            .map_err(|_| {
                fail(
                    EditorSourceErrorKind::DownloadFailed,
                    EditorSourceStage::Direct,
                    None,
                    None,
                    Some("temp_file"),
                )
            })?;
        let (direct_kind, direct_note) = match self
            .direct_editor_preview_with_meta(
                &request.url,
                (start, end),
                direct_tmp.path(),
                attempt_budget,
                &mut known_source_duration,
                cancel,
            )
            .await
        {
            Ok((info, reached_eof, source_dims)) => {
                direct_tmp.persist(&dest).map_err(|_| {
                    fail(
                        EditorSourceErrorKind::DownloadFailed,
                        EditorSourceStage::Direct,
                        Some(info.duration),
                        known_source_duration,
                        Some("persist_failed"),
                    )
                })?;
                return Ok(EditorSourceResult {
                    file: relative.to_string_lossy().replace('\\', "/"),
                    duration_sec: info.duration,
                    width: info.width,
                    height: info.height,
                    source_display_width: source_dims.map(|(w, _)| w),
                    source_display_height: source_dims.map(|(_, h)| h),
                    source_display_pre_encode: source_dims.is_some(),
                    reached_eof,
                    proxy_segments: None,
                });
            }
            Err(direct_err) => {
                drop(direct_tmp);
                if cancel.is_cancelled() {
                    return Err(fail(
                        EditorSourceErrorKind::Cancelled,
                        EditorSourceStage::Direct,
                        None,
                        known_source_duration,
                        None,
                    ));
                }
                if let Some(typed) = direct_err.downcast_ref::<EditorSourceError>() {
                    if matches!(
                        typed.kind,
                        EditorSourceErrorKind::Cancelled
                            | EditorSourceErrorKind::LiveUnsupported
                            | EditorSourceErrorKind::InvalidRange
                    ) {
                        return Err(EditorSourceError {
                            elapsed_sec: started.elapsed().as_secs_f64(),
                            ..*typed
                        }
                        .into());
                    }
                }
                classify_editor_source_err(&direct_err)
            }
        };

        let remaining = total_budget.saturating_sub(started.elapsed());
        let fallback_budget = attempt_budget.min(remaining.saturating_sub(Duration::from_secs(30)));
        if fallback_budget < Duration::from_secs(15) {
            return Err(fail(
                EditorSourceErrorKind::Timeout,
                EditorSourceStage::Fallback,
                None,
                known_source_duration,
                Some(direct_note),
            ));
        }
        let dir = self.workdir("editor-source-").map_err(|_| {
            fail(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Fallback,
                None,
                known_source_duration,
                Some("workdir"),
            )
        })?;
        let source = match self
            .editor_source_section(
                &request.url,
                dir.path(),
                (start, end),
                fallback_budget,
                cancel,
            )
            .await
        {
            Ok(path) => path,
            Err(sec_err) => {
                if cancel.is_cancelled() {
                    return Err(fail(
                        EditorSourceErrorKind::Cancelled,
                        EditorSourceStage::Fallback,
                        None,
                        known_source_duration,
                        None,
                    ));
                }
                let (kind, note) = classify_editor_source_err(&sec_err);
                let merged_note = if kind == EditorSourceErrorKind::Timeout
                    && direct_kind == EditorSourceErrorKind::Timeout
                {
                    "direct_and_fallback_timeout"
                } else {
                    note
                };
                return Err(fail(
                    kind,
                    EditorSourceStage::Fallback,
                    None,
                    known_source_duration,
                    Some(merged_note),
                ));
            }
        };
        let fallback_tmp = tempfile::Builder::new()
            .suffix(".mp4")
            .tempfile_in(dest.parent().unwrap())
            .map_err(|_| {
                fail(
                    EditorSourceErrorKind::DownloadFailed,
                    EditorSourceStage::Fallback,
                    None,
                    known_source_duration,
                    Some("temp_file"),
                )
            })?;
        let encode_budget =
            Duration::from_secs(((30. + requested_sec * 0.35).ceil() as u64).clamp(120, 600));
        let pre_encode_dims = tools::probe_media_cancel(&self.config.tools.ffprobe, &source, cancel)
            .await
            .ok()
            .map(|s| (s.display_width, s.display_height));
        let info = match self
            .remux_editor_preview(&source, requested_sec, fallback_tmp.path(), cancel)
            .await
        {
            Ok(info) => info,
            Err(_) => {
                if cancel.is_cancelled() {
                    return Err(fail(
                        EditorSourceErrorKind::Cancelled,
                        EditorSourceStage::Fallback,
                        None,
                        known_source_duration,
                        None,
                    ));
                }
                match self
                    .encode_local_preview(
                        &source,
                        0.,
                        requested_sec,
                        fallback_tmp.path(),
                        encode_budget,
                        cancel,
                    )
                    .await
                {
                    Ok(info) => info,
                    Err(enc_err) => {
                        let (kind, note) = classify_editor_source_err(&enc_err);
                        return Err(fail(
                            kind,
                            EditorSourceStage::Fallback,
                            None,
                            known_source_duration,
                            Some(note),
                        ));
                    }
                }
            }
        };
        if known_source_duration.is_none()
            && info.duration + editor_source_cache::EOF_TOLERANCE_SEC < requested_sec
        {
            known_source_duration = self
                .source_duration_secs(&request.url, None, cancel)
                .await
                .map_err(|err| {
                    let (kind, note) = classify_editor_source_err(&err);
                    fail(
                        kind,
                        EditorSourceStage::Fallback,
                        Some(info.duration),
                        None,
                        Some(note),
                    )
                })?;
        }
        let reached_eof =
            match verify_editor_source_duration(start, end, info.duration, known_source_duration) {
                Ok(eof) => eof,
                Err(kind) => {
                    return Err(fail(
                        kind,
                        EditorSourceStage::Fallback,
                        Some(info.duration),
                        known_source_duration,
                        Some(direct_note),
                    ));
                }
            };
        fallback_tmp.persist(&dest).map_err(|_| {
            fail(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Fallback,
                Some(info.duration),
                known_source_duration,
                Some("persist_failed"),
            )
        })?;
        Ok(EditorSourceResult {
            file: relative.to_string_lossy().replace('\\', "/"),
            duration_sec: info.duration,
            width: info.width,
            height: info.height,
            source_display_width: pre_encode_dims.map(|(w, _)| w),
            source_display_height: pre_encode_dims.map(|(_, h)| h),
            source_display_pre_encode: pre_encode_dims.is_some(),
            reached_eof,
            proxy_segments: None,
        })
    }

    async fn run_editor_source_multipart(
        &self,
        request: &EditorSourceRequest,
        cancel: &CancellationToken,
    ) -> Result<EditorSourceResult> {
        let started = std::time::Instant::now();
        let raw_segments = request.segments.as_deref().unwrap_or_default();
        let mut requested_sec = request.expected_duration_sec();
        let make_err =
            |kind, stage, req_sec: f64, actual_sec, source_duration_sec, note| -> anyhow::Error {
                EditorSourceError {
                    kind,
                    stage,
                    requested_sec: req_sec,
                    actual_sec,
                    source_duration_sec,
                    elapsed_sec: started.elapsed().as_secs_f64(),
                    note,
                }
                .into()
            };
        if cancel.is_cancelled() {
            return Err(make_err(
                EditorSourceErrorKind::Cancelled,
                EditorSourceStage::Validate,
                requested_sec,
                None,
                None,
                None,
            ));
        }
        if validate_url(&request.url).is_err() {
            return Err(make_err(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                requested_sec,
                None,
                None,
                Some("invalid_url"),
            ));
        }
        let Some(segments) = (raw_segments.len() >= 2)
            .then(|| MediaCutSegment::canonicalize_list(raw_segments, None))
            .flatten()
        else {
            return Err(make_err(
                EditorSourceErrorKind::InvalidRange,
                EditorSourceStage::Validate,
                requested_sec,
                None,
                None,
                Some("invalid_bounds"),
            ));
        };
        let total_sec: f64 = segments.iter().map(|s| s.end_sec - s.start_sec).sum();
        requested_sec = total_sec;
        if !total_sec.is_finite() || total_sec <= 0. || total_sec > 1800. + 1e-6 {
            return Err(make_err(
                EditorSourceErrorKind::InvalidRange,
                EditorSourceStage::Validate,
                requested_sec,
                None,
                None,
                Some("invalid_bounds"),
            ));
        }
        let relative = relative_output(&request.out_path.replace('\\', "/")).map_err(|_| {
            make_err(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                requested_sec,
                None,
                None,
                Some("output_path"),
            )
        })?;
        fs::create_dir_all(&self.config.clips_dir).map_err(|_| {
            make_err(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                requested_sec,
                None,
                None,
                Some("output_dir"),
            )
        })?;
        let root = self.config.clips_dir.canonicalize().map_err(|_| {
            make_err(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                requested_sec,
                None,
                None,
                Some("output_root"),
            )
        })?;
        let dest = destination_in(&root, &relative).map_err(|_| {
            make_err(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                requested_sec,
                None,
                None,
                Some("output_dest"),
            )
        })?;
        let workdir = self.workdir("editor-source-multi-").map_err(|_| {
            make_err(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Validate,
                requested_sec,
                None,
                None,
                Some("workdir"),
            )
        })?;
        let render_cache = RenderJobCacheCtx {
            scope: self
                .resolve_render_cache_scope_str(request.editor_source_cache_scope.as_deref()),
            is_live_dvr: false,
            root: render_source_cache::cache_root_for(&root, &self.config.render_source_cache),
            limits: CacheLimits::from_policy(&self.config.render_source_cache),
        };
        let editor_cache_scope = match render_cache.scope.as_ref() {
            Some(RenderSourceCacheScope::ServerOwner(scope)) => Some(scope.as_str()),
            _ => None,
        };
        let verified_seeds = editor_source_cache::find_verified_entries(
            &root,
            &request.url,
            None,
            editor_cache_scope,
        );
        let total_budget = editor_source_work_budget(requested_sec);
        let mut known_source_duration = None;

        struct AcquiredPart {
            path: PathBuf,
            timing: AcquiredSourceTiming,
            info: tools::MediaInfo,
            source_display_dims: Option<(u32, u32)>,
            effective_seg: MediaCutSegment,
            reached_eof: bool,
        }

        let mut parts: Vec<AcquiredPart> = Vec::with_capacity(segments.len());
        for (idx, seg) in segments.iter().copied().enumerate() {
            if cancel.is_cancelled() {
                return Err(make_err(
                    EditorSourceErrorKind::Cancelled,
                    EditorSourceStage::Direct,
                    requested_sec,
                    None,
                    known_source_duration,
                    None,
                ));
            }
            let prefix = format!("rsc-{idx:02}");
            if let Ok(Some(acq)) = self
                .lookup_render_cache_primary_section(
                    &render_cache,
                    &request.url,
                    workdir.path(),
                    &prefix,
                    (seg.start_sec, seg.end_sec),
                    cancel,
                )
                .await
            {
                if let Ok(info) =
                    tools::probe_media_cancel(&self.config.tools.ffprobe, &acq.path, cancel).await
                {
                    if info.width > 0
                        && info.height > 0
                        && info.duration > 0.
                        && primary_cut_inputs(
                            &acq.path,
                            &[seg],
                            acq.timing.playback_origin_sec().max(0.),
                            info,
                            acq.timing.verified(),
                            editor_source_cache::EOF_TOLERANCE_SEC,
                        )
                        .is_ok()
                    {
                        parts.push(AcquiredPart {
                            path: acq.path,
                            timing: acq.timing,
                            info,
                            source_display_dims: Some((info.display_width, info.display_height)),
                            effective_seg: seg,
                            reached_eof: false,
                        });
                        continue;
                    }
                }
            }
            if let Some(seed) = verified_seeds.iter().find(|entry| {
                entry.start_sec <= seg.start_sec + 0.05
                    && (entry.end_sec >= seg.end_sec - 0.05 || entry.reached_eof)
            }) {
                if let Ok(info) =
                    tools::probe_media_cancel(&self.config.tools.ffprobe, &seed.path, cancel).await
                {
                    if info.width > 0
                        && info.height > 0
                        && info.duration > 0.
                        && seed.start_sec + info.duration + 0.1 >= seg.end_sec
                    {
                        let seed_dims = if seed.source_display_pre_encode {
                            seed.source_display_width.zip(seed.source_display_height)
                        } else {
                            None
                        };
                        parts.push(AcquiredPart {
                            path: seed.path.clone(),
                            timing: AcquiredSourceTiming::LegacyOrigin {
                                source_origin_sec: seed.start_sec,
                            },
                            info,
                            source_display_dims: seed_dims,
                            effective_seg: seg,
                            reached_eof: seed.reached_eof,
                        });
                        continue;
                    }
                }
            }
            let dl_path = workdir.path().join(format!("net-{idx:02}.mp4"));
            let (info, seg_eof, source_dims) = self
                .fetch_single_editor_source_segment(
                    &request.url,
                    (seg.start_sec, seg.end_sec),
                    &dl_path,
                    started,
                    total_budget,
                    requested_sec,
                    &mut known_source_duration,
                    cancel,
                )
                .await?;
            let _ = persist_single_editor_cache_seed(
                &root,
                &request.url,
                seg.start_sec,
                seg.end_sec,
                &dl_path,
                info.duration,
                seg_eof,
                editor_cache_scope,
                source_dims,
            );
            let effective_end = if seg_eof && info.duration + 0.05 < seg.end_sec - seg.start_sec {
                crate::models::round_editor_ms(seg.start_sec + info.duration)
            } else {
                seg.end_sec
            };
            if effective_end - seg.start_sec < 0.2 - 1e-9
                || MediaCutSegment::frames(seg.start_sec, effective_end) < 6
            {
                return Err(make_err(
                    EditorSourceErrorKind::InvalidRange,
                    EditorSourceStage::Validate,
                    requested_sec,
                    Some(info.duration),
                    known_source_duration,
                    Some("start_past_eof"),
                ));
            }
            parts.push(AcquiredPart {
                path: dl_path,
                timing: AcquiredSourceTiming::LegacyOrigin {
                    source_origin_sec: seg.start_sec,
                },
                info,
                source_display_dims: source_dims,
                effective_seg: MediaCutSegment {
                    start_sec: seg.start_sec,
                    end_sec: effective_end,
                },
                reached_eof: seg_eof,
            });
        }

        let mut max_w = 0u32;
        let mut max_h = 0u32;
        let mut verified_display_dims: Option<(u32, u32)> = None;
        let mut cut_inputs = Vec::with_capacity(parts.len());
        let mut effective_segments = Vec::with_capacity(parts.len());
        let mut any_eof = false;
        for part in &parts {
            max_w = max_w.max(part.info.width);
            max_h = max_h.max(part.info.height);
            if let Some((dw, dh)) = part.source_display_dims {
                verified_display_dims = Some(match verified_display_dims {
                    Some((pw, ph)) => (pw.max(dw), ph.max(dh)),
                    None => (dw, dh),
                });
            }
            any_eof |= part.reached_eof;
            effective_segments.push(part.effective_seg);
            let inputs = primary_cut_inputs(
                &part.path,
                std::slice::from_ref(&part.effective_seg),
                part.timing.playback_origin_sec().max(0.),
                part.info,
                part.timing.verified(),
                editor_source_cache::EOF_TOLERANCE_SEC,
            )
            .map_err(|_| {
                make_err(
                    EditorSourceErrorKind::Truncated,
                    EditorSourceStage::Validate,
                    requested_sec,
                    Some(part.info.duration),
                    known_source_duration,
                    Some("segment_coverage_short"),
                )
            })?;
            cut_inputs.extend(inputs);
        }

        let canvas = preview_canvas_size(max_w, max_h);
        let stitch_tmp = tempfile::Builder::new()
            .suffix(".mp4")
            .tempfile_in(dest.parent().unwrap())
            .map_err(|_| {
                make_err(
                    EditorSourceErrorKind::DownloadFailed,
                    EditorSourceStage::Fallback,
                    requested_sec,
                    None,
                    known_source_duration,
                    Some("temp_file"),
                )
            })?;
        let encode_budget =
            Duration::from_secs(((45. + requested_sec * 0.45).ceil() as u64).clamp(120, 600));
        let out_info = self
            .stitch_editor_preview_segments(
                &cut_inputs,
                canvas,
                stitch_tmp.path(),
                encode_budget,
                cancel,
            )
            .await
            .map_err(|err| {
                if cancel.is_cancelled() {
                    return make_err(
                        EditorSourceErrorKind::Cancelled,
                        EditorSourceStage::Fallback,
                        requested_sec,
                        None,
                        known_source_duration,
                        None,
                    );
                }
                let (kind, note) = classify_editor_source_err(&err);
                make_err(
                    kind,
                    EditorSourceStage::Fallback,
                    requested_sec,
                    None,
                    known_source_duration,
                    Some(note),
                )
            })?;
        stitch_tmp.persist(&dest).map_err(|_| {
            make_err(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Fallback,
                requested_sec,
                Some(out_info.duration),
                known_source_duration,
                Some("persist_failed"),
            )
        })?;
        let proxy_segments = EditorSourceSegmentMap::build_list(&effective_segments);
        Ok(EditorSourceResult {
            file: relative.to_string_lossy().replace('\\', "/"),
            duration_sec: out_info.duration,
            width: out_info.width,
            height: out_info.height,
            source_display_width: verified_display_dims.map(|(w, _)| w),
            source_display_height: verified_display_dims.map(|(_, h)| h),
            source_display_pre_encode: verified_display_dims.is_some(),
            reached_eof: any_eof,
            proxy_segments: Some(proxy_segments),
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn fetch_single_editor_source_segment(
        &self,
        url: &str,
        (start, end): (f64, f64),
        dest: &Path,
        job_started: std::time::Instant,
        total_budget: Duration,
        total_requested_sec: f64,
        known_source_duration: &mut Option<f64>,
        cancel: &CancellationToken,
    ) -> Result<(tools::MediaInfo, bool, Option<(u32, u32)>)> {
        let seg_span = (end - start).max(0.2);
        let fail = |kind, stage, actual_sec, src_dur, note| -> anyhow::Error {
            EditorSourceError {
                kind,
                stage,
                requested_sec: total_requested_sec,
                actual_sec,
                source_duration_sec: src_dur,
                elapsed_sec: job_started.elapsed().as_secs_f64(),
                note,
            }
            .into()
        };
        let remaining = total_budget.saturating_sub(job_started.elapsed());
        if remaining < Duration::from_secs(15) {
            return Err(fail(
                EditorSourceErrorKind::Timeout,
                EditorSourceStage::Direct,
                None,
                *known_source_duration,
                Some("segment_budget_exhausted"),
            ));
        }
        let attempt_budget = editor_source_attempt_budget(seg_span).min(remaining);
        let direct_tmp = tempfile::Builder::new()
            .suffix(".mp4")
            .tempfile_in(dest.parent().unwrap())
            .map_err(|_| {
                fail(
                    EditorSourceErrorKind::DownloadFailed,
                    EditorSourceStage::Direct,
                    None,
                    *known_source_duration,
                    Some("temp_file"),
                )
            })?;
        let (direct_kind, direct_note) = match self
            .direct_editor_preview_with_meta(
                url,
                (start, end),
                direct_tmp.path(),
                attempt_budget,
                known_source_duration,
                cancel,
            )
            .await
        {
            Ok((info, reached_eof, source_dims)) => {
                direct_tmp.persist(dest).map_err(|_| {
                    fail(
                        EditorSourceErrorKind::DownloadFailed,
                        EditorSourceStage::Direct,
                        Some(info.duration),
                        *known_source_duration,
                        Some("persist_failed"),
                    )
                })?;
                return Ok((info, reached_eof, source_dims));
            }
            Err(direct_err) => {
                drop(direct_tmp);
                if cancel.is_cancelled() {
                    return Err(fail(
                        EditorSourceErrorKind::Cancelled,
                        EditorSourceStage::Direct,
                        None,
                        *known_source_duration,
                        None,
                    ));
                }
                if let Some(typed) = direct_err.downcast_ref::<EditorSourceError>() {
                    if matches!(
                        typed.kind,
                        EditorSourceErrorKind::Cancelled
                            | EditorSourceErrorKind::LiveUnsupported
                            | EditorSourceErrorKind::InvalidRange
                    ) {
                        return Err(EditorSourceError {
                            requested_sec: total_requested_sec,
                            elapsed_sec: job_started.elapsed().as_secs_f64(),
                            ..*typed
                        }
                        .into());
                    }
                }
                classify_editor_source_err(&direct_err)
            }
        };

        let remaining = total_budget.saturating_sub(job_started.elapsed());
        let fallback_budget = editor_source_attempt_budget(seg_span)
            .min(remaining.saturating_sub(Duration::from_secs(15)));
        if fallback_budget < Duration::from_secs(15) {
            return Err(fail(
                EditorSourceErrorKind::Timeout,
                EditorSourceStage::Fallback,
                None,
                *known_source_duration,
                Some(direct_note),
            ));
        }
        let dir = self.workdir("editor-source-seg-").map_err(|_| {
            fail(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Fallback,
                None,
                *known_source_duration,
                Some("workdir"),
            )
        })?;
        let source = match self
            .editor_source_section(url, dir.path(), (start, end), fallback_budget, cancel)
            .await
        {
            Ok(path) => path,
            Err(sec_err) => {
                if cancel.is_cancelled() {
                    return Err(fail(
                        EditorSourceErrorKind::Cancelled,
                        EditorSourceStage::Fallback,
                        None,
                        *known_source_duration,
                        None,
                    ));
                }
                let (kind, note) = classify_editor_source_err(&sec_err);
                let merged_note = if kind == EditorSourceErrorKind::Timeout
                    && direct_kind == EditorSourceErrorKind::Timeout
                {
                    "direct_and_fallback_timeout"
                } else {
                    note
                };
                return Err(fail(
                    kind,
                    EditorSourceStage::Fallback,
                    None,
                    *known_source_duration,
                    Some(merged_note),
                ));
            }
        };
        let fallback_tmp = tempfile::Builder::new()
            .suffix(".mp4")
            .tempfile_in(dest.parent().unwrap())
            .map_err(|_| {
                fail(
                    EditorSourceErrorKind::DownloadFailed,
                    EditorSourceStage::Fallback,
                    None,
                    *known_source_duration,
                    Some("temp_file"),
                )
            })?;
        let encode_budget =
            Duration::from_secs(((30. + seg_span * 0.35).ceil() as u64).clamp(120, 600));
        let pre_encode_dims = tools::probe_media_cancel(&self.config.tools.ffprobe, &source, cancel)
            .await
            .ok()
            .map(|s| (s.display_width, s.display_height));
        let info = match self
            .remux_editor_preview(&source, seg_span, fallback_tmp.path(), cancel)
            .await
        {
            Ok(info) => info,
            Err(_) => {
                if cancel.is_cancelled() {
                    return Err(fail(
                        EditorSourceErrorKind::Cancelled,
                        EditorSourceStage::Fallback,
                        None,
                        *known_source_duration,
                        None,
                    ));
                }
                self.encode_local_preview(
                    &source,
                    0.,
                    seg_span,
                    fallback_tmp.path(),
                    encode_budget,
                    cancel,
                )
                .await
                .map_err(|enc_err| {
                    let (kind, note) = classify_editor_source_err(&enc_err);
                    fail(
                        kind,
                        EditorSourceStage::Fallback,
                        None,
                        *known_source_duration,
                        Some(note),
                    )
                })?
            }
        };
        if known_source_duration.is_none()
            && info.duration + editor_source_cache::EOF_TOLERANCE_SEC < seg_span
        {
            *known_source_duration =
                self.source_duration_secs(url, None, cancel)
                    .await
                    .map_err(|err| {
                        let (kind, note) = classify_editor_source_err(&err);
                        fail(
                            kind,
                            EditorSourceStage::Fallback,
                            Some(info.duration),
                            None,
                            Some(note),
                        )
                    })?;
        }
        let reached_eof =
            verify_editor_source_duration(start, end, info.duration, *known_source_duration)
                .map_err(|kind| {
                    fail(
                        kind,
                        EditorSourceStage::Fallback,
                        Some(info.duration),
                        *known_source_duration,
                        Some(direct_note),
                    )
                })?;
        fallback_tmp.persist(dest).map_err(|_| {
            fail(
                EditorSourceErrorKind::DownloadFailed,
                EditorSourceStage::Fallback,
                Some(info.duration),
                *known_source_duration,
                Some("persist_failed"),
            )
        })?;
        Ok((info, reached_eof, pre_encode_dims))
    }

    async fn lookup_render_cache_primary_section(
        &self,
        cache_ctx: &RenderJobCacheCtx,
        url: &str,
        dir: &Path,
        prefix: &str,
        window: (f64, f64),
        cancel: &CancellationToken,
    ) -> Result<Option<AcquiredMedia>> {
        check_cancel(cancel)?;
        if cache_ctx.limits.max_bytes == 0 || cache_ctx.limits.ttl.is_zero() {
            return Ok(None);
        }
        let Some(scope) = cache_ctx.scope.as_ref() else {
            return Ok(None);
        };
        let Some(kind) = RenderSourceRequestKind::section(window) else {
            return Ok(None);
        };
        let role = RenderSourceRole::Primary;
        let format = render_source_format(role, true);
        let live_filter = if live::supports_url(url) {
            LIVE_MATCH_FILTER
        } else {
            ""
        };
        for exact_cut in [true, false] {
            let preserved_cut_args = preserved_pts_section_cut_args(exact_cut);
            let legacy_cut_args = legacy_section_cut_args(exact_cut);
            let preserved_key_req = CacheKeyRequest {
                scope: Some(scope),
                is_live_dvr: cache_ctx.is_live_dvr,
                url,
                role,
                kind: kind.clone(),
                format_selector: format,
                force_keyframes: exact_cut,
                cut_encode_args: &preserved_cut_args,
                live_match_filter: live_filter,
                tools: &self.config.tools,
                policy: &self.config.render_source_cache,
            };
            let CachePlan::Eligible {
                key_hex: preserved_key_hex,
                group_key_hex,
                snapshot,
            } = render_source_cache::plan_request(&preserved_key_req)
            else {
                return Ok(None);
            };
            let auth_unchanged = || {
                matches!(
                    render_source_cache::plan_request(&preserved_key_req),
                    CachePlan::Eligible {
                        key_hex: post_key,
                        snapshot: post_snapshot,
                        ..
                    } if post_key == preserved_key_hex && post_snapshot == snapshot
                )
            };
            if let Some(hit) = render_source_cache::lookup_exact_with_meta(
                &cache_ctx.root,
                &cache_ctx.limits,
                &preserved_key_hex,
                role,
                &kind,
                dir,
                prefix,
                &self.config.tools.ffprobe,
                false,
                "exact",
                cancel,
            )
            .await?
            {
                if auth_unchanged() {
                    if let Some(cov) = hit.coverage.filter(|cov| cov.covers_window(window)) {
                        return Ok(Some(AcquiredMedia {
                            path: hit.path,
                            timing: AcquiredSourceTiming::Verified(cov),
                            origin: AcquisitionOrigin::CacheHitExact,
                        }));
                    }
                }
                let _ = fs::remove_file(&hit.path);
            }

            let legacy_key_hex = render_source_cache::build_key_from_snapshot(
                scope,
                &snapshot,
                url,
                role,
                &kind,
                format,
                exact_cut,
                &legacy_cut_args,
                live_filter,
            );
            if let Some(hit) = render_source_cache::lookup_exact_with_meta(
                &cache_ctx.root,
                &cache_ctx.limits,
                &legacy_key_hex,
                role,
                &kind,
                dir,
                prefix,
                &self.config.tools.ffprobe,
                false,
                "exact",
                cancel,
            )
            .await?
            {
                if auth_unchanged() {
                    return Ok(Some(AcquiredMedia {
                        path: hit.path,
                        timing: AcquiredSourceTiming::LegacyOrigin {
                            source_origin_sec: window.0,
                        },
                        origin: AcquisitionOrigin::CacheHitExact,
                    }));
                }
                let _ = fs::remove_file(&hit.path);
            }

            if let Some(hit) = render_source_cache::lookup_superset_section_and_pin(
                &cache_ctx.root,
                &cache_ctx.limits,
                &group_key_hex,
                window,
                role,
                &kind,
                dir,
                prefix,
                &self.config.tools.ffprobe,
                None,
                cancel,
            )
            .await?
            {
                if auth_unchanged() {
                    if let Some(cov) = hit.coverage {
                        return Ok(Some(AcquiredMedia {
                            path: hit.path,
                            timing: AcquiredSourceTiming::Verified(cov),
                            origin: AcquisitionOrigin::CacheHitSupersetSection,
                        }));
                    }
                }
                let _ = fs::remove_file(&hit.path);
            }

            if !exact_cut {
                let full_format = render_source_format(role, false);
                let full_key_hex = render_source_cache::build_key_from_snapshot(
                    scope,
                    &snapshot,
                    url,
                    role,
                    &RenderSourceRequestKind::Full,
                    full_format,
                    false,
                    "",
                    live_filter,
                );
                if let Some(hit) = render_source_cache::lookup_superset_full_and_pin(
                    &cache_ctx.root,
                    &cache_ctx.limits,
                    &full_key_hex,
                    window,
                    role,
                    &kind,
                    dir,
                    prefix,
                    &self.config.tools.ffprobe,
                    None,
                    cancel,
                )
                .await?
                {
                    if auth_unchanged() {
                        if let Some(cov) = hit.coverage {
                            return Ok(Some(AcquiredMedia {
                                path: hit.path,
                                timing: AcquiredSourceTiming::Verified(cov),
                                origin: AcquisitionOrigin::CacheHitSupersetFull,
                            }));
                        }
                    }
                    let _ = fs::remove_file(&hit.path);
                }
            }
        }
        Ok(None)
    }

    async fn editor_source_section(
        &self,
        url: &str,
        dir: &Path,
        window: (f64, f64),
        budget: Duration,
        cancel: &CancellationToken,
    ) -> Result<PathBuf> {
        let started = std::time::Instant::now();
        let format = source_format("editor-src", true);
        let cookies = self.effective_cookies_file();
        let mut retried_403 = false;
        loop {
            let budget_left = budget.saturating_sub(started.elapsed());
            if budget_left < Duration::from_secs(5) {
                bail!("yt-dlp: timed out after {}s", budget.as_secs());
            }
            match self
                .download_source_inner_with_options(
                    url,
                    dir,
                    "editor-src",
                    Some(window),
                    true,
                    false,
                    false,
                    format,
                    cookies.as_deref(),
                    budget_left,
                    cancel,
                )
                .await
            {
                Ok(path) => return Ok(path),
                Err(err) => {
                    remove_prefix_files(dir, "editor-src");
                    let msg = err.to_string();
                    if cancel.is_cancelled() || msg.contains("job cancelled") {
                        return Err(err);
                    }
                    if msg.contains("timed out after") {
                        return Err(err);
                    }
                    if !retried_403
                        && msg.contains("403")
                        && budget.saturating_sub(started.elapsed()) >= Duration::from_secs(15)
                    {
                        retried_403 = true;
                        continue;
                    }
                    break;
                }
            }
        }
        let budget_left = budget.saturating_sub(started.elapsed());
        if budget_left < Duration::from_secs(15) {
            bail!("yt-dlp: timed out after {}s", budget.as_secs());
        }
        match self
            .download_source_inner_with_options(
                url,
                dir,
                "editor-src",
                Some(window),
                true,
                true,
                false,
                format,
                cookies.as_deref(),
                budget_left,
                cancel,
            )
            .await
        {
            Ok(path) => Ok(path),
            Err(err) => {
                remove_prefix_files(dir, "editor-src");
                Err(err)
            }
        }
    }

    #[cfg(test)]
    async fn direct_editor_preview(
        &self,
        url: &str,
        (start, end): (f64, f64),
        dest: &Path,
        cancel: &CancellationToken,
    ) -> Result<tools::MediaInfo> {
        let mut known_duration = None;
        let (info, _, _) = self
            .direct_editor_preview_with_meta(
                url,
                (start, end),
                dest,
                editor_source_attempt_budget(end - start),
                &mut known_duration,
                cancel,
            )
            .await?;
        Ok(info)
    }

    /// Probes the selected render-quality stream URL with sanitized HTTP headers to obtain
    /// verified canonical square-pixel display dimensions (SAR + rotation). Returns `None`
    /// whenever ffprobe fails: yt-dlp's `aspect_ratio` is auto-synthesized from coded
    /// width/height and must never be promoted as verified display geometry.
    async fn probe_remote_source_display_dimensions(
        &self,
        info: &serde_json::Value,
        formats: &[serde_json::Value],
        cancel: &CancellationToken,
    ) -> Option<(u32, u32)> {
        let (probe_url, probe_headers) = select_render_quality_video_stream(info, formats)?;
        tools::probe_media_with_headers(
            &self.config.tools.ffprobe,
            Path::new(probe_url),
            probe_headers.as_deref(),
            cancel,
        )
        .await
        .ok()
        .map(|s| (s.display_width, s.display_height))
    }

    async fn direct_editor_preview_with_meta(
        &self,
        url: &str,
        (start, end): (f64, f64),
        dest: &Path,
        attempt_budget: Duration,
        known_source_duration: &mut Option<f64>,
        cancel: &CancellationToken,
    ) -> Result<(tools::MediaInfo, bool, Option<(u32, u32)>)> {
        let started = std::time::Instant::now();
        let requested_sec = end - start;
        let result = tools::run(
            self.ytdlp().args([
                "-j",
                "--skip-download",
                "--no-playlist",
                "--no-warnings",
                "--socket-timeout",
                "15",
                "-f",
                EDITOR_SECTION_FORMAT,
                "--",
                url,
            ]),
            Duration::from_secs(30),
            cancel,
        )
        .await?;
        let info: serde_json::Value = serde_json::from_slice(&result.stdout)?;
        if let Some(duration) = parse_metadata_duration(&info["duration"]) {
            *known_source_duration = Some(duration);
        }
        if info["is_live"].as_bool() == Some(true)
            || matches!(
                info["live_status"].as_str(),
                Some("is_live" | "is_upcoming" | "post_live")
            )
        {
            return Err(EditorSourceError {
                kind: EditorSourceErrorKind::LiveUnsupported,
                stage: EditorSourceStage::Direct,
                requested_sec,
                actual_sec: None,
                source_duration_sec: *known_source_duration,
                elapsed_sec: started.elapsed().as_secs_f64(),
                note: Some("live_unsupported"),
            }
            .into());
        }
        if let Some(vod_dur) = *known_source_duration {
            if vod_dur <= start + 0.05 {
                return Err(EditorSourceError {
                    kind: EditorSourceErrorKind::InvalidRange,
                    stage: EditorSourceStage::Direct,
                    requested_sec,
                    actual_sec: None,
                    source_duration_sec: Some(vod_dur),
                    elapsed_sec: started.elapsed().as_secs_f64(),
                    note: Some("start_past_eof"),
                }
                .into());
            }
        }
        let formats = info["requested_formats"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_else(|| std::slice::from_ref(&info));
        if !(1..=2).contains(&formats.len()) {
            bail!("unexpected editor source format selection");
        }
        let mut cmd = tools::ffmpeg_threaded(&self.config.tools.ffmpeg, self.config.filter_threads);
        cmd.arg("-xerror");
        for format in formats {
            let direct = format["url"]
                .as_str()
                .context("missing editor source URL")?;
            validate_url(direct)?;
            if !matches!(format["protocol"].as_str(), Some("http" | "https")) {
                bail!("editor source is not a progressive HTTP stream");
            }
            if let Some(http_headers) = sanitized_http_headers(format, &info) {
                cmd.arg("-headers").arg(http_headers);
            }
            cmd.args([
                "-protocol_whitelist",
                "http,https,tcp,tls",
                "-reconnect",
                "1",
                "-reconnect_streamed",
                "1",
                "-reconnect_on_network_error",
                "1",
                "-reconnect_delay_max",
                "5",
                "-rw_timeout",
                "30000000",
                "-ss",
                &format!("{start:.6}"),
                // Input-side cap so FFmpeg stops reading a long VOD right after the window.
                "-t",
                &format!("{:.6}", end - start + 2.),
                "-i",
                direct,
            ]);
        }
        let audio = if formats.len() == 2 {
            "1:a:0"
        } else {
            "0:a:0?"
        };
        let source_dims = self
            .probe_remote_source_display_dimensions(&info, formats, cancel)
            .await;
        let result = self
            .encode_editor_preview(cmd, audio, end - start, dest, attempt_budget, cancel)
            .await?;
        self.check_preview_starts(dest, result.has_audio, cancel)
            .await?;
        if known_source_duration.is_none()
            && result.duration + editor_source_cache::EOF_TOLERANCE_SEC < requested_sec
        {
            *known_source_duration = self.source_duration_secs(url, None, cancel).await?;
        }
        let reached_eof = match verify_editor_source_duration(
            start,
            end,
            result.duration,
            *known_source_duration,
        ) {
            Ok(eof) => eof,
            Err(kind) => {
                return Err(EditorSourceError {
                    kind,
                    stage: EditorSourceStage::Direct,
                    requested_sec,
                    actual_sec: Some(result.duration),
                    source_duration_sec: *known_source_duration,
                    elapsed_sec: started.elapsed().as_secs_f64(),
                    note: Some("direct_truncated"),
                }
                .into());
            }
        };
        Ok((result, reached_eof, source_dims))
    }

    async fn check_preview_starts(
        &self,
        dest: &Path,
        has_audio: bool,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let video_start = self
            .stream_start(dest, "v:0", cancel)
            .await?
            .context("missing preview video timestamp")?;
        if video_start.abs() > 0.05 {
            bail!("editor preview video does not start at zero");
        }
        if has_audio {
            let audio_start = self
                .stream_start(dest, "a:0", cancel)
                .await?
                .context("missing preview audio timestamp")?;
            if (video_start - audio_start).abs() > 0.05 {
                bail!("editor preview audio is out of sync");
            }
        }
        Ok(())
    }

    /// Stream-copies an already browser-ready section (H.264 yuv420p <=720p, AAC) so the
    /// fallback encodes once. Errors mean the caller must re-encode.
    async fn remux_editor_preview(
        &self,
        path: &Path,
        duration: f64,
        dest: &Path,
        cancel: &CancellationToken,
    ) -> Result<tools::MediaInfo> {
        let out = tools::run(
            Command::new(&self.config.tools.ffprobe)
                .args([
                    "-v",
                    "error",
                    "-show_entries",
                    "stream=codec_type,codec_name,pix_fmt,width,height",
                    "-of",
                    "json",
                ])
                .arg(path),
            Duration::from_secs(20),
            cancel,
        )
        .await?;
        let probe: serde_json::Value = serde_json::from_slice(&out.stdout)?;
        let streams = probe["streams"].as_array().context("no streams")?;
        let ready = streams.iter().all(|s| match s["codec_type"].as_str() {
            Some("video") => {
                let dim = |k: &str, max: u64| {
                    s[k].as_u64()
                        .is_some_and(|n| n > 0 && n <= max && n % 2 == 0)
                };
                s["codec_name"] == "h264"
                    && s["pix_fmt"] == "yuv420p"
                    && dim("width", 1280)
                    && dim("height", 720)
            }
            Some("audio") => s["codec_name"] == "aac",
            _ => true,
        });
        if !ready {
            bail!("editor section needs a browser re-encode");
        }
        let mut cmd = tools::ffmpeg_threaded(&self.config.tools.ffmpeg, self.config.filter_threads);
        cmd.arg("-i")
            .arg(path)
            .args([
                "-map",
                "0:v:0",
                "-map",
                "0:a:0?",
                "-c",
                "copy",
                "-t",
                &format!("{duration:.6}"),
                "-movflags",
                "+faststart",
                "-sn",
                "-f",
                "mp4",
            ])
            .arg(dest);
        tools::run(&mut cmd, Duration::from_secs(60), cancel).await?;
        let info = tools::probe_media_cancel(&self.config.tools.ffprobe, dest, cancel).await?;
        if info.duration <= 0. {
            bail!("empty editor preview remux");
        }
        self.check_preview_starts(dest, info.has_audio, cancel)
            .await?;
        Ok(info)
    }

    async fn encode_local_preview(
        &self,
        path: &Path,
        start: f64,
        duration: f64,
        dest: &Path,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<tools::MediaInfo> {
        let mut cmd = tools::ffmpeg_threaded(&self.config.tools.ffmpeg, self.config.filter_threads);
        cmd.args(["-ss", &format!("{start:.6}"), "-i"]).arg(path);
        self.encode_editor_preview(cmd, "0:a:0?", duration, dest, timeout, cancel)
            .await
    }

    async fn encode_editor_preview(
        &self,
        mut cmd: Command,
        audio: &str,
        duration: f64,
        dest: &Path,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<tools::MediaInfo> {
        cmd.args([
            "-vf",
            EDITOR_PREVIEW_FILTER,
            "-map",
            "0:v:0",
            "-map",
            audio,
            "-t",
            &format!("{duration:.6}"),
        ]);
        cmd.args(EDITOR_PREVIEW_VIDEO)
            .args([
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-movflags",
                "+faststart",
                "-sn",
                "-f",
                "mp4",
            ])
            .arg(dest);
        tools::run(&mut cmd, timeout, cancel).await?;
        let info = tools::probe_media_cancel(&self.config.tools.ffprobe, dest, cancel).await?;
        if info.duration <= 0.
            || info.width % 2 != 0
            || info.height % 2 != 0
            || info.width > 1280
            || info.height > 720
        {
            bail!("Output editor sumber tidak valid untuk browser");
        }
        Ok(info)
    }

    async fn try_seed_editor_preview(
        &self,
        root: &Path,
        seed: PreviewSeed<'_>,
        budget: &mut Duration,
        deadline_ms: Option<u64>,
        cancel: &CancellationToken,
    ) {
        let timeout = remaining_budget(deadline_ms).map_or(*budget, |left| {
            (*budget).min(left.saturating_sub(Duration::from_secs(30)))
        });
        if timeout.is_zero() || cancel.is_cancelled() {
            return;
        }
        let started = std::time::Instant::now();
        let result = tokio::time::timeout(
            timeout,
            self.seed_editor_preview(root, seed, timeout, cancel),
        )
        .await;
        *budget = budget.saturating_sub(started.elapsed());
        if !matches!(result, Ok(Ok(()))) {
            log::debug!("Could not seed editor preview: {result:?}");
        }
    }

    async fn seed_editor_preview(
        &self,
        root: &Path,
        seed: PreviewSeed<'_>,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let (start, end) = seed.window;
        let limit = start + seed.max_span();
        let covered_end = end.min(limit);
        if covered_end <= start {
            return Ok(());
        }
        let cache = destination_in(
            root,
            &Path::new(editor_source_cache::CACHE_DIRECTORY).join("placeholder"),
        )?;
        let cache = cache.parent().unwrap();
        editor_source_cache::prune(cache)?;
        let fingerprint = editor_source_cache::fingerprint(
            seed.url,
            start,
            covered_end,
            seed.secondary_id,
            seed.workspace_scope,
        );
        let target = cache.join(&fingerprint);
        if target.exists() {
            return Ok(());
        }
        check_cancel(cancel)?;
        let Some(_stripe_lock) = editor_source_cache::try_lock_seed_stripe(cache, &fingerprint)?
        else {
            return Ok(());
        };
        if target.exists() {
            return Ok(());
        }
        let dir = tempfile::Builder::new()
            .prefix(".seed-")
            .tempdir_in(cache)?;
        let video = dir.path().join("source.mp4");
        let pre_encode_dims =
            tools::probe_media_cancel(&self.config.tools.ffprobe, seed.path, cancel)
                .await
                .ok()
                .map(|s| (s.display_width, s.display_height));
        let info = self
            .encode_local_preview(
                seed.path,
                (start - seed.input_origin).max(0.),
                covered_end - start,
                &video,
                timeout,
                cancel,
            )
            .await?;
        let key_start_sec = editor_source_cache::round_sec(start);
        let key_end_sec = editor_source_cache::round_sec(covered_end);
        let reached_eof = seed.reached_eof && covered_end >= end;
        let (src_dw, src_dh) = pre_encode_dims.unwrap_or((info.display_width, info.display_height));
        let meta = CacheMeta {
            url: seed.url,
            start_sec: key_start_sec,
            end_sec: editor_source_cache::round_sec(covered_end.min(start + info.duration)),
            key_start_sec,
            key_end_sec,
            duration_sec: info.duration,
            reached_eof,
            eof_verified: reached_eof,
            secondary_clip_id: seed.secondary_id.filter(|id| !id.is_empty()),
            workspace_scope: seed.workspace_scope,
            source_display_width: Some(src_dw),
            source_display_height: Some(src_dh),
            source_display_pre_encode: pre_encode_dims.is_some(),
        };
        if meta.end_sec <= meta.start_sec {
            return Ok(());
        }
        let metadata = dir.path().join("meta.json");
        fs::write(&metadata, serde_json::to_vec(&meta)?)?;
        editor_source_cache::readable(dir.path(), 0o755)?;
        editor_source_cache::readable(&metadata, 0o644)?;
        editor_source_cache::readable(&video, 0o644)?;
        match fs::rename(dir.path(), &target) {
            Ok(()) => editor_source_cache::prune(cache)?,
            Err(_) if target.is_dir() => {}
            Err(err) => return Err(err.into()),
        }
        Ok(())
    }

    pub async fn run_capture_frame(
        &self,
        request: &CaptureFrameRequest,
        cancel: &CancellationToken,
    ) -> Result<CaptureFrameResult> {
        check_cancel(cancel)?;
        if !request.at_sec.is_finite() || request.at_sec < 0. {
            bail!("Timestamp frame tidak valid");
        }
        let normalized = request.out_path.replace('\\', "/");
        let relative = relative_output(&normalized)?;
        fs::create_dir_all(&self.config.clips_dir)?;
        let root = self.config.clips_dir.canonicalize()?;
        let dest = destination_in(&root, &relative)?;
        let dir = self.workdir("capture-")?;
        let (source, offset) = if request.kind == MediaSourceKind::Url {
            let url = request
                .url
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| anyhow!("URL video wajib diisi"))?;
            let off = (request.at_sec - 1.).max(0.);
            let path = match self
                .section(
                    url,
                    dir.path(),
                    "capture-src",
                    (off, request.at_sec + 3.),
                    false,
                    Duration::from_secs(120),
                    None,
                    cancel,
                )
                .await
            {
                Ok(p) => (p, off),
                Err(err) => {
                    let msg = err.to_string();
                    self.require_short_full_fallback(url, None, &msg, cancel)
                        .await?;
                    let p = self
                        .download_source(
                            url,
                            dir.path(),
                            "capture-src",
                            None,
                            Duration::from_secs(300),
                            cancel,
                        )
                        .await?;
                    (p, 0.)
                }
            };
            path
        } else {
            let rel = request
                .file_path
                .as_deref()
                .ok_or_else(|| anyhow!("filePath lokal wajib diisi"))?;
            (
                split_screen::resolve_local_media_path(&self.config.clips_dir, rel)?,
                0.,
            )
        };
        let info = tools::probe_media_cancel(&self.config.tools.ffprobe, &source, cancel).await?;
        let seek = (request.at_sec - offset)
            .max(0.)
            .min((info.duration - 1. / info.fps.max(1.)).max(0.));
        let is_png = dest
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("png"));
        let tmp = tempfile::Builder::new()
            .suffix(if is_png { ".png" } else { ".jpg" })
            .tempfile_in(dest.parent().unwrap())?;
        let mut cmd = tools::ffmpeg(&self.config.tools.ffmpeg);
        cmd.args(["-ss", &format!("{seek:.6}"), "-i"])
            .arg(&source)
            .args(["-map", "0:v:0", "-frames:v", "1", "-update", "1"]);
        if !is_png {
            cmd.args(["-q:v", "2"]);
        }
        tools::run(cmd.arg(tmp.path()), Duration::from_secs(30), cancel).await?;
        let meta = fs::metadata(tmp.path())?;
        if meta.len() == 0 {
            bail!("Gagal mengekstrak frame dari video");
        }
        let (width, height) =
            image::image_dimensions(tmp.path()).context("Frame hasil ekstrak tidak valid")?;
        let size_bytes = meta.len();
        tmp.persist(&dest)?;
        Ok(CaptureFrameResult {
            file: relative.to_string_lossy().replace('\\', "/"),
            mime_type: if is_png {
                "image/png".into()
            } else {
                "image/jpeg".into()
            },
            width,
            height,
            size_bytes,
        })
    }

    pub async fn run_find_moment(
        &self,
        request: &FindMomentRequest,
        cancel: &CancellationToken,
    ) -> Result<FindMomentResult> {
        self.find_moment_inner(request, false, cancel)
            .await
            .map(|out| out.result)
    }

    pub(crate) async fn find_moment_for_broll(
        &self,
        request: &FindMomentRequest,
        cancel: &CancellationToken,
    ) -> Result<BrollFindMomentOutput> {
        self.find_moment_inner(request, true, cancel).await
    }

    async fn find_moment_inner(
        &self,
        request: &FindMomentRequest,
        align_broll_source: bool,
        cancel: &CancellationToken,
    ) -> Result<BrollFindMomentOutput> {
        use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
        check_cancel(cancel)?;
        if request.kind == MediaSourceKind::Url {
            if let Some(url) = request.url.as_deref() {
                live::status(&self.config.tools, url, cancel)
                    .await?
                    .require_recording()?;
            }
        }
        let llm = self
            .llm
            .as_ref()
            .ok_or_else(|| anyhow!("LLM belum dikonfigurasi"))?;
        let prompt = request.prompt.trim();
        if prompt.is_empty() {
            bail!("Prompt pencarian momen wajib diisi");
        }
        let target = request
            .target_duration_sec
            .filter(|v| v.is_finite() && *v >= 2.)
            .unwrap_or(15.0);
        let dir = self.workdir("find-moment-")?;
        let mut meta_dur = None;
        let (local_path, aligned_remote) = if request.kind == MediaSourceKind::Url {
            let url = request
                .url
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| anyhow!("URL video wajib diisi"))?;
            validate_url(url)?;
            // Fast path: try YouTube/platform subtitles first without downloading the video.
            meta_dur = self
                .video_metadata(url, cancel)
                .await
                .ok()
                .and_then(|m| parse_metadata_duration(&m["duration"]));
            check_cancel(cancel)?;
            if let Ok(cues) = self.fetch_cues(url, dir.path(), cancel).await {
                if !cues.is_empty() {
                    let total = meta_dur
                        .filter(|d| *d > 0.)
                        .or_else(|| cues.last().map(|c| c.end))
                        .unwrap_or(0.);
                    if total > 0. {
                        let res = tokio::select! {
                            biased;
                            _ = cancel.cancelled() => bail!("job cancelled"),
                            r = llm.find_moment_from_transcript(&cues, prompt, target, total) => r,
                        };
                        if let Ok(found) = res {
                            return Ok(BrollFindMomentOutput {
                                result: found,
                                reusable_media: None,
                            });
                        }
                    }
                }
            }
            check_cancel(cancel)?;
            if align_broll_source {
                let cookies = self.effective_cookies_file();
                match self
                    .download_source_inner_with_options(
                        url,
                        dir.path(),
                        "moment-src",
                        None,
                        false,
                        false,
                        false,
                        BROLL_SECTION_FORMAT,
                        cookies.as_deref(),
                        Duration::from_secs(600),
                        cancel,
                    )
                    .await
                {
                    Ok(path) => (path, true),
                    Err(err) => {
                        check_cancel(cancel)?;
                        if err.to_string().contains("job cancelled") {
                            return Err(err);
                        }
                        remove_prefix_files(dir.path(), "moment-src");
                        let path = self
                            .download_source(
                                url,
                                dir.path(),
                                "moment-src",
                                None,
                                Duration::from_secs(600),
                                cancel,
                            )
                            .await?;
                        (path, false)
                    }
                }
            } else {
                let path = self
                    .download_source(
                        url,
                        dir.path(),
                        "moment-src",
                        None,
                        Duration::from_secs(600),
                        cancel,
                    )
                    .await?;
                (path, false)
            }
        } else {
            let rel = request
                .file_path
                .as_deref()
                .ok_or_else(|| anyhow!("filePath lokal wajib diisi"))?;
            (
                split_screen::resolve_local_media_path(&self.config.clips_dir, rel)?,
                false,
            )
        };
        let info =
            tools::probe_media_cancel(&self.config.tools.ffprobe, &local_path, cancel).await?;
        if !info.duration.is_finite() || info.duration <= 0. {
            bail!("Durasi video tidak valid");
        }
        let analysis_total = if align_broll_source {
            meta_dur
                .filter(|d| d.is_finite() && *d > info.duration + FIND_MOMENT_MEDIA_TOLERANCE_SEC)
                .unwrap_or(info.duration)
        } else {
            info.duration
        };
        let found = 'found: {
            // Try local audio transcription first if available.
            if info.has_audio && self.transcriber().is_ok() {
                if let Ok(cues) = self
                    .local_cues(
                        &local_path,
                        info,
                        Some((0., info.duration.min(1800.))),
                        "auto",
                        dir.path(),
                        cancel,
                    )
                    .await
                {
                    if !cues.is_empty() {
                        let res = tokio::select! {
                            biased;
                            _ = cancel.cancelled() => bail!("job cancelled"),
                            r = llm.find_moment_from_transcript(&cues, prompt, target, analysis_total) => r,
                        };
                        if let Ok(found) = res {
                            break 'found found;
                        }
                    }
                }
            }
            check_cancel(cancel)?;
            // Fallback: sample visual frames across the video and ask the vision model.
            let sample_count = if info.duration < 10. { 5 } else { 10 };
            let mut frames = Vec::with_capacity(sample_count);
            for i in 0..sample_count {
                check_cancel(cancel)?;
                let frac = (i as f64 + 0.5) / sample_count as f64;
                let ts = (info.duration * frac).clamp(0., (info.duration - 0.1).max(0.));
                if let Ok(out) = tools::run(
                    tools::ffmpeg(&self.config.tools.ffmpeg)
                        .args(["-ss", &format!("{ts:.3}"), "-i"])
                        .arg(&local_path)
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
                            "5",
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
                        frames.push((ts, BASE64.encode(&out.stdout)));
                    }
                }
            }
            tokio::select! {
                biased;
                _ = cancel.cancelled() => bail!("job cancelled"),
                r = llm.find_moment_from_frames(&frames, prompt, target, analysis_total) => r,
            }?
        };
        let reusable_media = (aligned_remote
            && info.width > 0
            && info.height > 0
            && found.start_sec.is_finite()
            && found.end_sec.is_finite()
            && found.start_sec >= 0.
            && found.end_sec > found.start_sec
            && found.start_sec < info.duration
            && found.end_sec <= info.duration + FIND_MOMENT_MEDIA_TOLERANCE_SEC)
            .then_some(AlignedMomentMedia {
                _dir: dir,
                path: local_path,
                info,
            });
        Ok(BrollFindMomentOutput {
            result: found,
            reusable_media,
        })
    }

    fn effective_cookies_file(&self) -> Option<PathBuf> {
        self.config.render_source_cache.cookie_source.resolve()
    }

    fn resolve_render_cache_scope(&self, job: &JobData) -> Option<RenderSourceCacheScope> {
        self.resolve_render_cache_scope_str(job.editor_source_cache_scope.as_deref())
    }

    fn resolve_render_cache_scope_str(
        &self,
        raw_scope: Option<&str>,
    ) -> Option<RenderSourceCacheScope> {
        if matches!(
            self.config.render_source_cache.scope,
            Some(RenderSourceCacheScope::DesktopLocal)
        ) {
            return Some(RenderSourceCacheScope::DesktopLocal);
        }
        if let Some(scope) =
            raw_scope.filter(|s| s.starts_with("workspace:") && s.len() > "workspace:".len())
        {
            Some(RenderSourceCacheScope::ServerOwner(scope.to_owned()))
        } else {
            self.config.render_source_cache.scope.clone()
        }
    }

    fn ytdlp(&self) -> Command {
        self.ytdlp_with_cookies(self.effective_cookies_file().as_deref())
    }

    fn ytdlp_with_cookies(&self, cookies_file: Option<&Path>) -> Command {
        let mut cmd = Command::new(&self.config.tools.ytdlp);
        cmd.arg("--ffmpeg-location").arg(&self.config.tools.ffmpeg);
        if self.config.ytdlp_js_runtimes {
            // One runtime per flag; deno has priority when several are installed.
            cmd.args([
                "--js-runtimes",
                "deno",
                "--js-runtimes",
                "node",
                "--js-runtimes",
                "bun",
            ]);
        }
        tools::apply_cookies_path(&mut cmd, cookies_file);
        cmd
    }
    async fn fetch_cues(
        &self,
        url: &str,
        dir: &Path,
        cancel: &CancellationToken,
    ) -> Result<Vec<TranscriptCue>> {
        for write_flag in ["--write-subs", "--write-auto-subs"] {
            let mut cmd = self.ytdlp();
            cmd.args([
                "--skip-download",
                "--ignore-errors",
                "--no-playlist",
                write_flag,
                "--extractor-args",
                "youtube:skip=translated_subs",
                "--sub-langs",
                "id,id-orig,en,en-orig",
                "--sub-format",
                "vtt",
                "--convert-subs",
                "vtt",
                "--no-progress",
                "--no-warnings",
                "-o",
            ])
            .arg(dir.join("source.%(ext)s"))
            .arg("--")
            .arg(url);
            let _ = tools::run(&mut cmd, Duration::from_secs(180), cancel).await;
            check_cancel(cancel)?;
            let mut files: Vec<_> = read_files(dir)
                .into_iter()
                .filter(|p| filename(p).starts_with("source") && filename(p).ends_with(".vtt"))
                .collect();
            files.sort_by_key(|p| !filename(p).to_ascii_lowercase().contains(".id."));
            if let Some(path) = files.first() {
                let input = fs::read(path)?;
                return Ok(subtitles::parse_vtt(&String::from_utf8_lossy(&input), true));
            }
        }
        bail!(NO_SUBTITLE_ERROR)
    }
    async fn optional_cues(
        &self,
        source: TranscriptSource,
        url: &str,
        dir: &Path,
        cancel: &CancellationToken,
    ) -> Result<Vec<TranscriptCue>> {
        if source == TranscriptSource::LiveChatStt {
            return Ok(vec![]);
        }
        let result = self.fetch_cues(url, dir, cancel).await;
        check_cancel(cancel)?;
        match (source, result) {
            (_, Ok(cues)) if !cues.is_empty() => Ok(cues),
            (TranscriptSource::Youtube, Err(err)) => Err(err),
            (TranscriptSource::Youtube, Ok(_)) => bail!(NO_SUBTITLE_ERROR),
            _ => Ok(vec![]),
        }
    }
    async fn video_metadata(
        &self,
        url: &str,
        cancel: &CancellationToken,
    ) -> Result<serde_json::Value> {
        let mut cmd = self.ytdlp();
        cmd.args([
            "--dump-single-json",
            "--skip-download",
            "--no-warnings",
            "--no-playlist",
            "--",
            url,
        ]);
        let out = tools::run(&mut cmd, Duration::from_secs(60), cancel).await?;
        Ok(serde_json::from_slice(&out.stdout)?)
    }
    #[allow(clippy::too_many_arguments)]
    async fn auto_stt<F, Fut>(
        &self,
        source: TranscriptSource,
        url: &str,
        dir: &Path,
        video: Option<&Path>,
        limit: Option<u32>,
        max_windows: usize,
        language: &str,
        cancel: &CancellationToken,
        mut progress: F,
    ) -> Result<(Vec<TranscriptCue>, Vec<(f64, f64)>)>
    where
        F: FnMut(JobProgress) -> Fut,
        Fut: Future<Output = ()>,
    {
        let transcriber = self.transcriber()?;
        let stage = |percent, message| JobProgress {
            stage: "transcribe".into(),
            percent,
            message,
            clip: None,
        };
        progress(stage(0., "memindai live chat...".into())).await;
        let meta = if video.is_none() {
            self.video_metadata(url, cancel).await?
        } else {
            serde_json::Value::Null
        };
        let duration = if let Some(video) = video {
            transcriber.duration(video, cancel).await?
        } else {
            live_chat::number(&meta["duration"]).unwrap_or_default()
        };
        let mut windows = live_chat::discover_windows(
            url,
            duration,
            limit,
            max_windows,
            Some(&meta["heatmap"]),
            cancel,
        )
        .await;
        check_cancel(cancel)?;
        if windows.is_empty() && video.is_some() {
            if let Ok(meta) = self.video_metadata(url, cancel).await {
                windows =
                    live_chat::windows_from_heatmap(&meta["heatmap"], duration, limit, max_windows);
            }
            check_cancel(cancel)?;
        }
        if windows.is_empty() {
            if let Some(window) = live_chat::full_audio_window(duration, limit) {
                windows.push(window);
            } else {
                if source == TranscriptSource::LiveChatStt {
                    // The worker makes one last VTT attempt for long sources with no radar data.
                    let cues = self
                        .optional_cues(TranscriptSource::Auto, url, dir, cancel)
                        .await?;
                    if !cues.is_empty() {
                        progress(stage(100., format!("{} cue dari subtitle", cues.len()))).await;
                        let max_end = cues.iter().map(|c| c.end).fold(duration.max(0.1), f64::max);
                        let end = limit.map_or(max_end, |l| f64::from(l).min(max_end));
                        return Ok((cues, vec![(0., end)]));
                    }
                }
                bail!(NO_LIVE_CHAT_LONG_VIDEO_ERROR);
            }
        }
        let stream = stt::pick_hls_audio(&meta);
        let total = windows.len();
        let covered_windows = windows.clone();
        let mut pending = windows.into_iter().enumerate();
        let mut tasks = JoinSet::new();
        let mut results: Vec<(usize, Result<Vec<TranscriptCue>>)> = Vec::new();
        let mut completed = 0;
        let spawn = |tasks: &mut JoinSet<_>, (i, (start, end))| {
            let transcriber = transcriber.clone();
            let (url, language, base, video, stream, cancel) = (
                url.to_owned(),
                language.to_owned(),
                dir.to_owned(),
                video.map(Path::to_owned),
                stream.clone(),
                cancel.clone(),
            );
            tasks.spawn(async move {
                let result = async {
                    let dir = tempfile::Builder::new()
                        .prefix("stt-window-")
                        .tempdir_in(&base)?;
                    if let Some(video) = video {
                        transcriber
                            .media(
                                &video,
                                Some((start, end)),
                                start,
                                &language,
                                dir.path(),
                                &cancel,
                            )
                            .await
                    } else {
                        transcriber
                            .remote_window(
                                &url,
                                stream.as_ref(),
                                (start, end),
                                &language,
                                dir.path(),
                                &cancel,
                            )
                            .await
                    }
                }
                .await;
                (i, result)
            });
        };
        for window in pending.by_ref().take(stt::MAX_STT_WINDOW_CONCURRENCY) {
            spawn(&mut tasks, window);
        }
        let mut join_error = None;
        // Drain every sibling before returning an error, so the parent working directory stays alive.
        while let Some(item) = tasks.join_next().await {
            match item {
                Ok((index, result)) => {
                    if result.is_ok() {
                        completed += 1;
                        progress(stage(
                            completed as f64 * 100. / total as f64,
                            format!("mentranskrip segmen {completed}/{total}..."),
                        ))
                        .await;
                    }
                    results.push((index, result));
                }
                Err(err) => {
                    join_error = Some(err);
                }
            }
            if !cancel.is_cancelled() {
                if let Some(window) = pending.next() {
                    spawn(&mut tasks, window);
                }
            }
        }
        check_cancel(cancel)?;
        if let Some(err) = join_error {
            return Err(err.into());
        }
        results.sort_by_key(|(index, _)| *index);
        let mut cues = Vec::new();
        for (_, result) in results {
            cues.extend(result?);
        }
        if cues.is_empty() {
            bail!(NO_STT_CUES_ERROR)
        }
        cues.sort_by(|a, b| a.start.total_cmp(&b.start));
        progress(stage(100., format!("{} cue dari audio", cues.len()))).await;
        Ok((cues, covered_windows))
    }
    async fn stream_start(
        &self,
        path: &Path,
        stream: &str,
        cancel: &CancellationToken,
    ) -> Result<Option<f64>> {
        let out = tools::run(
            Command::new(&self.config.tools.ffprobe)
                .args([
                    "-v",
                    "error",
                    "-select_streams",
                    stream,
                    "-show_entries",
                    "stream=start_time",
                    "-of",
                    "csv=p=0",
                ])
                .arg(path),
            Duration::from_secs(20),
            cancel,
        )
        .await?;
        Ok(String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite()))
    }
    async fn download_source(
        &self,
        url: &str,
        dir: &Path,
        prefix: &str,
        section: Option<(f64, f64)>,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<PathBuf> {
        let format = source_format(prefix, section.is_some());
        let cookies = self.effective_cookies_file();
        self.download_source_inner_with_options(
            url,
            dir,
            prefix,
            section,
            false,
            false,
            false,
            format,
            cookies.as_deref(),
            timeout,
            cancel,
        )
        .await
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn render_download_full(
        &self,
        cache_ctx: &RenderJobCacheCtx,
        role: RenderSourceRole,
        url: &str,
        dir: &Path,
        prefix: &str,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<PathBuf> {
        self.render_download_full_acquired(
            cache_ctx,
            role,
            url,
            dir,
            prefix,
            timeout,
            || async {},
            cancel,
        )
        .await
        .map(|acq| acq.path)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn render_download_full_acquired<F, Fut>(
        &self,
        cache_ctx: &RenderJobCacheCtx,
        role: RenderSourceRole,
        url: &str,
        dir: &Path,
        prefix: &str,
        timeout: Duration,
        on_network_download: F,
        cancel: &CancellationToken,
    ) -> Result<AcquiredMedia>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = ()>,
    {
        check_cancel(cancel)?;
        let format = render_source_format(role, false);
        let kind = RenderSourceRequestKind::Full;
        let probe_full_timing = |path: PathBuf| async move {
            let cov = render_source_cache::probe_verified_coverage(
                &self.config.tools.ffprobe,
                &path,
                CoverageKind::FullPlaybackZero,
                "full-playback-zero-v1",
                None,
                cancel,
            )
            .await?;
            let timing = cov.map_or(
                AcquiredSourceTiming::LegacyOrigin {
                    source_origin_sec: 0.0,
                },
                AcquiredSourceTiming::Verified,
            );
            Ok::<(PathBuf, AcquiredSourceTiming), anyhow::Error>((path, timing))
        };
        if timeout.is_zero() {
            render_source_cache::emit_event("bypass", None, role, &kind, "deadline_expired");
            on_network_download().await;
            let cookies = self.effective_cookies_file();
            let raw = self
                .download_source_inner_with_options(
                    url,
                    dir,
                    prefix,
                    None,
                    false,
                    false,
                    false,
                    format,
                    cookies.as_deref(),
                    timeout,
                    cancel,
                )
                .await?;
            let (path, timing) = probe_full_timing(raw).await?;
            return Ok(AcquiredMedia {
                path,
                timing,
                origin: AcquisitionOrigin::Downloaded,
            });
        }
        let live_filter = if live::supports_url(url) {
            LIVE_MATCH_FILTER
        } else {
            ""
        };
        let key_req = CacheKeyRequest {
            scope: cache_ctx.scope.as_ref(),
            is_live_dvr: cache_ctx.is_live_dvr,
            url,
            role,
            kind: kind.clone(),
            format_selector: format,
            force_keyframes: false,
            cut_encode_args: "",
            live_match_filter: live_filter,
            tools: &self.config.tools,
            policy: &self.config.render_source_cache,
        };
        match render_source_cache::plan_request(&key_req) {
            CachePlan::Bypass {
                key_hex,
                reason,
                cookies_path,
            } => {
                render_source_cache::emit_event("bypass", key_hex.as_deref(), role, &kind, reason);
                on_network_download().await;
                let raw = self
                    .download_source_inner_with_options(
                        url,
                        dir,
                        prefix,
                        None,
                        false,
                        false,
                        false,
                        format,
                        cookies_path.as_deref(),
                        timeout,
                        cancel,
                    )
                    .await?;
                let (path, timing) = probe_full_timing(raw).await?;
                Ok(AcquiredMedia {
                    path,
                    timing,
                    origin: AcquisitionOrigin::Downloaded,
                })
            }
            CachePlan::Eligible {
                key_hex,
                group_key_hex,
                snapshot,
            } => {
                if let Some(hit) = render_source_cache::lookup_exact_with_meta(
                    &cache_ctx.root,
                    &cache_ctx.limits,
                    &key_hex,
                    role,
                    &kind,
                    dir,
                    prefix,
                    &self.config.tools.ffprobe,
                    true,
                    "ok",
                    cancel,
                )
                .await?
                {
                    let auth_ok = matches!(
                        render_source_cache::plan_request(&key_req),
                        CachePlan::Eligible {
                            key_hex: post_key,
                            snapshot: post_snapshot,
                            ..
                        } if post_key == key_hex && post_snapshot == snapshot
                    );
                    if auth_ok {
                        let timing = match hit.coverage {
                            Some(cov) => AcquiredSourceTiming::Verified(cov),
                            None => probe_full_timing(hit.path.clone()).await?.1,
                        };
                        return Ok(AcquiredMedia {
                            path: hit.path,
                            timing,
                            origin: AcquisitionOrigin::CacheHitExact,
                        });
                    }
                    let _ = fs::remove_file(&hit.path);
                    render_source_cache::emit_event(
                        "bypass",
                        Some(&key_hex),
                        role,
                        &kind,
                        "auth_changed",
                    );
                    on_network_download().await;
                    let cookies = self.effective_cookies_file();
                    let raw = self
                        .download_source_inner_with_options(
                            url,
                            dir,
                            prefix,
                            None,
                            false,
                            false,
                            false,
                            format,
                            cookies.as_deref(),
                            timeout,
                            cancel,
                        )
                        .await?;
                    let (path, timing) = probe_full_timing(raw).await?;
                    return Ok(AcquiredMedia {
                        path,
                        timing,
                        origin: AcquisitionOrigin::Downloaded,
                    });
                }
                on_network_download().await;
                let raw = self
                    .download_source_inner_with_options(
                        url,
                        dir,
                        prefix,
                        None,
                        false,
                        false,
                        false,
                        format,
                        snapshot.cookies_path.as_deref(),
                        timeout,
                        cancel,
                    )
                    .await?;
                let (path, timing) = probe_full_timing(raw).await?;
                match render_source_cache::plan_request(&key_req) {
                    CachePlan::Eligible {
                        key_hex: post_key,
                        snapshot: post_snapshot,
                        ..
                    } if post_key == key_hex && post_snapshot == snapshot => {
                        render_source_cache::store_with_metadata(
                            &cache_ctx.root,
                            &cache_ctx.limits,
                            &key_hex,
                            Some(&group_key_hex),
                            timing.verified(),
                            role,
                            &kind,
                            &path,
                            &self.config.tools.ffprobe,
                            cancel,
                        )
                        .await?;
                    }
                    _ => {
                        render_source_cache::emit_event(
                            "bypass",
                            Some(&key_hex),
                            role,
                            &kind,
                            "auth_changed",
                        );
                    }
                }
                Ok(AcquiredMedia {
                    path,
                    timing,
                    origin: AcquisitionOrigin::Downloaded,
                })
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn download_source_inner_with_options(
        &self,
        url: &str,
        dir: &Path,
        prefix: &str,
        section: Option<(f64, f64)>,
        force_keyframes: bool,
        native: bool,
        preserve_pts: bool,
        format: &str,
        cookies_file: Option<&Path>,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<PathBuf> {
        let chunk = prefix != "editor-src"
            && tools::format_allows_http_chunk_with_cookies(
                &self.config.tools.ytdlp,
                format,
                url,
                cookies_file,
                cancel,
            )
            .await?;
        let mut cmd = self.ytdlp_with_cookies(cookies_file);
        cmd.args([
            "-f",
            format,
            "--merge-output-format",
            "mp4",
            "--no-playlist",
            "--no-progress",
            "--no-warnings",
            "-N",
            "8",
        ]);
        if chunk {
            cmd.args(["--http-chunk-size", "10M"]);
        }
        cmd.args([
            "--socket-timeout",
            "30",
            "--retries",
            "5",
            "--fragment-retries",
            "5",
        ]);
        if live::supports_url(url) {
            cmd.args(["--match-filters", LIVE_MATCH_FILTER]);
        }
        if let Some((s, e)) = section {
            cmd.args(["--download-sections", &format!("*{s:.3}-{e:.3}")]);
            if !native {
                cmd.args([
                    "--downloader",
                    "ffmpeg",
                    "--downloader-args",
                    "ffmpeg_i:-rw_timeout 30000000 -reconnect 1 -reconnect_on_network_error 1 -reconnect_streamed 1 -reconnect_delay_max 5",
                ]);
            }
            if force_keyframes {
                // yt-dlp's cut re-encode otherwise defaults to libx264 `-preset medium`, native or not.
                let preset = if prefix == "editor-src" {
                    "ffmpeg_o:-preset ultrafast -crf 28"
                } else if preserve_pts && !native {
                    RENDER_PRESERVED_FORCED_CUT_ARGS
                } else {
                    RENDER_FORCED_CUT_ARGS
                };
                cmd.args(["--force-keyframes-at-cuts", "--downloader-args", preset]);
            } else if preserve_pts && !native && prefix != "editor-src" {
                cmd.args(["--downloader-args", RENDER_PRESERVED_COPY_ARGS]);
            }
        }
        cmd.arg("-o")
            .arg(dir.join(format!("{prefix}.%(ext)s")))
            .arg("--")
            .arg(url);
        tools::run(&mut cmd, timeout, cancel).await?;
        let path = media_file(dir, prefix)
            .ok_or_else(|| anyhow!("yt-dlp selesai tanpa menghasilkan file video"))?;
        if section.is_some() {
            let meta = tools::probe_media_cancel(&self.config.tools.ffprobe, &path, cancel).await?;
            if meta.has_audio {
                let video = self.stream_start(&path, "v:0", cancel).await?;
                let audio = self.stream_start(&path, "a:0", cancel).await?;
                let max_av_lead = if preserve_pts && !native {
                    (1.0 / meta.fps.clamp(1.0, 240.0)) + 0.035
                } else {
                    0.05
                };
                if video.zip(audio).is_some_and(|(v, a)| v - a > max_av_lead) {
                    bail!("section A/V tidak sinkron (video mulai lebih lambat dari audio)");
                }
            }
        }
        Ok(path)
    }
    async fn fetch_source_metadata(
        &self,
        url: &str,
        cancel: &CancellationToken,
    ) -> Option<serde_json::Value> {
        let mut cmd = self.ytdlp();
        cmd.args([
            "--dump-single-json",
            "--no-playlist",
            "--skip-download",
            "--no-warnings",
            "--",
            url,
        ]);
        let output = tools::run(&mut cmd, Duration::from_secs(15), cancel)
            .await
            .ok()?;
        serde_json::from_slice(&output.stdout).ok()
    }

    /// One duration print. Metadata already in hand wins; a failed print does not fail the job.
    async fn source_duration_secs(
        &self,
        url: &str,
        known: Option<f64>,
        cancel: &CancellationToken,
    ) -> Result<Option<f64>> {
        if let Some(seconds) = known.filter(|seconds| seconds.is_finite() && *seconds > 0.) {
            return Ok(Some(seconds));
        }
        let mut cmd = self.ytdlp();
        cmd.args([
            "--skip-download",
            "--no-playlist",
            "--no-warnings",
            "--print",
            "%(duration)s",
            "--",
            url,
        ]);
        match tools::run(&mut cmd, Duration::from_secs(60), cancel).await {
            Err(err) if err.to_string().contains("job cancelled") => Err(err),
            Err(_) => Ok(None),
            Ok(output) => Ok(parse_duration_print(&output.stdout)),
        }
    }

    async fn require_short_full_fallback(
        &self,
        url: &str,
        known_duration: Option<f64>,
        reason: &str,
        cancel: &CancellationToken,
    ) -> Result<()> {
        check_cancel(cancel)?;
        let duration = self
            .source_duration_secs(url, known_duration, cancel)
            .await?;
        check_cancel(cancel)?;
        if !full_video_fallback_allowed(duration) {
            bail!("{reason}; {FULL_VIDEO_TOO_LONG}");
        }
        Ok(())
    }

    async fn prepare_source_watermark(
        &self,
        job: &JobData,
        work_dir: &Path,
        cancel: &CancellationToken,
    ) -> (Option<(SourceWatermark, PathBuf)>, Option<f64>) {
        let Some(sw) = job.source_watermark.as_ref() else {
            return (None, None);
        };
        let needs_meta = sw.format != SourceWatermarkFormat::Custom
            && sw.resolved_text.is_none()
            && (job.url.starts_with("http://") || job.url.starts_with("https://"));
        let meta = if needs_meta {
            self.fetch_source_metadata(&job.url, cancel).await
        } else {
            None
        };
        let duration = meta
            .as_ref()
            .and_then(|meta| parse_metadata_duration(&meta["duration"]));
        let Some(label) = source_watermark::resolve_display_text(sw, meta.as_ref(), &job.url)
        else {
            return (None, duration);
        };
        let platform = source_watermark::resolve_platform(sw, meta.as_ref(), &job.url);
        let (out_w, out_h) = job.aspect_ratio.output_size();
        let png_path = work_dir.join("source_watermark.png");
        let watermark = match source_watermark::render_source_watermark_png(
            sw, &label, platform, out_w, out_h, &png_path,
        ) {
            Ok(_) => Some((sw.clone(), png_path)),
            Err(err) => {
                eprintln!("warning: gagal merender source watermark PNG: {err}");
                None
            }
        };
        (watermark, duration)
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn render_section(
        &self,
        cache_ctx: &RenderJobCacheCtx,
        role: RenderSourceRole,
        url: &str,
        dir: &Path,
        prefix: &str,
        window: (f64, f64),
        exact_cut: bool,
        timeout: Duration,
        attempt_timeout: Option<Duration>,
        cancel: &CancellationToken,
    ) -> Result<PathBuf> {
        self.render_section_acquired(
            cache_ctx,
            role,
            url,
            dir,
            prefix,
            window,
            exact_cut,
            timeout,
            attempt_timeout,
            None,
            None,
            || async {},
            cancel,
        )
        .await
        .map(|acq| acq.path)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn render_section_acquired<F, Fut>(
        &self,
        cache_ctx: &RenderJobCacheCtx,
        role: RenderSourceRole,
        url: &str,
        dir: &Path,
        prefix: &str,
        window: (f64, f64),
        exact_cut: bool,
        timeout: Duration,
        attempt_timeout: Option<Duration>,
        cold_pad_total_duration: Option<f64>,
        render_deadline_ms: Option<u64>,
        on_network_download: F,
        cancel: &CancellationToken,
    ) -> Result<AcquiredMedia>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = ()>,
    {
        check_cancel(cancel)?;
        let format = render_source_format(role, true);
        let Some(kind) = RenderSourceRequestKind::section(window) else {
            let fallback_kind = RenderSourceRequestKind::Section {
                start: format!("{:.3}", window.0),
                end: format!("{:.3}", window.1),
            };
            render_source_cache::emit_event("bypass", None, role, &fallback_kind, "invalid_range");
            on_network_download().await;
            let cookies = self.effective_cookies_file();
            let (path, timing) = self
                .download_unpadded_section_with_timing(
                    url,
                    dir,
                    prefix,
                    window,
                    exact_cut,
                    format,
                    cookies.as_deref(),
                    timeout,
                    attempt_timeout,
                    cancel,
                )
                .await?;
            return Ok(AcquiredMedia {
                path,
                timing,
                origin: AcquisitionOrigin::Downloaded,
            });
        };
        if timeout.is_zero() || attempt_timeout.is_some_and(|d| d.is_zero()) {
            render_source_cache::emit_event("bypass", None, role, &kind, "deadline_expired");
            on_network_download().await;
            let cookies = self.effective_cookies_file();
            let (path, timing) = self
                .download_unpadded_section_with_timing(
                    url,
                    dir,
                    prefix,
                    window,
                    exact_cut,
                    format,
                    cookies.as_deref(),
                    timeout,
                    attempt_timeout,
                    cancel,
                )
                .await?;
            return Ok(AcquiredMedia {
                path,
                timing,
                origin: AcquisitionOrigin::Downloaded,
            });
        }
        let preserved_cut_args = preserved_pts_section_cut_args(exact_cut);
        let legacy_cut_args = legacy_section_cut_args(exact_cut);
        let live_filter = if live::supports_url(url) {
            LIVE_MATCH_FILTER
        } else {
            ""
        };
        let preserved_key_req = CacheKeyRequest {
            scope: cache_ctx.scope.as_ref(),
            is_live_dvr: cache_ctx.is_live_dvr,
            url,
            role,
            kind: kind.clone(),
            format_selector: format,
            force_keyframes: exact_cut,
            cut_encode_args: &preserved_cut_args,
            live_match_filter: live_filter,
            tools: &self.config.tools,
            policy: &self.config.render_source_cache,
        };
        match render_source_cache::plan_request(&preserved_key_req) {
            CachePlan::Bypass {
                key_hex,
                reason,
                cookies_path,
            } => {
                render_source_cache::emit_event("bypass", key_hex.as_deref(), role, &kind, reason);
                on_network_download().await;
                let (path, timing) = self
                    .download_unpadded_section_with_timing(
                        url,
                        dir,
                        prefix,
                        window,
                        exact_cut,
                        format,
                        cookies_path.as_deref(),
                        timeout,
                        attempt_timeout,
                        cancel,
                    )
                    .await?;
                Ok(AcquiredMedia {
                    path,
                    timing,
                    origin: AcquisitionOrigin::Downloaded,
                })
            }
            CachePlan::Eligible {
                key_hex: preserved_key_hex,
                group_key_hex,
                snapshot,
            } => {
                let Some(scope) = cache_ctx.scope.as_ref() else {
                    render_source_cache::emit_event(
                        "bypass",
                        Some(&preserved_key_hex),
                        role,
                        &kind,
                        "missing_scope",
                    );
                    on_network_download().await;
                    let (path, timing) = self
                        .download_unpadded_section_with_timing(
                            url,
                            dir,
                            prefix,
                            window,
                            exact_cut,
                            format,
                            snapshot.cookies_path.as_deref(),
                            timeout,
                            attempt_timeout,
                            cancel,
                        )
                        .await?;
                    return Ok(AcquiredMedia {
                        path,
                        timing,
                        origin: AcquisitionOrigin::Downloaded,
                    });
                };
                let legacy_key_hex = render_source_cache::build_key_from_snapshot(
                    scope,
                    &snapshot,
                    url,
                    role,
                    &kind,
                    format,
                    exact_cut,
                    &legacy_cut_args,
                    live_filter,
                );
                let auth_unchanged = || {
                    matches!(
                        render_source_cache::plan_request(&preserved_key_req),
                        CachePlan::Eligible {
                            key_hex: post_key,
                            snapshot: post_snapshot,
                            ..
                        } if post_key == preserved_key_hex && post_snapshot == snapshot
                    )
                };

                if cache_ctx.limits.max_bytes == 0 {
                    render_source_cache::emit_event(
                        "bypass",
                        Some(&preserved_key_hex),
                        role,
                        &kind,
                        "disabled",
                    );
                } else if cache_ctx.limits.ttl.is_zero() {
                    render_source_cache::emit_event(
                        "miss",
                        Some(&preserved_key_hex),
                        role,
                        &kind,
                        "expired",
                    );
                } else {
                    // 1A. Exact PTS-preserved Section key hit.
                    if let Some(hit) = render_source_cache::lookup_exact_with_meta(
                        &cache_ctx.root,
                        &cache_ctx.limits,
                        &preserved_key_hex,
                        role,
                        &kind,
                        dir,
                        prefix,
                        &self.config.tools.ffprobe,
                        false,
                        "exact",
                        cancel,
                    )
                    .await?
                    {
                        if !auth_unchanged() {
                            let _ = fs::remove_file(&hit.path);
                            render_source_cache::emit_event(
                                "bypass",
                                Some(&preserved_key_hex),
                                role,
                                &kind,
                                "auth_changed",
                            );
                            on_network_download().await;
                            let cookies = self.effective_cookies_file();
                            let (path, timing) = self
                                .download_unpadded_section_with_timing(
                                    url,
                                    dir,
                                    prefix,
                                    window,
                                    exact_cut,
                                    format,
                                    cookies.as_deref(),
                                    timeout,
                                    attempt_timeout,
                                    cancel,
                                )
                                .await?;
                            return Ok(AcquiredMedia {
                                path,
                                timing,
                                origin: AcquisitionOrigin::Downloaded,
                            });
                        }
                        if let Some(cov) = hit.coverage.filter(|cov| cov.covers_window(window)) {
                            return Ok(AcquiredMedia {
                                path: hit.path,
                                timing: AcquiredSourceTiming::Verified(cov),
                                origin: AcquisitionOrigin::CacheHitExact,
                            });
                        }
                        let _ = fs::remove_file(&hit.path);
                    }

                    // 1B. Exact legacy Item 140 Section key hit.
                    if let Some(hit) = render_source_cache::lookup_exact_with_meta(
                        &cache_ctx.root,
                        &cache_ctx.limits,
                        &legacy_key_hex,
                        role,
                        &kind,
                        dir,
                        prefix,
                        &self.config.tools.ffprobe,
                        false,
                        "exact",
                        cancel,
                    )
                    .await?
                    {
                        if !auth_unchanged() {
                            let _ = fs::remove_file(&hit.path);
                            render_source_cache::emit_event(
                                "bypass",
                                Some(&legacy_key_hex),
                                role,
                                &kind,
                                "auth_changed",
                            );
                            on_network_download().await;
                            let cookies = self.effective_cookies_file();
                            let (path, timing) = self
                                .download_unpadded_section_with_timing(
                                    url,
                                    dir,
                                    prefix,
                                    window,
                                    exact_cut,
                                    format,
                                    cookies.as_deref(),
                                    timeout,
                                    attempt_timeout,
                                    cancel,
                                )
                                .await?;
                            return Ok(AcquiredMedia {
                                path,
                                timing,
                                origin: AcquisitionOrigin::Downloaded,
                            });
                        }
                        return Ok(AcquiredMedia {
                            path: hit.path,
                            timing: AcquiredSourceTiming::LegacyOrigin {
                                source_origin_sec: window.0,
                            },
                            origin: AcquisitionOrigin::CacheHitExact,
                        });
                    }

                    let lookup_deadline = deadline_instant(render_deadline_ms);

                    // 2. Bounded scan of verified superset Section entries sharing exact `group_key_hex`.
                    if let Some(hit) = render_source_cache::lookup_superset_section_and_pin(
                        &cache_ctx.root,
                        &cache_ctx.limits,
                        &group_key_hex,
                        window,
                        role,
                        &kind,
                        dir,
                        prefix,
                        &self.config.tools.ffprobe,
                        lookup_deadline,
                        cancel,
                    )
                    .await?
                    {
                        if !auth_unchanged() {
                            let _ = fs::remove_file(&hit.path);
                            render_source_cache::emit_event(
                                "bypass",
                                Some(&hit.key_hex),
                                role,
                                &kind,
                                "auth_changed",
                            );
                            on_network_download().await;
                            let cookies = self.effective_cookies_file();
                            let (path, timing) = self
                                .download_unpadded_section_with_timing(
                                    url,
                                    dir,
                                    prefix,
                                    window,
                                    exact_cut,
                                    format,
                                    cookies.as_deref(),
                                    timeout,
                                    attempt_timeout,
                                    cancel,
                                )
                                .await?;
                            return Ok(AcquiredMedia {
                                path,
                                timing,
                                origin: AcquisitionOrigin::Downloaded,
                            });
                        }
                        if let Some(cov) = hit.coverage {
                            return Ok(AcquiredMedia {
                                path: hit.path,
                                timing: AcquiredSourceTiming::Verified(cov),
                                origin: AcquisitionOrigin::CacheHitSupersetSection,
                            });
                        }
                        let _ = fs::remove_file(&hit.path);
                    }

                    // 3. Explicit exact lookup under existing Full policy request BEFORE any network download
                    // and BEFORE the 1200s download guard.
                    let full_format = render_source_format(role, false);
                    let full_key_hex = render_source_cache::build_key_from_snapshot(
                        scope,
                        &snapshot,
                        url,
                        role,
                        &RenderSourceRequestKind::Full,
                        full_format,
                        false,
                        "",
                        live_filter,
                    );
                    if let Some(hit) = render_source_cache::lookup_superset_full_and_pin(
                        &cache_ctx.root,
                        &cache_ctx.limits,
                        &full_key_hex,
                        window,
                        role,
                        &kind,
                        dir,
                        prefix,
                        &self.config.tools.ffprobe,
                        lookup_deadline,
                        cancel,
                    )
                    .await?
                    {
                        if !auth_unchanged() {
                            let _ = fs::remove_file(&hit.path);
                            render_source_cache::emit_event(
                                "bypass",
                                Some(&full_key_hex),
                                role,
                                &kind,
                                "auth_changed",
                            );
                            on_network_download().await;
                            let cookies = self.effective_cookies_file();
                            let (path, timing) = self
                                .download_unpadded_section_with_timing(
                                    url,
                                    dir,
                                    prefix,
                                    window,
                                    exact_cut,
                                    format,
                                    cookies.as_deref(),
                                    timeout,
                                    attempt_timeout,
                                    cancel,
                                )
                                .await?;
                            return Ok(AcquiredMedia {
                                path,
                                timing,
                                origin: AcquisitionOrigin::Downloaded,
                            });
                        }
                        if let Some(cov) = hit.coverage {
                            return Ok(AcquiredMedia {
                                path: hit.path,
                                timing: AcquiredSourceTiming::Verified(cov),
                                origin: AcquisitionOrigin::CacheHitSupersetFull,
                            });
                        }
                        let _ = fs::remove_file(&hit.path);
                    }

                    render_source_cache::emit_event(
                        "miss",
                        Some(&preserved_key_hex),
                        role,
                        &kind,
                        "not_found",
                    );
                }

                check_cancel(cancel)?;
                on_network_download().await;

                // 4A. Bounded ±15s cold padding for eligible recorded-URL primary Edit Clip misses.
                if let Some(padded_win) = compute_edit_clip_padded_window(
                    window,
                    cold_pad_total_duration,
                    render_deadline_ms,
                ) {
                    if let Some(padded_kind) = RenderSourceRequestKind::section(padded_win) {
                        match self
                            .ffmpeg_only_preserved_section_or_legacy(
                                url,
                                dir,
                                prefix,
                                padded_win,
                                exact_cut,
                                true,
                                format,
                                snapshot.cookies_path.as_deref(),
                                attempt_timeout.unwrap_or(timeout),
                                cancel,
                            )
                            .await
                        {
                            Ok((padded_path, forced_used)) => {
                                let strat = preserved_pts_strategy_name(forced_used);
                                let probed_cov = render_source_cache::probe_verified_coverage(
                                    &self.config.tools.ffprobe,
                                    &padded_path,
                                    CoverageKind::SectionPreservedPts,
                                    strat,
                                    Some(padded_win),
                                    cancel,
                                )
                                .await?;
                                if let Some(cov) =
                                    probed_cov.filter(|cov| cov.covers_window(window))
                                {
                                    if auth_unchanged() {
                                        let padded_key_hex =
                                            render_source_cache::build_key_from_snapshot(
                                                scope,
                                                &snapshot,
                                                url,
                                                role,
                                                &padded_kind,
                                                format,
                                                exact_cut,
                                                &preserved_cut_args,
                                                live_filter,
                                            );
                                        render_source_cache::store_with_metadata(
                                            &cache_ctx.root,
                                            &cache_ctx.limits,
                                            &padded_key_hex,
                                            Some(&group_key_hex),
                                            Some(&cov),
                                            role,
                                            &padded_kind,
                                            &padded_path,
                                            &self.config.tools.ffprobe,
                                            cancel,
                                        )
                                        .await?;
                                    } else {
                                        render_source_cache::emit_event(
                                            "bypass",
                                            Some(&preserved_key_hex),
                                            role,
                                            &padded_kind,
                                            "auth_changed",
                                        );
                                    }
                                    return Ok(AcquiredMedia {
                                        path: padded_path,
                                        timing: AcquiredSourceTiming::Verified(cov),
                                        origin: AcquisitionOrigin::Downloaded,
                                    });
                                }
                                remove_prefix_files(dir, prefix);
                            }
                            Err(padded_err) => {
                                check_cancel(cancel)?;
                                remove_prefix_files(dir, prefix);
                                if remaining_budget(render_deadline_ms)
                                    .is_some_and(|rem| rem < Duration::from_secs(15))
                                {
                                    return Err(padded_err);
                                }
                            }
                        }
                    }
                }

                // 4B. Unpadded Section download with PTS preservation and safe legacy exact-only fallback.
                let (path, timing) = self
                    .download_unpadded_section_with_timing(
                        url,
                        dir,
                        prefix,
                        window,
                        exact_cut,
                        format,
                        snapshot.cookies_path.as_deref(),
                        timeout,
                        attempt_timeout,
                        cancel,
                    )
                    .await?;
                if auth_unchanged() {
                    match &timing {
                        AcquiredSourceTiming::Verified(cov) => {
                            render_source_cache::store_with_metadata(
                                &cache_ctx.root,
                                &cache_ctx.limits,
                                &preserved_key_hex,
                                Some(&group_key_hex),
                                Some(cov),
                                role,
                                &kind,
                                &path,
                                &self.config.tools.ffprobe,
                                cancel,
                            )
                            .await?;
                        }
                        AcquiredSourceTiming::LegacyOrigin { .. } => {
                            render_source_cache::store_with_metadata(
                                &cache_ctx.root,
                                &cache_ctx.limits,
                                &legacy_key_hex,
                                Some(&group_key_hex),
                                None,
                                role,
                                &kind,
                                &path,
                                &self.config.tools.ffprobe,
                                cancel,
                            )
                            .await?;
                        }
                    }
                } else {
                    render_source_cache::emit_event(
                        "bypass",
                        Some(&preserved_key_hex),
                        role,
                        &kind,
                        "auth_changed",
                    );
                }
                Ok(AcquiredMedia {
                    path,
                    timing,
                    origin: AcquisitionOrigin::Downloaded,
                })
            }
        }
    }

    async fn section(
        &self,
        url: &str,
        dir: &Path,
        prefix: &str,
        window: (f64, f64),
        exact_cut: bool,
        timeout: Duration,
        attempt_timeout: Option<Duration>,
        cancel: &CancellationToken,
    ) -> Result<PathBuf> {
        let format = source_format(prefix, true);
        let cookies = self.effective_cookies_file();
        self.section_with_options(
            url,
            dir,
            prefix,
            window,
            exact_cut,
            false,
            format,
            cookies.as_deref(),
            timeout,
            attempt_timeout,
            cancel,
        )
        .await
        .map(|(path, _, _)| path)
    }

    #[allow(clippy::too_many_arguments)]
    async fn download_unpadded_section_with_timing(
        &self,
        url: &str,
        dir: &Path,
        prefix: &str,
        window: (f64, f64),
        exact_cut: bool,
        format: &str,
        cookies_file: Option<&Path>,
        timeout: Duration,
        attempt_timeout: Option<Duration>,
        cancel: &CancellationToken,
    ) -> Result<(PathBuf, AcquiredSourceTiming)> {
        let (path, used_native, forced_used) = self
            .section_with_options(
                url,
                dir,
                prefix,
                window,
                exact_cut,
                true,
                format,
                cookies_file,
                timeout,
                attempt_timeout,
                cancel,
            )
            .await?;
        if !used_native {
            let strat = preserved_pts_strategy_name(forced_used);
            if let Some(cov) = render_source_cache::probe_verified_coverage(
                &self.config.tools.ffprobe,
                &path,
                CoverageKind::SectionPreservedPts,
                strat,
                Some(window),
                cancel,
            )
            .await?
            .filter(|cov| cov.covers_window(window))
            {
                return Ok((path, AcquiredSourceTiming::Verified(cov)));
            }
            if self
                .format_start_time_sec(&path, cancel)
                .await
                .is_none_or(|t| t >= 0.10)
            {
                // Unreadable or non-zero start_time without proven continuous PTS mapping: fail closed and re-fetch rebased legacy section.
                remove_prefix_files(dir, prefix);
                let (legacy_path, _, _) = self
                    .section_with_options(
                        url,
                        dir,
                        prefix,
                        window,
                        exact_cut,
                        false,
                        format,
                        cookies_file,
                        timeout,
                        attempt_timeout,
                        cancel,
                    )
                    .await?;
                return Ok((
                    legacy_path,
                    AcquiredSourceTiming::LegacyOrigin {
                        source_origin_sec: window.0,
                    },
                ));
            }
        }
        Ok((
            path,
            AcquiredSourceTiming::LegacyOrigin {
                source_origin_sec: window.0,
            },
        ))
    }

    async fn format_start_time_sec(&self, path: &Path, cancel: &CancellationToken) -> Option<f64> {
        let out = tools::run(
            Command::new(&self.config.tools.ffprobe)
                .args([
                    "-v",
                    "error",
                    "-show_entries",
                    "format=start_time",
                    "-of",
                    "csv=p=0",
                ])
                .arg(path),
            Duration::from_secs(15),
            cancel,
        )
        .await
        .ok()?;
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .find_map(|line| line.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite())
    }

    #[allow(clippy::too_many_arguments)]
    async fn section_with_options(
        &self,
        url: &str,
        dir: &Path,
        prefix: &str,
        window: (f64, f64),
        exact_cut: bool,
        preserve_pts: bool,
        format: &str,
        cookies_file: Option<&Path>,
        timeout: Duration,
        attempt_timeout: Option<Duration>,
        cancel: &CancellationToken,
    ) -> Result<(PathBuf, bool, bool)> {
        // Single-video sections can stream-copy unless their A/V start times diverge.
        let attempt_timeout = attempt_timeout.unwrap_or(timeout);
        if let Ok((p, forced_used)) = self
            .ffmpeg_only_preserved_section_or_legacy(
                url,
                dir,
                prefix,
                window,
                exact_cut,
                preserve_pts,
                format,
                cookies_file,
                attempt_timeout,
                cancel,
            )
            .await
        {
            return Ok((p, false, forced_used));
        }
        check_cancel(cancel)?;
        let path = self
            .native_section_with_options(
                url,
                dir,
                prefix,
                window,
                exact_cut,
                format,
                cookies_file,
                attempt_timeout,
                cancel,
            )
            .await?;
        Ok((path, true, exact_cut))
    }

    #[allow(clippy::too_many_arguments)]
    async fn ffmpeg_only_preserved_section_or_legacy(
        &self,
        url: &str,
        dir: &Path,
        prefix: &str,
        window: (f64, f64),
        exact_cut: bool,
        preserve_pts: bool,
        format: &str,
        cookies_file: Option<&Path>,
        attempt_timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<(PathBuf, bool)> {
        let mut force_keyframes = exact_cut;
        let mut retried_403 = false;
        let mut retried_stall = false;
        loop {
            let result = self
                .download_source_inner_with_options(
                    url,
                    dir,
                    prefix,
                    Some(window),
                    force_keyframes,
                    false,
                    preserve_pts,
                    format,
                    cookies_file,
                    attempt_timeout,
                    cancel,
                )
                .await;
            match result {
                Ok(p) => return Ok((p, force_keyframes)),
                Err(e) => {
                    let artifacts = section_artifact_snapshot(dir, prefix);
                    remove_prefix_files(dir, prefix);
                    let msg = e.to_string();
                    if msg.contains("timed out after") && !artifacts.is_empty() {
                        eprintln!("warning: section timeout for {prefix}: {artifacts}");
                    }
                    if !force_keyframes && msg.contains("section A/V tidak sinkron") {
                        force_keyframes = true;
                        continue;
                    }
                    if !retried_403 && msg.contains("403") {
                        retried_403 = true;
                        continue;
                    }
                    if !retried_stall && msg.contains("timed out after") {
                        retried_stall = true;
                        continue;
                    }
                    return Err(e);
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn native_section_with_options(
        &self,
        url: &str,
        dir: &Path,
        prefix: &str,
        window: (f64, f64),
        exact_cut: bool,
        format: &str,
        cookies_file: Option<&Path>,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<PathBuf> {
        let finish = |err| {
            let artifacts = section_artifact_snapshot(dir, prefix);
            remove_prefix_files(dir, prefix);
            with_section_artifacts(err, &artifacts)
        };
        match self
            .download_source_inner_with_options(
                url,
                dir,
                prefix,
                Some(window),
                exact_cut,
                true,
                false,
                format,
                cookies_file,
                timeout,
                cancel,
            )
            .await
        {
            Ok(path) => Ok(path),
            Err(err) if !exact_cut && err.to_string().contains("section A/V tidak sinkron") => {
                remove_prefix_files(dir, prefix);
                self.download_source_inner_with_options(
                    url,
                    dir,
                    prefix,
                    Some(window),
                    true,
                    true,
                    false,
                    format,
                    cookies_file,
                    timeout,
                    cancel,
                )
                .await
                .map_err(finish)
            }
            Err(err) => Err(finish(err)),
        }
    }
    async fn select(
        &self,
        cues: &[TranscriptCue],
        params: &JobParams,
        desc: Option<&str>,
        all: bool,
        excluded: &[SourceWindow],
        options: &CaptionOptions,
        cancel: &CancellationToken,
    ) -> Result<Vec<Moment>> {
        let client = self.llm.as_ref().ok_or_else(|| {
            anyhow!("LLM tidak dikonfigurasi: set LLM_BASE_URL, LLM_API_KEY, LLM_MODEL di worker.")
        })?;
        tokio::select! {biased;_=cancel.cancelled()=>bail!("job cancelled"),r=client.select_moments_excluding(cues,params,desc,all,excluded,options)=>r}
    }
    pub async fn run_preview(
        &self,
        request: &PreviewRequest,
        cancel: &CancellationToken,
    ) -> Result<PreviewResult> {
        self.run_preview_with_progress(request, cancel, |_| std::future::ready(()))
            .await
    }
    pub async fn run_preview_with_progress<F, Fut>(
        &self,
        request: &PreviewRequest,
        cancel: &CancellationToken,
        mut progress: F,
    ) -> Result<PreviewResult>
    where
        F: FnMut(JobProgress) -> Fut,
        Fut: Future<Output = ()>,
    {
        let local = self.local_primary(request.primary_source.as_ref(), &request.url)?;
        if local.is_none() {
            live::status(&self.config.tools, &request.url, cancel)
                .await?
                .require_recording()?;
        }
        let dir = self.workdir("preview-")?;
        let mut cues = if let Some(path) = &local {
            let info = tools::probe_media_cancel(&self.config.tools.ffprobe, path, cancel).await?;
            self.local_cues(
                path,
                info,
                request.max_source_sec.map(|limit| (0., f64::from(limit))),
                &request.caption_language,
                dir.path(),
                cancel,
            )
            .await?
        } else {
            self.optional_cues(request.transcript_source, &request.url, dir.path(), cancel)
                .await?
        };
        if local.is_some() && cues.is_empty() {
            bail!(NO_STT_CUES_ERROR);
        }
        if cues.is_empty() {
            cues = self
                .auto_stt(
                    request.transcript_source,
                    &request.url,
                    dir.path(),
                    None,
                    request.max_source_sec,
                    12,
                    &request.caption_language,
                    cancel,
                    progress,
                )
                .await?
                .0;
        } else {
            progress(JobProgress {
                stage: "transcribe".into(),
                percent: 100.,
                message: format!(
                    "{} cue dari {}",
                    cues.len(),
                    if local.is_some() { "audio" } else { "subtitle" }
                ),
                clip: None,
            })
            .await;
        }
        let cues = within_limit(cues, request.max_source_sec);
        let candidates = self
            .select(
                &cues,
                &request.params,
                request.description.as_deref(),
                true,
                &[],
                &request.caption_options,
                cancel,
            )
            .await?;
        let preview_split = request
            .split_screen
            .as_ref()
            .filter(|config| !config.three_panel());
        let split = self
            .prepare_split(preview_split, None, dir.path(), true, true, None, cancel)
            .await?;
        let broll_summaries = split.as_ref().map(|split| {
            split
                .catalog
                .iter()
                .filter_map(|clip| Some((clip.id.clone(), clip.description.clone()?)))
                .collect()
        });
        let mut planned = Vec::with_capacity(candidates.len());
        for moment in candidates {
            let split_timeline = if let Some(split) = &split {
                Some(
                    self.split_timeline(split, (moment.start, moment.end), &cues, None, cancel)
                        .await?,
                )
            } else {
                None
            };
            planned.push(PreviewCandidate {
                moment,
                split_timeline,
            });
        }
        let cues = cues
            .into_iter()
            .map(|c| TranscriptCue {
                start: llm::round_time(c.start),
                end: llm::round_time(c.end),
                words: vec![],
                ..c
            })
            .collect();
        Ok(PreviewResult {
            candidates: planned,
            cues,
            broll_summaries,
        })
    }
    pub async fn run_frame(
        &self,
        request: &FrameRequest,
        cancel: &CancellationToken,
    ) -> Result<FrameResult> {
        let local = self.local_primary(request.primary_source.as_ref(), &request.url)?;
        if !request.at_sec.is_finite() || request.at_sec < 0. {
            bail!("invalid_frame_payload");
        }
        let normalized = request.out_path.replace('\\', "/");
        let relative = relative_output(&normalized)?;
        fs::create_dir_all(&self.config.clips_dir)?;
        let root = self.config.clips_dir.canonicalize()?;
        let dest = destination_in(&root, &relative)?;
        clean_frames(&root.join(".frames"));
        let dir = self.workdir("frame-")?;
        let (width, height) = request.aspect_ratio.output_size();
        let offset = if request.live_stream_id.is_some() {
            request.at_sec
        } else if local.is_some() {
            0.
        } else {
            (request.at_sec - 1.).max(0.)
        };
        let source = if let Some(id) = &request.live_stream_id {
            let dvr = live::Dvr::open(&self.config.tools, &request.url, cancel).await?;
            if dvr.id() != id {
                bail!(live::ENDED_ERROR);
            }
            dvr.capture(
                &self.config.tools,
                dir.path(),
                "frame-source",
                (offset, dvr.preview_end(offset)),
                cancel,
            )
            .await?
        } else if let Some(path) = local {
            path
        } else {
            self.section(
                &request.url,
                dir.path(),
                "frame-source",
                (offset, request.at_sec + 3.),
                request
                    .split_screen
                    .as_ref()
                    .is_some_and(SplitScreenConfig::is_active),
                Duration::from_secs(100),
                None,
                cancel,
            )
            .await?
        };
        let info = tools::probe_media_cancel(&self.config.tools.ffprobe, &source, cancel).await?;
        let seek = (request.at_sec - offset).min((info.duration - 1. / info.fps).max(0.));
        if request.source_preview {
            let tmp = tempfile::Builder::new()
                .suffix(".mp4")
                .tempfile_in(dest.parent().unwrap())?;
            let mut cmd =
                tools::ffmpeg_threaded(&self.config.tools.ffmpeg, self.config.filter_threads);
            cmd.args(["-ss", &format!("{seek:.6}"), "-i"]).arg(&source);
            cmd.args([
                "-t", "3", "-map", "0:v:0", "-an",
                "-vf", "scale=w='max(2,trunc(min(1280,min(iw,720*dar))/2)*2)':h='max(2,trunc(ow/dar/2)*2)',setsar=1,format=yuv420p",
            ]);
            tools::video_encoder(&mut cmd, &self.config.video_encoder, "28");
            cmd.args(["-movflags", "+faststart"]).arg(tmp.path());
            tools::run(&mut cmd, Duration::from_secs(30), cancel).await?;
            let proxy_info =
                tools::probe_media_cancel(&self.config.tools.ffprobe, tmp.path(), cancel).await?;
            tmp.persist(dest)?;
            return Ok(FrameResult {
                file: relative.to_string_lossy().replace('\\', "/"),
                width: proxy_info.width,
                height: proxy_info.height,
                source_width: Some(info.display_width),
                source_height: Some(info.display_height),
                at_sec: request.at_sec,
            });
        }
        let tmp = tempfile::Builder::new()
            .suffix(".jpg")
            .tempfile_in(dest.parent().unwrap())?;
        if request.aspect_ratio == AspectRatio::Portrait {
            // A frame payload has no storyboard; only the first B-roll source is needed.
            let mut frame_split = request.split_screen.clone();
            if let Some(config) = &mut frame_split {
                if !config.three_panel() {
                    config.clips.truncate(1);
                }
            }
            if let Some(split) = self
                .prepare_split(
                    frame_split.as_ref(),
                    None,
                    dir.path(),
                    false,
                    true,
                    None,
                    cancel,
                )
                .await?
            {
                let (top_panel, bottom_panel, secondary_seek, first_is_image) =
                    if split.config.three_panel() {
                        let [top, bottom] = self.resolve_three_panel_images(&split, None)?;
                        (top, Some(bottom), 0., true)
                    } else {
                        let first = split
                            .clips
                            .get(&split.catalog[0].id)
                            .context("missing B-roll source")?;
                        let offset = split.config.sync_offset();
                        let desired_seek =
                            if split.config.loop_secondary_active() && !first.is_image {
                                let c_frames = (first.duration_sec * 30.).round().max(1.) as i64;
                                let o_frames = split_screen::quantize_offset_frames(offset);
                                if o_frames > 0 {
                                    0.
                                } else {
                                    (((-o_frames) % c_frames + c_frames) % c_frames) as f64 / 30.
                                }
                            } else {
                                -offset
                            };
                        let secondary_seek = split_screen::secondary_seek(desired_seek, first);
                        (first.path.clone(), None, secondary_seek, first.is_image)
                    };
                let layout = split_screen::split_panel_dims_for(&split.config);
                let subtitle = if request.captions {
                    let style = subtitles::with_split_seam(
                        request.caption_style.as_ref(),
                        (!split.config.three_panel()).then_some(layout.seam_y_frac),
                    );
                    let path = dir.path().join("caption.ass");
                    let cues = [TranscriptCue {
                        start: 0.,
                        end: 2.,
                        text: request.caption_sample.clone(),
                        words: vec![],
                    }];
                    fs::write(
                        &path,
                        subtitles::ass_text(&cues, width, height, false, style.as_ref()),
                    )?;
                    let mut filter = format!("subtitles={}", escape_filter_option(&path));
                    if let Some(fonts) = &self.config.font_dir {
                        filter.push_str(&format!(":fontsdir={}", escape_filter_option(fonts)));
                    }
                    Some(filter)
                } else {
                    None
                };
                let speakers = if request.reframe == ReframeMode::FaceTracking {
                    let faces = self.faces.clone();
                    let path = source.clone();
                    let end = (seek + 2.).min(info.duration);
                    tokio::task::spawn_blocking(move || {
                        faces
                            .track_active_speaker(&path, seek, end)
                            .unwrap_or_default()
                    })
                    .await?
                } else {
                    Vec::new()
                };
                check_cancel(cancel)?;
                split_screen::extract_split_cover_frame(
                    &self.config.tools.ffmpeg,
                    (&source, seek),
                    (&top_panel, secondary_seek, first_is_image),
                    bottom_panel.as_deref(),
                    &split.config,
                    PrimaryPanelFraming {
                        reframe: request.reframe,
                        free_crop: request.free_crop.as_ref(),
                        speakers: &speakers,
                    },
                    subtitle.as_deref(),
                    tmp.path(),
                    cancel,
                )
                .await?;
                if fs::metadata(tmp.path())?.len() == 0 {
                    bail!("frame_render_failed");
                }
                tmp.persist(dest)?;
                return Ok(FrameResult {
                    file: relative.to_string_lossy().replace('\\', "/"),
                    width,
                    height,
                    source_width: Some(info.display_width),
                    source_height: Some(info.display_height),
                    at_sec: request.at_sec,
                });
            }
        }
        let start = (seek - 1.).max(0.);
        let opts = RenderOptions {
            reframe: request.reframe,
            free_crop: request.free_crop.clone(),
            two_speakers: request.two_speakers,
            facecam: request.facecam,
            captions: request.captions,
            aspect_ratio: request.aspect_ratio,
            caption_style: request.caption_style.clone(),
            timeline_offset: offset,
            ..Default::default()
        };
        let cues = if request.captions {
            vec![TranscriptCue {
                start: offset + start,
                end: offset + start + 2.,
                text: request.caption_sample.clone(),
                words: vec![],
            }]
        } else {
            vec![]
        };
        let moment = Moment {
            start,
            end: (start + 2.).min(info.duration),
            title: "frame".into(),
            ..Default::default()
        };
        let rendered = dir.path().join("render.mp4");
        self.render_one(&source, &moment, &cues, &rendered, &opts, cancel)
            .await?;
        tools::run(
            tools::ffmpeg(&self.config.tools.ffmpeg)
                .args(["-ss", &format!("{:.6}", seek - start), "-i"])
                .arg(&rendered)
                .args(["-frames:v", "1", "-q:v", "3"])
                .arg(tmp.path()),
            Duration::from_secs(20),
            cancel,
        )
        .await?;
        if fs::metadata(tmp.path())?.len() == 0 {
            bail!("frame_render_failed");
        }
        tmp.persist(dest)?;
        Ok(FrameResult {
            file: relative.to_string_lossy().replace('\\', "/"),
            width,
            height,
            source_width: Some(info.display_width),
            source_height: Some(info.display_height),
            at_sec: request.at_sec,
        })
    }
    #[allow(clippy::too_many_arguments)]
    async fn add_hook(
        &self,
        source: &Path,
        moment: &Moment,
        clip: &Path,
        pre_reframed_cover: Option<&Path>,
        template: HookTemplate,
        motion: HookMotion,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let sidecar = hook_thumbnail::poster_path(clip);
        remove_hook_poster(&sidecar)?;
        // A requested cover path also indicates that the job has hooks enabled.
        // The file itself may be missing if reframed cover extraction failed.
        let Some(pre_reframed_cover) = pre_reframed_cover else {
            return Ok(());
        };
        let Some(text) = hook_banner_text(moment) else {
            return Ok(());
        };
        self.add_intro_hook(
            (source, moment.start, moment.end - moment.start),
            clip,
            Some(pre_reframed_cover),
            MergeIntroHook {
                text: text.to_owned(),
                template,
                motion,
            },
            cancel,
        )
        .await
    }

    async fn add_intro_hook(
        &self,
        (source, start, duration): (&Path, f64, f64),
        clip: &Path,
        pre_reframed_cover: Option<&Path>,
        MergeIntroHook {
            text,
            template,
            motion,
        }: MergeIntroHook,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let sidecar = hook_thumbnail::poster_path(clip);
        let parent = clip.parent().unwrap();
        let dir = tempfile::Builder::new()
            .prefix(".hook-")
            .tempdir_in(parent)?;
        let meta = tools::probe_media_cancel(&self.config.tools.ffprobe, clip, cancel).await?;
        let (cover, needs_focus) = if let Some(pre_reframed_cover) =
            pre_reframed_cover.filter(|cover| {
                image::image_dimensions(cover).is_ok_and(|dims| dims == (meta.width, meta.height))
            }) {
            (pre_reframed_cover.to_owned(), false)
        } else {
            let cover = dir.path().join("cover.png");
            hook_thumbnail::cover_frame(
                &self.config.tools.ffmpeg,
                source,
                start,
                duration,
                &cover,
                cancel,
            )
            .await?;
            (cover, true)
        };
        let faces = self.faces.clone();
        let fonts = self.config.font_dir.clone().unwrap_or_default();
        // Move the temporary directory into the blocking task so it lives through rendering.
        let (thumb, dir) = tokio::task::spawn_blocking(move || {
            let thumb = dir.path().join("hook.png");
            let focus = if needs_focus {
                faces.detect_cover_face_focus(&cover)
            } else {
                None
            };
            if motion.is_none() {
                hook_thumbnail::render_hook_thumbnail_with_template(
                    &cover,
                    &text,
                    meta.width,
                    meta.height,
                    focus,
                    fonts,
                    template,
                    &thumb,
                )?;
            } else {
                hook_thumbnail::render_hook_layers(
                    &cover,
                    &text,
                    meta.width,
                    meta.height,
                    focus,
                    fonts,
                    template,
                    &thumb,
                    hook_thumbnail::IntroLayers {
                        background: &dir.path().join("hook-bg.png"),
                        text: &dir.path().join("hook-text.png"),
                    },
                )?;
            }
            Ok::<_, anyhow::Error>((thumb, dir))
        })
        .await??;
        check_cancel(cancel)?;
        // Publish the complete PNG atomically, independent of the optional intro.
        fs::rename(&thumb, &sidecar)?;
        let tmp = tempfile::Builder::new()
            .prefix(".intro-")
            .suffix(".mp4")
            .tempfile_in(parent)?;
        hook_thumbnail::intro(
            &self.config.tools.ffmpeg,
            &self.config.tools.ffprobe,
            clip,
            &sidecar,
            // `intro` ignores the layers for none/none and uses the flat poster.
            Some(hook_thumbnail::IntroLayers {
                background: &dir.path().join("hook-bg.png"),
                text: &dir.path().join("hook-text.png"),
            }),
            tmp.path(),
            meta,
            &self.config.video_encoder,
            self.config.filter_threads,
            cancel,
            motion,
        )
        .await?;
        tmp.persist(clip)?;
        Ok(())
    }
    async fn run_editor_caption_prep(
        &self,
        job: &JobData,
        prep: &EditorCaptionPrepJob,
        cancel: &CancellationToken,
    ) -> Result<JobResult> {
        check_cancel(cancel)?;
        if prep.ranges.is_empty() || prep.ranges.len() > EDITOR_MAX_PREP_RANGES {
            bail!("invalid editorCaptionPrep ranges");
        }
        let mut total_span = 0.0;
        for r in &prep.ranges {
            if !r.start_sec.is_finite()
                || !r.end_sec.is_finite()
                || r.start_sec < 0.
                || r.end_sec <= r.start_sec
            {
                bail!("invalid editorCaptionPrep range bounds");
            }
            total_span += r.end_sec - r.start_sec;
        }
        if total_span > EDITOR_MAX_PREP_SPAN_SEC + 1e-6 {
            bail!("editorCaptionPrep total span exceeds 1800s");
        }
        let merged = EditorCaptionSource::merge_ranges(&prep.ranges, None);
        if merged.is_empty() {
            bail!("invalid editorCaptionPrep ranges");
        }
        fs::create_dir_all(&self.config.clips_dir)?;
        let clips_root = self
            .config
            .clips_dir
            .canonicalize()
            .unwrap_or_else(|_| self.config.clips_dir.clone());
        let dir = self.workdir("caption-prep-")?;
        let identity = job_caption_identity(job);
        let local = self.local_primary(job.primary_source.as_ref(), &job.url)?;
        if let Some(path) = local {
            let info = tools::probe_media_cancel(&self.config.tools.ffprobe, &path, cancel).await?;
            if !info.has_audio {
                bail!("caption_no_audio");
            }
            let stt = self
                .transcriber()
                .map_err(|e| anyhow!("caption_provider_unavailable: {e}"))?;
            let mut cues = Vec::new();
            let mut covered = Vec::new();
            for seg in &merged {
                let start = seg.start_sec.min(info.duration);
                let end = seg.end_sec.min(info.duration);
                if end <= start {
                    continue;
                }
                let batch = stt
                    .media(
                        &path,
                        Some((start, end)),
                        start,
                        &job.caption_language,
                        dir.path(),
                        cancel,
                    )
                    .await?;
                check_cancel(cancel)?;
                cues.extend(batch);
                covered.push(MediaCutSegment {
                    start_sec: start,
                    end_sec: end,
                });
            }
            let source = subtitles::build_editor_caption_source(
                &identity,
                &cues,
                &covered,
                Some(info.duration),
            );
            let merged_source = match &job.editor_caption_source {
                Some(existing) => existing.merge(&source, Some(info.duration)),
                None => source,
            };
            return Ok(JobResult {
                clips: vec![],
                editor_caption_source: Some(merged_source),
                editor_composition: None,
            });
        }

        if job.transcript_source != TranscriptSource::LiveChatStt {
            if let Ok(vtt_cues) = self.fetch_cues(&job.url, dir.path(), cancel).await {
                check_cancel(cancel)?;
                if !vtt_cues.is_empty() {
                    let max_end = vtt_cues
                        .iter()
                        .map(|c| c.end)
                        .chain(merged.iter().map(|r| r.end_sec))
                        .fold(0.0_f64, f64::max);
                    let source = subtitles::build_editor_caption_source(
                        &identity,
                        &vtt_cues,
                        &[MediaCutSegment {
                            start_sec: 0.,
                            end_sec: max_end,
                        }],
                        None,
                    );
                    let merged_source = match &job.editor_caption_source {
                        Some(existing) => existing.merge(&source, None),
                        None => source,
                    };
                    return Ok(JobResult {
                        clips: vec![],
                        editor_caption_source: Some(merged_source),
                        editor_composition: None,
                    });
                }
            }
        }
        if job.transcript_source == TranscriptSource::Youtube {
            bail!("caption_subtitles_unavailable");
        }
        let stt = self
            .transcriber()
            .map_err(|e| anyhow!("caption_provider_unavailable: {e}"))?;
        let cached_entries = editor_source_cache::find_verified_entries(
            &clips_root,
            &job.url,
            None,
            job.editor_source_cache_scope.as_deref(),
        );
        if cached_entries.is_empty() {
            bail!("caption_media_uncached");
        }
        let mut cues = Vec::new();
        let mut covered = Vec::new();
        for req in &merged {
            let mut cursor = req.start_sec;
            for entry in &cached_entries {
                if entry.end_sec <= cursor + 1e-6 {
                    continue;
                }
                if entry.start_sec > cursor + 0.05 {
                    cursor = cursor.max(entry.start_sec);
                }
                if cursor >= req.end_sec - 1e-6 {
                    break;
                }
                let sub_start = cursor.max(entry.start_sec);
                let sub_end = req.end_sec.min(entry.end_sec);
                if sub_end <= sub_start + 1e-6 {
                    continue;
                }
                let info =
                    tools::probe_media_cancel(&self.config.tools.ffprobe, &entry.path, cancel)
                        .await?;
                let file_start = (sub_start - entry.start_sec).max(0.);
                let file_end = (sub_end - entry.start_sec).min(info.duration);
                if file_end <= file_start + 1e-6 {
                    continue;
                }
                let actual_end = entry.start_sec + file_end;
                if info.has_audio {
                    let batch = stt
                        .media(
                            &entry.path,
                            Some((file_start, file_end)),
                            entry.start_sec + file_start,
                            &job.caption_language,
                            dir.path(),
                            cancel,
                        )
                        .await?;
                    check_cancel(cancel)?;
                    cues.extend(batch);
                }
                covered.push(MediaCutSegment {
                    start_sec: entry.start_sec + file_start,
                    end_sec: actual_end,
                });
                cursor = actual_end;
                if cursor >= req.end_sec - 1e-6 {
                    break;
                }
            }
        }
        if covered.is_empty() {
            bail!("caption_media_uncached");
        }
        let source = subtitles::build_editor_caption_source(&identity, &cues, &covered, None);
        let merged_source = match &job.editor_caption_source {
            Some(existing) => existing.merge(&source, None),
            None => source,
        };
        Ok(JobResult {
            clips: vec![],
            editor_caption_source: Some(merged_source),
            editor_composition: None,
        })
    }

    async fn run_editor_composition_prep(
        &self,
        job: &JobData,
        prep: &EditorCompositionPrepJob,
        cancel: &CancellationToken,
    ) -> Result<JobResult> {
        check_cancel(cancel)?;
        if job.ranges.len() != 1 {
            bail!("editorCompositionPrep requires exactly one range");
        }
        let normalized = prep.out_path.replace('\\', "/");
        if !normalized.starts_with(".editor-composition/") || !normalized.ends_with(".mp4") {
            bail!("invalid editorCompositionPrep outPath");
        }
        let relative = relative_output(&normalized)?;
        fs::create_dir_all(&self.config.clips_dir)?;
        let root = self.config.clips_dir.canonicalize()?;
        let dest = destination_in(&root, &relative)?;
        let local = self
            .local_primary(job.primary_source.as_ref(), &job.url)?
            .ok_or_else(|| anyhow!("composition_source_not_ready"))?;
        let local_info =
            tools::probe_media_cancel(&self.config.tools.ffprobe, &local, cancel).await?;
        let offset = prep.primary_timeline_offset.unwrap_or(0.);
        if !offset.is_finite() || offset < 0. {
            bail!("invalid primaryTimelineOffset");
        }
        let range = &job.ranges[0];
        let mut mapped_proxy_inputs: Option<Vec<PrimaryCutInput<'_>>> = None;
        let mut effective_primary_segments = range.primary_segments.clone();
        if let Some(seg_map) = prep.primary_segment_map.as_deref() {
            if !EditorSourceSegmentMap::valid_list(seg_map) {
                bail!("invalid primarySegmentMap");
            }
            let edl_cuts = MediaCutSegment::effective_cuts(
                range.start,
                range.end,
                range.primary_segments.as_deref(),
            );
            if !MediaCutSegment::valid_for(&edl_cuts, None) {
                bail!("invalid primary cuts");
            }
            let mut inputs = Vec::with_capacity(edl_cuts.len());
            for cut in &edl_cuts {
                let Some((proxy_start, requested_span)) =
                    EditorSourceSegmentMap::map_cut_to_proxy(seg_map, *cut, 0.05)
                else {
                    bail!("composition_source_not_ready");
                };
                if proxy_start + requested_span > local_info.duration + 0.101 {
                    bail!("invalid primary cuts");
                }
                let avail = (local_info.duration - proxy_start).max(0.);
                if avail < 0.05 {
                    bail!("invalid primary cuts");
                }
                inputs.push(PrimaryCutInput {
                    video: &local,
                    start: proxy_start,
                    raw_span: requested_span.min(avail).max(0.001),
                    frames: MediaCutSegment::frames(cut.start_sec, cut.end_sec),
                    has_audio: local_info.has_audio,
                    verified_slice: None,
                });
            }
            effective_primary_segments = Some(edl_cuts);
            mapped_proxy_inputs = Some(inputs);
        } else if let Some(cuts) = &range.primary_segments {
            if !MediaCutSegment::valid_for(cuts, Some(offset + local_info.duration + 0.1)) {
                bail!("invalid primary cuts");
            }
        } else if range.start < offset - 0.001
            || range.end > offset + local_info.duration + 0.101
            || range.end - range.start < 0.2 - 1e-9
        {
            bail!("invalid clip range");
        }
        let split_config = job.split_screen.as_ref().filter(|config| {
            job.facecam_layout.is_none()
                && job.aspect_ratio == AspectRatio::Portrait
                && config.is_active()
        });
        if let Some(split) = split_config {
            if split
                .clips
                .iter()
                .any(|clip| clip.kind == MediaSourceKind::Url)
            {
                bail!("composition_source_not_ready");
            }
        }
        let dir = self.workdir("composition-prep-")?;
        let valid_ranges = [(0usize, range)];
        let allowed_broll_ids = split_config
            .filter(|config| !config.three_panel())
            .and_then(|config| explicit_manual_broll_ids(config, &valid_ranges));
        let prepared_split = self
            .prepare_split(
                split_config,
                allowed_broll_ids.as_ref(),
                dir.path(),
                false,
                true,
                None,
                cancel,
            )
            .await?;
        let validated_split_parts = if let Some(parts) = range.split_parts.as_deref() {
            let edl_cuts = MediaCutSegment::effective_cuts(
                range.start,
                range.end,
                effective_primary_segments.as_deref(),
            );
            Some(SplitPart::validate_and_normalize(
                parts,
                &edl_cuts,
                split_config,
                false,
            )?)
        } else {
            None
        };
        let (panel_images, panel_part_images) =
            if let Some(split) = prepared_split.as_deref().filter(|s| s.config.three_panel()) {
                if let Some(parts) = validated_split_parts.as_deref() {
                    let cut_count = MediaCutSegment::effective_cuts(
                        range.start,
                        range.end,
                        effective_primary_segments.as_deref(),
                    )
                    .len();
                    let (first, timed) =
                        self.resolve_three_panel_part_images(split, parts, cut_count)?;
                    (Some(first), timed)
                } else {
                    (
                        Some(self.resolve_three_panel_images(split, range.panel_images.as_ref())?),
                        None,
                    )
                }
            } else {
                (None, None)
            };
        let cues = cues_from_editor_caption_source(job.editor_caption_source.as_ref());
        let using_segment_map = mapped_proxy_inputs.is_some();
        let eff_offset = if using_segment_map { 0. } else { offset };
        let window = Moment {
            start: if using_segment_map {
                range.start.max(0.)
            } else {
                (range.start - offset).max(0.)
            },
            end: if using_segment_map {
                range.end.max(range.start)
            } else {
                ((range.end - offset).max(0.)).min(local_info.duration)
            },
            title: String::new(),
            reason: String::new(),
            hook_text: None,
            viral_score: None,
            scores: None,
            primary_goal_fit: None,
            selection_reason: None,
            hook_variants: vec![],
        };
        let opts = RenderOptions {
            reframe: job.reframe,
            free_crop: job.free_crop.clone(),
            aspect_ratio: job.aspect_ratio,
            captions: false,
            two_speakers: job.two_speakers,
            facecam: job.facecam,
            facecam_layout: job.facecam_layout,
            caption_style: None,
            watermarks: vec![],
            source_watermark: None,
            normalize_audio: false,
            timeline_offset: eff_offset,
            primary_segments: effective_primary_segments,
            split_screen: prepared_split,
            split_timeline: range.split_timeline.clone(),
            resolved_split_timeline: range.resolved_split_timeline.clone(),
            split_parts: validated_split_parts,
            panel_images,
            panel_part_images,
            exact_range: true,
            editor_timeline_version: Some(1),
            editor_caption_source: None,
            caption_cue_edits: None,
            motion_segments: None,
            composition_analysis: job.editor_composition_analysis.clone(),
            composition_prep: Some(prep.clone()),
        };
        let rendered = self
            .render_window(
                &local,
                None,
                &window,
                &cues,
                &dest,
                &opts,
                mapped_proxy_inputs.as_deref(),
                None,
                None,
                EngagementOverlays::default(),
                cancel,
            )
            .await?;
        Ok(JobResult {
            clips: vec![],
            editor_caption_source: None,
            editor_composition: Some(EditorCompositionJobResult {
                file: relative.to_string_lossy().replace('\\', "/"),
                frame_count: rendered.frame_count,
                analysis: Some(rendered.analysis),
            }),
        })
    }

    pub async fn run_job<F, Fut>(
        &self,
        job: &JobData,
        cancel: &CancellationToken,
        mut on_progress: F,
    ) -> Result<JobResult>
    where
        F: FnMut(JobProgress) -> Fut,
        Fut: Future<Output = ()>,
    {
        check_cancel(cancel)?;
        if let Some(prep) = &job.editor_caption_prep {
            return self.run_editor_caption_prep(job, prep, cancel).await;
        }
        if let Some(prep) = &job.editor_composition_prep {
            return self.run_editor_composition_prep(job, prep, cancel).await;
        }
        let render_deadline_ms = job.render_deadline_at_pickup();
        let scope = job.editor_source_cache_scope.as_deref();
        let seed_previews = scope.is_some() || self.effective_cookies_file().is_none();
        let mut seed_budget = EDITOR_PREVIEW_SEED_TIMEOUT;
        let local = self.local_primary(job.primary_source.as_ref(), &job.url)?;
        let local_info = if let Some(path) = &local {
            Some(tools::probe_media_cancel(&self.config.tools.ffprobe, path, cancel).await?)
        } else {
            None
        };
        let split_config = job.split_screen.as_ref().filter(|config| {
            job.facecam_layout.is_none()
                && job.aspect_ratio == AspectRatio::Portrait
                && config.is_active()
        });
        if job.job_id.is_empty()
            || job.job_id.len() > 64
            || !job
                .job_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            bail!("job_id tidak valid: {:?}", job.job_id);
        }
        fs::create_dir_all(&self.config.clips_dir)?;
        let clips_root = self
            .config
            .clips_dir
            .canonicalize()
            .unwrap_or_else(|_| self.config.clips_dir.clone());
        render_source_cache::prune_before_job(&clips_root, &self.config.render_source_cache);
        let minimum = std::env::var("MIN_FREE_GB")
            .ok()
            .and_then(|s| s.trim().parse::<f64>().ok())
            .unwrap_or(5.0);
        let free = fs2::available_space(&self.config.clips_dir)? as f64 / (1024_f64.powi(3));
        if free < minimum {
            bail!("Ruang disk tinggal {free:.1} GB, minimal {minimum:.0} GB. Hapus clip lama lalu jalankan ulang job.");
        }
        let manual = job.mode == JobMode::Manual;
        if job.live_stream_id.is_some() && (!manual || local.is_some()) {
            bail!("A YouTube DVR window requires a manual job with a YouTube URL.");
        }
        let (dvr, live_vod_duration) = if local.is_none() {
            let probe = live::status_with_duration(&self.config.tools, &job.url, cancel).await;
            check_cancel(cancel)?;
            let probe = probe.map_err(|err| {
                if job.live_stream_id.is_some() {
                    let message = err.to_string().to_ascii_lowercase();
                    if message.contains("not currently live")
                        || message.contains("live stream recording is not available")
                    {
                        return anyhow!(live::ENDED_ERROR);
                    }
                }
                err
            })?;
            match (probe.status, job.live_stream_id.as_deref()) {
                (live::LiveStatus::IsUpcoming, _) => bail!(live::UPCOMING_ERROR),
                (live::LiveStatus::IsLive, _) if !manual => bail!(live::LIVE_AUTO_ERROR),
                (live::LiveStatus::IsLive, Some(id)) => {
                    let dvr = live::Dvr::open(&self.config.tools, &job.url, cancel).await?;
                    if dvr.id() != id {
                        bail!(live::ENDED_ERROR);
                    }
                    (Some(dvr), None)
                }
                (live::LiveStatus::IsLive, None) => {
                    bail!("Choose a range from the current YouTube DVR window before creating a live clip.");
                }
                (_, Some(_)) => bail!(live::ENDED_ERROR),
                (status, None) => {
                    status.require_recording()?;
                    (None, probe.recording_duration_sec)
                }
            }
        } else {
            (None, None)
        };
        let render_cache = RenderJobCacheCtx {
            scope: self.resolve_render_cache_scope(job),
            is_live_dvr: dvr.is_some(),
            root: render_source_cache::cache_root_for(
                &clips_root,
                &self.config.render_source_cache,
            ),
            limits: CacheLimits::from_policy(&self.config.render_source_cache),
        };
        let exact_range = dvr.is_some()
            || job.hook_text_override.is_some()
            || job.facecam_layout.is_some()
            || job.editor_timeline_version == Some(1);
        if manual {
            for range in &job.ranges {
                if let Some(cuts) = &range.primary_segments {
                    if !MediaCutSegment::valid_for(cuts, local_info.map(|info| info.duration)) {
                        bail!("invalid primary cuts");
                    }
                }
                if let Some(timeline) = range
                    .split_timeline
                    .as_deref()
                    .filter(|timeline| timeline.iter().any(|cut| cut.source_end_sec.is_some()))
                {
                    let has_sources = split_config.is_some_and(|split| {
                        !split.three_panel()
                            && timeline.iter().all(|cut| {
                                split.clips.iter().any(|source| source.id == cut.clip_id)
                            })
                    });
                    if !has_sources || !SplitScreenSegment::valid_manual_timeline(timeline) {
                        bail!("invalid secondary cuts");
                    }
                }
            }
        }
        let mut valid_ranges: Vec<_> = job
            .ranges
            .iter()
            .enumerate()
            .filter(|(_, r)| {
                r.start >= 0.
                    && usable_duration(r.end - r.start)
                    && local_info.is_none_or(|info| r.start < info.duration)
            })
            .collect();
        if let Some(dvr) = &dvr {
            for range in &job.ranges {
                if let Some(cuts) = &range.primary_segments {
                    if MediaCutSegment::stitched_duration(cuts) > live::MAX_RANGE_SEC {
                        bail!("A live clip can be up to 30 minutes long.");
                    }
                    for cut in cuts {
                        dvr.validate_range((cut.start_sec, cut.end_sec))?;
                    }
                } else {
                    dvr.validate_range((range.start, range.end))?;
                }
            }
        }
        valid_ranges.sort_by(|a, b| a.1.start.total_cmp(&b.1.start));
        if manual && valid_ranges.is_empty() {
            bail!("mode manual butuh minimal satu range");
        }
        let stage = |stage: &str, percent, message: String, clip| JobProgress {
            stage: stage.into(),
            percent,
            message,
            clip,
        };
        let dir = self.workdir("clip-")?;
        let limit = (!manual).then_some(job.max_source_sec).flatten();
        let timeout = Duration::from_secs(1800);
        let local_job = local.is_some();
        let mut full = local.map(|path| AcquiredMedia {
            path,
            timing: AcquiredSourceTiming::LegacyOrigin {
                source_origin_sec: 0.0,
            },
            origin: AcquisitionOrigin::CacheHitExact,
        });
        let needs_transcript = !manual
            || job.hook_text_override.is_none()
            || job.captions
            || split_config.is_some_and(SplitScreenConfig::auto_match);
        if !local_job
            && dvr.is_none()
            && needs_transcript
            && job.transcript_source == TranscriptSource::LiveChatStt
        {
            self.transcriber()?;
        }
        let message = if local_job {
            "menyiapkan file video lokal".into()
        } else if dvr.is_some() {
            "menyiapkan rentang DVR".into()
        } else {
            "menyiapkan sumber video".into()
        };
        on_progress(stage("download", 0., message, None)).await;
        if !manual && !local_job {
            let acquired = match limit {
                Some(limit) => match self
                    .render_section_acquired(
                        &render_cache,
                        RenderSourceRole::Primary,
                        &job.url,
                        dir.path(),
                        "source",
                        (0., limit.into()),
                        split_config.is_some(),
                        timeout,
                        None,
                        None,
                        render_deadline_ms,
                        || {
                            on_progress(stage(
                                "download",
                                5.,
                                "mengunduh sumber video".into(),
                                None,
                            ))
                        },
                        cancel,
                    )
                    .await
                {
                    Ok(acq) => acq,
                    Err(err) => {
                        let msg = err.to_string();
                        self.require_short_full_fallback(&job.url, None, &msg, cancel)
                            .await?;
                        self.render_download_full_acquired(
                            &render_cache,
                            RenderSourceRole::Primary,
                            &job.url,
                            dir.path(),
                            "source",
                            timeout,
                            || {
                                on_progress(stage(
                                    "download",
                                    10.,
                                    "section gagal, mengunduh sumber video penuh".into(),
                                    None,
                                ))
                            },
                            cancel,
                        )
                        .await?
                    }
                },
                None => {
                    self.render_download_full_acquired(
                        &render_cache,
                        RenderSourceRole::Primary,
                        &job.url,
                        dir.path(),
                        "source",
                        timeout,
                        || {
                            on_progress(stage(
                                "download",
                                5.,
                                "mengunduh sumber video".into(),
                                None,
                            ))
                        },
                        cancel,
                    )
                    .await?
                }
            };
            if acquired.origin.is_cache_hit() {
                on_progress(stage(
                    "download",
                    50.,
                    "menggunakan sumber video tersimpan".into(),
                    None,
                ))
                .await;
            }
            full = Some(acquired);
        }
        let existing_covers_all = manual
            && job.editor_caption_source.as_ref().is_some_and(|src| {
                valid_ranges.iter().all(|(_, r)| {
                    let edl = MediaCutSegment::effective_cuts(
                        r.start,
                        r.end,
                        r.primary_segments.as_deref(),
                    );
                    src.covers_edl(&edl)
                })
            });
        // Social captions need the clip's words even when nothing else does:
        // subtitles are fetched best effort, STT only when it is configured.
        let caption_cues = self.llm.is_some() && manual && !local_job && dvr.is_none();
        let caption_stt = self.llm.is_some()
            && manual
            && dvr.is_none()
            && job.transcript_source != TranscriptSource::Youtube
            && self.transcriber().is_ok();
        let mut global_vtt = false;
        let mut global_stt_windows: Vec<(f64, f64)> = Vec::new();
        let mut cues = if existing_covers_all {
            cues_from_editor_caption_source(job.editor_caption_source.as_ref())
        } else if local_job || dvr.is_some() || (!needs_transcript && !caption_cues) {
            vec![]
        } else if manual && !job.captions && (split_config.is_some() || !needs_transcript) {
            if split_config.is_some_and(SplitScreenConfig::auto_match) || caption_cues {
                on_progress(stage(
                    "download",
                    10.,
                    format!("mengunduh subtitle untuk {} rentang", valid_ranges.len()),
                    None,
                ))
                .await;
                let fetched = self
                    .optional_cues(TranscriptSource::Auto, &job.url, dir.path(), cancel)
                    .await?;
                global_vtt = !fetched.is_empty();
                fetched
            } else {
                vec![]
            }
        } else {
            if manual {
                on_progress(stage(
                    "download",
                    10.,
                    format!("mengunduh subtitle untuk {} rentang", valid_ranges.len()),
                    None,
                ))
                .await;
            }
            let fetched = self
                .optional_cues(job.transcript_source, &job.url, dir.path(), cancel)
                .await?;
            global_vtt = !fetched.is_empty();
            fetched
        };
        on_progress(stage(
            "download",
            100.,
            if manual && !cues.is_empty() {
                "subtitle siap"
            } else {
                "media siap dirender"
            }
            .into(),
            None,
        ))
        .await;
        check_cancel(cancel)?;
        let needs_split_cues = split_config.is_some_and(SplitScreenConfig::auto_match)
            && valid_ranges.iter().any(|(_, range)| {
                range.split_timeline.as_ref().is_none_or(Vec::is_empty)
                    && range.split_parts.as_ref().is_none_or(Vec::is_empty)
            });
        let requires_manual_stt = !existing_covers_all
            && (job.captions
                || (dvr.is_none() && split_config.is_none() && job.hook_text_override.is_none()));
        let manual_stt = if cues.is_empty()
            && !existing_covers_all
            && manual
            && !local_job
            && (requires_manual_stt || needs_split_cues || caption_stt)
        {
            if requires_manual_stt {
                Some(self.transcriber()?)
            } else {
                self.transcriber().ok()
            }
        } else {
            None
        };
        if let Some(info) = local_info.filter(|_| !manual) {
            on_progress(stage(
                "transcribe",
                0.,
                "mentranskrip video lokal...".into(),
                None,
            ))
            .await;
            let local_end = limit.map_or(info.duration, |l| f64::from(l).min(info.duration));
            cues = self
                .local_cues(
                    full.as_ref()
                        .map(|a| a.path.as_path())
                        .context("missing primary source")?,
                    info,
                    limit.map(|limit| (0., f64::from(limit))),
                    &job.caption_language,
                    dir.path(),
                    cancel,
                )
                .await?;
            if cues.is_empty() {
                bail!(NO_STT_CUES_ERROR);
            }
            if local_end > 0. {
                global_stt_windows.push((0., local_end));
            }
            on_progress(stage(
                "transcribe",
                100.,
                format!("{} cue dari audio", cues.len()),
                None,
            ))
            .await;
        } else if cues.is_empty() && !manual {
            let (auto_cues, covered_windows) = self
                .auto_stt(
                    job.transcript_source,
                    &job.url,
                    dir.path(),
                    full.as_ref().map(|a| a.path.as_path()),
                    limit,
                    job.params.clip_count.saturating_mul(2).clamp(6, 10),
                    &job.caption_language,
                    cancel,
                    &mut on_progress,
                )
                .await?;
            cues = auto_cues;
            global_stt_windows = covered_windows;
        } else if !cues.is_empty() && !existing_covers_all {
            on_progress(stage("transcribe", 0., "menyiapkan transkrip".into(), None)).await;
            on_progress(stage(
                "transcribe",
                100.,
                format!("{} cue dari subtitle", cues.len()),
                None,
            ))
            .await;
        }
        let mut cues = within_limit(cues, limit);
        on_progress(stage("select", 0., "memilih momen".into(), None)).await;
        let mut moments = if manual {
            valid_ranges
                .iter()
                .map(|(index, r)| Moment {
                    start: if local_job || exact_range || r.primary_segments.is_some() {
                        r.start
                    } else {
                        llm::round_time(r.start)
                    },
                    end: if let Some(info) = local_info {
                        r.end.min(info.duration)
                    } else if exact_range || r.primary_segments.is_some() {
                        r.end
                    } else {
                        llm::round_time(r.end)
                    },
                    title: r
                        .title
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| cut(s, 70))
                        .unwrap_or_else(|| {
                            if dvr.is_some() {
                                format!("Live clip {}", index + 1)
                            } else {
                                llm::title_from_cues(&cues, r.start, r.end)
                            }
                        }),
                    reason: r
                        .reason
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| cut(s, 200))
                        .unwrap_or_else(|| "manual".into()),
                    hook_text: job
                        .hook_text_override
                        .clone()
                        .or_else(|| r.hook_text.clone()),
                    viral_score: r.viral_score,
                    scores: r.scores,
                    primary_goal_fit: r.primary_goal_fit,
                    selection_reason: r.selection_reason.clone(),
                    hook_variants: r.hook_variants.clone(),
                })
                .collect()
        } else {
            self.select(
                &cues,
                &job.params,
                job.description.as_deref(),
                false,
                &job.excluded_moments,
                &job.caption_options,
                cancel,
            )
            .await?
        };
        if moments.is_empty() {
            bail!("tidak ada momen yang bisa dirender");
        }
        let total = moments.len();
        on_progress(stage(
            "select",
            100.,
            format!("{total} momen dipilih"),
            None,
        ))
        .await;
        fs::create_dir_all(&self.config.clips_dir)?;
        let root = self.config.clips_dir.canonicalize()?;
        let outdir = destination_in(&root, &Path::new(&job.job_id).join("placeholder"))?
            .parent()
            .unwrap()
            .to_owned();
        let watermarks = if job.watermarks.is_empty() {
            job.watermark.as_slice()
        } else {
            &job.watermarks
        };
        let allowed_broll_ids = if manual {
            split_config
                .filter(|config| !config.three_panel())
                .and_then(|config| explicit_manual_broll_ids(config, &valid_ranges))
        } else {
            None
        };
        let prepared_split = self
            .prepare_split(
                split_config,
                allowed_broll_ids.as_ref(),
                dir.path(),
                !manual || needs_split_cues,
                !manual,
                Some(&render_cache),
                cancel,
            )
            .await?;
        let per_moment_split_parts: Option<Vec<Option<Vec<SplitPart>>>> = if manual {
            let mut validated = Vec::with_capacity(moments.len());
            for i in 0..moments.len() {
                let range = valid_ranges[i].1;
                if let Some(parts) = range.split_parts.as_deref() {
                    let cuts = MediaCutSegment::effective_cuts(
                        range.start,
                        range.end,
                        range.primary_segments.as_deref(),
                    );
                    validated.push(Some(SplitPart::validate_and_normalize(
                        parts,
                        &cuts,
                        split_config,
                        false,
                    )?));
                } else {
                    validated.push(None);
                }
            }
            Some(validated)
        } else {
            None
        };
        let per_moment_panels = if let Some(split) =
            prepared_split.as_deref().filter(|s| s.config.three_panel())
        {
            let mut resolved = Vec::with_capacity(moments.len());
            for i in 0..moments.len() {
                if let Some(parts) = per_moment_split_parts
                    .as_ref()
                    .and_then(|v| v[i].as_deref())
                {
                    let range = valid_ranges[i].1;
                    let cut_count = MediaCutSegment::effective_cuts(
                        range.start,
                        range.end,
                        range.primary_segments.as_deref(),
                    )
                    .len();
                    resolved.push(self.resolve_three_panel_part_images(split, parts, cut_count)?);
                } else {
                    let overrides = if manual {
                        valid_ranges[i].1.panel_images.as_ref()
                    } else {
                        None
                    };
                    resolved.push((self.resolve_three_panel_images(split, overrides)?, None));
                }
            }
            Some(resolved)
        } else {
            None
        };
        let (prepared_source_wm, source_duration) =
            self.prepare_source_watermark(job, dir.path(), cancel).await;
        let caption_identity = job_caption_identity(job);
        let mut opts = RenderOptions {
            reframe: job.reframe,
            free_crop: job.free_crop.clone(),
            aspect_ratio: job.aspect_ratio,
            captions: job.captions,
            two_speakers: job.two_speakers,
            facecam: job.facecam,
            facecam_layout: job.facecam_layout,
            caption_style: job.caption_style.clone(),
            normalize_audio: job.normalize_audio,
            watermarks: watermarks
                .iter()
                .take(WATERMARK_MAX_PER_JOB)
                .filter_map(|w| Some((w.clone(), resolve_asset(&root, &w.file_path)?)))
                .collect(),
            source_watermark: prepared_source_wm,
            timeline_offset: 0.,
            primary_segments: None,
            split_screen: prepared_split,
            split_timeline: None,
            resolved_split_timeline: None,
            split_parts: None,
            panel_images: None,
            panel_part_images: None,
            exact_range,
            editor_timeline_version: job.editor_timeline_version,
            editor_caption_source: job.editor_caption_source.clone(),
            caption_cue_edits: None,
            motion_segments: None,
            composition_analysis: job.editor_composition_analysis.clone(),
            composition_prep: None,
        };
        let outro = job
            .outro
            .as_ref()
            .and_then(|o| resolve_asset(&root, &o.file_path));
        let mut clips = Vec::new();
        let mut cached = None;
        let cold_pad_dur =
            (manual && !local_job && dvr.is_none() && job.editor_timeline_version == Some(1))
                .then(|| {
                    job.primary_source
                        .as_ref()
                        .and_then(|s| s.duration_sec)
                        .filter(|d| d.is_finite() && *d > 0.)
                        .or(source_duration)
                        .or(live_vod_duration)
                })
                .flatten();
        on_progress(stage("render", 0., format!("merender {total} clip"), None)).await;
        for (i, moment) in moments.iter_mut().enumerate() {
            check_cancel(cancel)?;
            let n = i + 1;
            let cuts = manual
                .then(|| valid_ranges[i].1.primary_segments.as_deref())
                .flatten();
            let max_span = if dvr.is_some() {
                live::MAX_RANGE_SEC
            } else {
                f64::INFINITY
            };
            let windows = cuts.map_or_else(
                || vec![(moment.start, moment.end)],
                |cuts| primary_windows(cuts, max_span),
            );
            let mut sections: Vec<AcquiredMedia> = Vec::new();
            let downloads = full
                .is_none()
                .then(|| tempfile::tempdir_in(dir.path()))
                .transpose()?;
            if let Some(downloads) = &downloads {
                let percent = i as f64 * 100. / total as f64;
                on_progress(stage(
                    "download",
                    percent,
                    format!("menyiapkan sumber klip {n}/{total}"),
                    None,
                ))
                .await;
                let win_total = windows.len();
                let mut hit_groups = 0usize;
                let mut downloaded_groups = 0usize;
                for (index, bounds) in windows.iter().copied().enumerate() {
                    let prefix = format!("section-{n:02}-{index:02}");
                    let attempt_timeout =
                        manual_section_attempt_timeout(bounds, timeout, render_deadline_ms);
                    if let Some(dvr) = &dvr {
                        let dl_msg = if win_total > 1 {
                            format!("mengunduh sumber video ({}/{win_total})", index + 1)
                        } else {
                            "mengunduh sumber video".into()
                        };
                        on_progress(stage("download", percent, dl_msg, None)).await;
                        match dvr
                            .capture(
                                &self.config.tools,
                                downloads.path(),
                                &prefix,
                                bounds,
                                cancel,
                            )
                            .await
                        {
                            Ok(path) => {
                                downloaded_groups += 1;
                                sections.push(AcquiredMedia {
                                    path,
                                    timing: AcquiredSourceTiming::LegacyOrigin {
                                        source_origin_sec: bounds.0,
                                    },
                                    origin: AcquisitionOrigin::Downloaded,
                                });
                            }
                            Err(err) => {
                                check_cancel(cancel)?;
                                if live::status(&self.config.tools, &job.url, cancel)
                                    .await
                                    .is_ok_and(|status| status != live::LiveStatus::IsLive)
                                {
                                    bail!(live::ENDED_ERROR);
                                }
                                return Err(err);
                            }
                        }
                    } else {
                        let dl_msg = if win_total > 1 {
                            format!("mengunduh sumber video ({}/{win_total})", index + 1)
                        } else {
                            "mengunduh sumber video".into()
                        };
                        match self
                            .render_section_acquired(
                                &render_cache,
                                RenderSourceRole::Primary,
                                &job.url,
                                downloads.path(),
                                &prefix,
                                bounds,
                                seed_previews || split_config.is_some() || cuts.is_some(),
                                timeout,
                                attempt_timeout,
                                cold_pad_dur,
                                render_deadline_ms,
                                || on_progress(stage("download", percent, dl_msg, None)),
                                cancel,
                            )
                            .await
                        {
                            Ok(acq) => {
                                if acq.origin.is_cache_hit() {
                                    hit_groups += 1;
                                    if win_total > 1 {
                                        on_progress(stage(
                                            "download",
                                            percent,
                                            format!(
                                                "menggunakan sumber video tersimpan ({}/{win_total})",
                                                index + 1
                                            ),
                                            None,
                                        ))
                                        .await;
                                    }
                                } else {
                                    downloaded_groups += 1;
                                }
                                sections.push(acq);
                            }
                            Err(e) => {
                                check_cancel(cancel)?;
                                let msg = e.to_string();
                                if let Some(remaining) = remaining_budget(render_deadline_ms) {
                                    let full_timeout = timeout.min(remaining);
                                    if full_timeout < timeout {
                                        let secs = remaining.as_secs();
                                        if msg.contains("timed out after") {
                                            bail!(
                                                "{EDITOR_SECTION_TIMEOUT_ERROR} Sisa waktu render: {secs}s. {msg}"
                                            );
                                        }
                                        return Err(e);
                                    }
                                }
                                self.require_short_full_fallback(
                                    &job.url,
                                    source_duration,
                                    &msg,
                                    cancel,
                                )
                                .await?;
                                let full_acq = self
                                    .render_download_full_acquired(
                                        &render_cache,
                                        RenderSourceRole::Primary,
                                        &job.url,
                                        dir.path(),
                                        "source",
                                        timeout,
                                        || {
                                            on_progress(stage(
                                                "download",
                                                percent,
                                                "section gagal, mengunduh sumber video penuh"
                                                    .into(),
                                                None,
                                            ))
                                        },
                                        cancel,
                                    )
                                    .await?;
                                if full_acq.origin.is_cache_hit() {
                                    on_progress(stage(
                                        "download",
                                        percent,
                                        "menggunakan sumber video tersimpan".into(),
                                        None,
                                    ))
                                    .await;
                                }
                                full = Some(full_acq);
                                sections.clear();
                                hit_groups = 0;
                                downloaded_groups = 0;
                                break;
                            }
                        }
                    }
                }
                if !sections.is_empty() {
                    if hit_groups > 0 && downloaded_groups == 0 {
                        on_progress(stage(
                            "download",
                            percent,
                            "menggunakan sumber video tersimpan".into(),
                            None,
                        ))
                        .await;
                    } else if hit_groups > 0 && downloaded_groups > 0 {
                        on_progress(stage(
                            "download",
                            percent,
                            format!(
                                "sebagian menggunakan sumber video tersimpan ({hit_groups} tersimpan, {downloaded_groups} diunduh)"
                            ),
                            None,
                        ))
                        .await;
                    }
                }
            }
            let section = sections.first();
            let active_media = section
                .or(full.as_ref())
                .ok_or_else(|| anyhow!("sumber video tidak tersedia untuk render"))?;
            let video = active_media.path.as_path();
            let offset = active_media
                .timing
                .playback_origin_sec()
                .clamp(0., moment.start);
            let mut cluster_infos = Vec::new();
            let mut cluster_inputs = Vec::new();
            if let Some(mut remaining) = cuts.filter(|_| sections.len() > 1) {
                for (sec, &(_start, end)) in sections.iter().zip(&windows) {
                    let info =
                        tools::probe_media_cancel(&self.config.tools.ffprobe, &sec.path, cancel)
                            .await?;
                    let count = remaining.partition_point(|cut| cut.end_sec <= end);
                    let (cluster, rest) = remaining.split_at(count);
                    let sec_origin = sec.timing.playback_origin_sec().max(0.);
                    cluster_inputs.extend(primary_cut_inputs(
                        &sec.path,
                        cluster,
                        sec_origin,
                        info,
                        sec.timing.verified(),
                        0.1,
                    )?);
                    cluster_infos.push(info);
                    remaining = rest;
                }
            }
            opts.timeline_offset = offset;
            opts.primary_segments = if manual {
                valid_ranges[i].1.primary_segments.clone()
            } else {
                None
            };
            opts.split_timeline = if manual {
                valid_ranges[i].1.split_timeline.clone()
            } else {
                None
            };
            opts.resolved_split_timeline = if manual {
                valid_ranges[i].1.resolved_split_timeline.clone()
            } else {
                None
            };
            opts.split_parts = per_moment_split_parts.as_ref().and_then(|v| v[i].clone());
            opts.caption_cue_edits = if manual {
                valid_ranges[i].1.caption_cue_edits.clone()
            } else {
                None
            };
            opts.motion_segments = if manual {
                valid_ranges[i].1.motion_segments.clone()
            } else {
                None
            };
            opts.panel_images = per_moment_panels.as_ref().map(|panels| panels[i].0.clone());
            opts.panel_part_images = per_moment_panels
                .as_ref()
                .and_then(|panels| panels[i].1.clone());
            let match_needs_cues = needs_split_cues
                && opts.split_timeline.as_ref().is_none_or(Vec::is_empty)
                && opts.resolved_split_timeline.as_ref().is_none_or(Vec::is_empty)
                && opts.split_parts.as_ref().is_none_or(Vec::is_empty);
            let mut window = Moment {
                start: moment.start - offset,
                end: moment.end - offset,
                ..moment.clone()
            };
            let local_stt = local_info.filter(|_| {
                !existing_covers_all && manual && (job.captions || match_needs_cues || caption_stt)
            });
            let remote_stt = manual_stt.as_ref().filter(|_| {
                !existing_covers_all && (requires_manual_stt || match_needs_cues || caption_stt)
            });
            let mut range_stt_windows: Vec<(f64, f64)> = Vec::new();
            let range_cues = if local_stt.is_some() || remote_stt.is_some() {
                on_progress(stage(
                    "transcribe",
                    0.,
                    format!("mentranskrip clip {n}/{total}..."),
                    None,
                ))
                .await;
                let mut speech = Vec::new();
                for (index, &(start, end)) in windows.iter().enumerate() {
                    let (batch, covered_end) = if let Some(info) = local_stt {
                        let ce = end.min(info.duration);
                        (
                            self.local_cues(
                                video,
                                info,
                                Some((start, end)),
                                &job.caption_language,
                                dir.path(),
                                cancel,
                            )
                            .await,
                            ce,
                        )
                    } else if let Some(stt) = remote_stt {
                        let (source, bounds, actual_end) = if let Some(sec) = sections.get(index) {
                            let info = if let Some(&info) = cluster_infos.get(index) {
                                info
                            } else {
                                tools::probe_media_cancel(
                                    &self.config.tools.ffprobe,
                                    &sec.path,
                                    cancel,
                                )
                                .await?
                            };
                            if !info.has_audio {
                                range_stt_windows.push((start, end));
                                continue;
                            }
                            let origin = sec.timing.playback_origin_sec().max(0.);
                            let rel_start = (start - origin).max(0.);
                            let avail_end = match sec.timing.verified() {
                                Some(cov) => cov.covered_end_sec.min(origin + info.duration),
                                None => origin + info.duration,
                            };
                            let capped_end = end.min(avail_end);
                            let rel_end = (capped_end - origin).max(rel_start);
                            (
                                sec.path.as_path(),
                                Some((rel_start, rel_end)),
                                start.max(capped_end),
                            )
                        } else {
                            let origin = active_media.timing.playback_origin_sec().max(0.);
                            let rel_start = (start - origin).max(0.);
                            let rel_end = (end - origin).max(rel_start);
                            (video, Some((rel_start, rel_end)), end)
                        };
                        (
                            stt.media(
                                source,
                                bounds,
                                start,
                                &job.caption_language,
                                dir.path(),
                                cancel,
                            )
                            .await,
                            actual_end,
                        )
                    } else {
                        unreachable!()
                    };
                    check_cancel(cancel)?;
                    if job.captions
                        || (remote_stt.is_some() && split_config.is_none() && requires_manual_stt)
                    {
                        speech.extend(batch?);
                        if covered_end > start {
                            range_stt_windows.push((start, covered_end));
                        }
                    } else if let Ok(batch) = batch {
                        speech.extend(batch);
                        if covered_end > start {
                            range_stt_windows.push((start, covered_end));
                        }
                    }
                }
                cues.extend(speech.iter().cloned());
                on_progress(stage(
                    "transcribe",
                    100.,
                    format!("{} cue dari audio", speech.len()),
                    None,
                ))
                .await;
                Some(speech)
            } else {
                None
            };
            let active_cues = range_cues.as_deref().unwrap_or(&cues);
            let known_duration = local_info.map(|info| info.duration).or(source_duration);
            let fresh_caption_source = if dvr.is_some() {
                None
            } else if !range_stt_windows.is_empty() {
                let segs: Vec<_> = range_stt_windows
                    .iter()
                    .map(|&(start_sec, end_sec)| MediaCutSegment { start_sec, end_sec })
                    .collect();
                Some(subtitles::build_editor_caption_source(
                    &caption_identity,
                    active_cues,
                    &segs,
                    known_duration,
                ))
            } else if global_vtt {
                let max_end = cues
                    .iter()
                    .map(|c| c.end)
                    .chain(windows.iter().map(|w| w.1))
                    .fold(known_duration.unwrap_or(0.), f64::max);
                let end = limit.map_or(max_end, |l| f64::from(l).min(max_end));
                (end > 0.).then(|| {
                    subtitles::build_editor_caption_source(
                        &caption_identity,
                        &cues,
                        &[MediaCutSegment {
                            start_sec: 0.,
                            end_sec: end,
                        }],
                        known_duration,
                    )
                })
            } else if !global_stt_windows.is_empty() {
                let capped: Vec<_> = global_stt_windows
                    .iter()
                    .copied()
                    .filter_map(|(s, e)| {
                        let ce = limit.map_or(e, |l| e.min(f64::from(l)));
                        (ce > s).then_some(MediaCutSegment {
                            start_sec: s,
                            end_sec: ce,
                        })
                    })
                    .collect();
                (!capped.is_empty()).then(|| {
                    subtitles::build_editor_caption_source(
                        &caption_identity,
                        &cues,
                        &capped,
                        known_duration,
                    )
                })
            } else {
                None
            };
            let resolved_caption_source = match (&job.editor_caption_source, fresh_caption_source) {
                (Some(existing), Some(fresh)) => Some(existing.merge(&fresh, known_duration)),
                (Some(existing), None) => Some(existing.clone()),
                (None, fresh) => fresh,
            };
            opts.editor_caption_source = resolved_caption_source.clone();
            if let Some(cuts) = cuts.filter(|_| {
                valid_ranges[i]
                    .1
                    .title
                    .as_deref()
                    .is_none_or(|title| title.trim().is_empty())
            }) {
                moment.title = llm::title_from_segment_cues(active_cues, cuts);
                window.title.clone_from(&moment.title);
            }
            let edl_cuts = MediaCutSegment::effective_cuts(
                moment.start,
                moment.end,
                opts.primary_segments.as_deref(),
            );
            let transcript =
                if let Some(src) = opts.editor_caption_source.as_ref().filter(|src| {
                    job.editor_timeline_version == Some(1) && src.covers_edl(&edl_cuts)
                }) {
                    subtitles::resolve_editor_caption_parts(
                        src,
                        opts.caption_cue_edits.as_deref(),
                        &edl_cuts,
                    )
                    .map(|parts| subtitles::editor_resolved_transcript(&parts))
                    .unwrap_or_else(|_| llm::clip_transcript(active_cues, moment.start, moment.end))
                } else if let Some(cuts) = &opts.primary_segments {
                    cuts.iter()
                        .map(|cut| llm::clip_transcript(active_cues, cut.start_sec, cut.end_sec))
                        .filter(|text| !text.is_empty())
                        .collect::<Vec<_>>()
                        .join(" ")
                } else {
                    llm::clip_transcript(active_cues, moment.start, moment.end)
                };
            let effective_duration = if job.editor_timeline_version == Some(1) {
                MediaCutSegment::total_frames(
                    moment.start,
                    moment.end,
                    opts.primary_segments.as_deref(),
                ) as f64
                    / 30.
            } else {
                cuts.map_or(
                    window.end - window.start,
                    MediaCutSegment::stitched_duration,
                )
            };
            let slot = if manual {
                job.manual_range_slots
                    .get(valid_ranges[i].0)
                    .copied()
                    .unwrap_or(n)
            } else {
                n
            };
            let file = match job.clip_file_prefix.as_deref() {
                Some(prefix) if !prefix.is_empty() => format!("{prefix}clip-{slot:02}.mp4"),
                _ => format!("clip-{slot:02}.mp4"),
            };
            let clip = outdir.join(&file);
            if should_write_hook(
                job.hook_banner,
                window.hook_text.as_deref(),
                job.hook_text_override.as_deref(),
            ) {
                if let Some(llm) = &self.llm {
                    if let Some(text) = llm.write_hook(&transcript).await {
                        window.hook_text = Some(text);
                    }
                }
            }
            let hook_enabled = job.hook_banner
                && job
                    .hook_text_override
                    .as_deref()
                    .is_none_or(|text| !text.trim().is_empty());
            let live_overlay =
                job.hook_display_mode.unwrap_or_default() == HookDisplayMode::LiveOverlay;
            let live_hook = (hook_enabled && live_overlay)
                .then(|| hook_banner_text(&window))
                .flatten()
                .map(|text| LiveHook {
                    text,
                    template: job.hook_template,
                    motion: job.hook_motion,
                    duration: job.hook_overlay_duration.unwrap_or_default(),
                });
            let workspace = job.caption_options.workspace_context.as_ref();
            let badge_override = manual
                .then(|| valid_ranges[i].1.micro_prompt_badge.as_ref())
                .flatten()
                .or(job.micro_prompt_badge.as_ref());
            let badge_text = badge_override
                .or_else(|| workspace.and_then(|context| context.micro_prompt_badge.as_ref()))
                .filter(|badge| badge.enabled)
                .map(|badge| badge.resolve_text(&job.caption_language, workspace));
            let cover_path = (hook_enabled && !live_overlay)
                .then(|| dir.path().join(format!("cover-{n:02}.png")));
            let rendered = self
                .render_window(
                    video,
                    active_media.timing.verified(),
                    &window,
                    active_cues,
                    &clip,
                    &opts,
                    (!cluster_inputs.is_empty()).then_some(cluster_inputs.as_slice()),
                    cached,
                    cover_path.as_deref(),
                    EngagementOverlays {
                        hook: live_hook,
                        badge: badge_text.as_deref(),
                    },
                    cancel,
                )
                .await?;
            if let Some(b) = rendered.facebox {
                cached = Some(b);
            }
            let clip_resolved_split_timeline = if opts.split_parts.as_ref().is_none_or(Vec::is_empty)
                && opts.split_timeline.as_ref().is_none_or(Vec::is_empty)
            {
                rendered
                    .analysis
                    .split_timeline
                    .filter(|segs| !segs.is_empty())
            } else {
                None
            };
            let poster = if live_overlay {
                let sidecar = hook_thumbnail::poster_path(&clip);
                match (remove_hook_poster(&sidecar), live_hook) {
                    (Ok(()), Some(hook)) => {
                        let duration = if opts.split_screen.is_some()
                            || opts.exact_range
                            || opts.primary_segments.is_some()
                        {
                            effective_duration
                        } else {
                            effective_duration.max(0.5)
                        };
                        hook_thumbnail::live_cover_frame(
                            &self.config.tools.ffmpeg,
                            &clip,
                            duration,
                            hook.end(duration),
                            &hook.motion,
                            cancel,
                        )
                        .await
                    }
                    (result, _) => result,
                }
            } else {
                let cover_window = opts
                    .primary_segments
                    .as_ref()
                    .and_then(|cuts| cuts.first())
                    .map(|first| Moment {
                        start: (first.start_sec - offset).max(0.),
                        end: first.end_sec - offset,
                        ..window.clone()
                    });
                self.add_hook(
                    video,
                    cover_window.as_ref().unwrap_or(&window),
                    &clip,
                    cover_path.as_deref(),
                    job.hook_template,
                    job.hook_motion,
                    cancel,
                )
                .await
            };
            if let Err(e) = poster {
                log::warn!("hook cover atau intro dilewati karena error: {e:#}");
            }
            if let Some(cover) = cover_path {
                let _ = fs::remove_file(cover);
            }
            check_cancel(cancel)?;
            if let Some(outro) = &outro {
                let _ = self.append_outro(&clip, outro, &clip, cancel).await;
                check_cancel(cancel)?;
            }
            if seed_previews && local_info.is_none() && dvr.is_none() {
                let seed_win = section.map_or((moment.start, moment.end), |_| windows[0]);
                let reached_eof = known_duration.or(live_vod_duration).is_some_and(|total| {
                    active_media
                        .timing
                        .verified()
                        .is_some_and(|cov| cov.covered_end_sec >= total - 0.5)
                        && seed_win.1 >= total - 0.5
                });
                let seed = PreviewSeed {
                    url: &job.url,
                    path: video,
                    input_origin: active_media.timing.playback_origin_sec().max(0.),
                    window: seed_win,
                    secondary_id: None,
                    workspace_scope: scope,
                    reached_eof,
                };
                self.try_seed_editor_preview(
                    &root,
                    seed,
                    &mut seed_budget,
                    render_deadline_ms,
                    cancel,
                )
                .await;
            }
            let result = ClipResult {
                title: moment.title.clone(),
                start: moment.start,
                end: if job.editor_timeline_version == Some(1)
                    || cuts.is_some_and(|cuts| cuts.len() >= 2)
                {
                    moment.start + effective_duration
                } else {
                    moment.end
                },
                file,
                transcript: (!transcript.is_empty()).then_some(transcript),
                viral_score: moment.viral_score,
                hook_text: window.hook_text.clone(),
                scores: moment.scores,
                primary_goal_fit: moment.primary_goal_fit,
                selection_reason: moment.selection_reason.clone(),
                hook_variants: moment.hook_variants.clone(),
                micro_prompt_badge: badge_override.cloned(),
                manual_range_index: manual.then(|| valid_ranges[i].0),
                editor_caption_source: resolved_caption_source,
                resolved_split_timeline: clip_resolved_split_timeline,
                ..Default::default()
            };
            clips.push(result.clone());
            on_progress(stage(
                "render",
                n as f64 * 100. / total as f64,
                format!("clip {n}/{total} selesai"),
                Some(result),
            ))
            .await;
        }
        check_cancel(cancel)?;
        on_progress(stage("save", 0., "membuat caption sosial".into(), None)).await;
        for c in &mut clips {
            c.hashtags = job.custom_hashtags.clone();
        }
        if let Some(llm) = &self.llm {
            let caps = tokio::select! {
                biased;
                _ = cancel.cancelled() => bail!("job cancelled"),
                result = llm.generate_captions(
                    &moments,
                    &cues,
                    &job.caption_language,
                    &job.custom_hashtags,
                    job.description.as_deref(),
                    &job.caption_options,
                ) => result,
            };
            for (clip, cap) in clips.iter_mut().zip(caps) {
                if let Some(cap) = cap {
                    clip.caption = Some(cap.caption);
                    if job.custom_hashtags.is_empty() {
                        clip.hashtags = cap.hashtags;
                    }
                    clip.platform_captions = cap.platform_captions;
                }
            }
        }
        check_cancel(cancel)?;
        clips.retain(|c| {
            fs::metadata(outdir.join(&c.file)).is_ok_and(|m| m.is_file() && m.len() > 0)
        });
        if clips.is_empty() {
            bail!("tidak ada file clip yang tersisa setelah render");
        }
        if seed_previews {
            if let Some(split) = opts.split_screen.as_deref() {
                for source in split
                    .config
                    .clips
                    .iter()
                    .filter(|source| source.kind == MediaSourceKind::Url)
                {
                    let (Some(url), Some(clip)) =
                        (source.url.as_deref(), split.clips.get(&source.id))
                    else {
                        continue;
                    };
                    if clip.is_image {
                        continue;
                    }
                    let start = clip.source_start_sec;
                    let seed = PreviewSeed {
                        url,
                        path: &clip.path,
                        input_origin: start,
                        window: (start, start + clip.duration_sec),
                        secondary_id: Some(&source.id),
                        workspace_scope: scope,
                        reached_eof: source
                            .end_sec
                            .is_none_or(|end| start + clip.duration_sec < end - 1.5),
                    };
                    self.try_seed_editor_preview(
                        &root,
                        seed,
                        &mut seed_budget,
                        render_deadline_ms,
                        cancel,
                    )
                    .await;
                }
            }
        }
        on_progress(stage("save", 100., "clip tersimpan".into(), None)).await;
        Ok(JobResult {
            clips,
            editor_caption_source: None,
            editor_composition: None,
        })
    }
}

fn job_caption_identity(job: &JobData) -> String {
    if let Some(path) = job
        .primary_source
        .as_ref()
        .filter(|s| s.kind != MediaSourceKind::Url)
        .and_then(|s| s.file_path.as_deref())
        .filter(|p| !p.trim().is_empty())
    {
        format!("local:{}", path.trim().replace('\\', "/"))
    } else {
        job.url.trim().to_owned()
    }
}

fn cues_from_editor_caption_source(src: Option<&EditorCaptionSource>) -> Vec<TranscriptCue> {
    let Some(src) = src else {
        return Vec::new();
    };
    src.cues
        .iter()
        .map(|c| TranscriptCue {
            start: c.start_sec,
            end: c.end_sec,
            text: c.text.clone(),
            words: c
                .words
                .as_ref()
                .map(|ws| {
                    ws.iter()
                        .map(|w| WordTiming {
                            start: w.start_sec,
                            end: w.end_sec,
                            text: w.text.clone(),
                        })
                        .collect()
                })
                .unwrap_or_default(),
        })
        .collect()
}
/// A hook the user already typed is final. Empty text still gets an LLM sentence,
/// except an explicit empty editor override, which suppresses the thumbnail.
fn should_write_hook(banner: bool, hook: Option<&str>, job_override: Option<&str>) -> bool {
    banner
        && hook.is_none_or(|text| text.trim().is_empty())
        && job_override.is_none_or(|text| !text.trim().is_empty())
}

fn hook_banner_text(moment: &Moment) -> Option<&str> {
    moment
        .hook_text
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .or_else(|| Some(moment.title.trim()).filter(|text| !text.is_empty()))
}

fn remove_hook_poster(sidecar: &Path) -> Result<()> {
    match fs::remove_file(sidecar) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}
fn relative_output(s: &str) -> Result<PathBuf> {
    if s.contains(':') {
        bail!("invalid_frame_path");
    }
    let mut out = PathBuf::new();
    for c in Path::new(s).components() {
        match c {
            Component::Normal(n) => out.push(n),
            Component::CurDir => {}
            Component::ParentDir if out.pop() => {}
            _ => bail!("invalid_frame_path"),
        }
    }
    if out.as_os_str().is_empty() {
        bail!("invalid_frame_path");
    }
    Ok(out)
}
fn destination_in(root: &Path, relative: &Path) -> Result<PathBuf> {
    // Walk existing parents before creating new directories, including symlinks.
    let file = relative
        .file_name()
        .ok_or_else(|| anyhow!("invalid_frame_path"))?;
    let mut dest = root.to_path_buf();
    for component in relative.parent().unwrap_or(Path::new("")).components() {
        let Component::Normal(name) = component else {
            bail!("invalid_frame_path");
        };
        dest.push(name);
        match dest.symlink_metadata() {
            Ok(_) => {
                dest = dest.canonicalize()?;
                if !dest.starts_with(root) || !dest.is_dir() {
                    bail!("invalid_frame_path");
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => fs::create_dir(&dest)?,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(dest.join(file))
}
fn clean_frames(dir: &Path) {
    if !dir
        .symlink_metadata()
        .is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink())
    {
        return;
    }
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        if let Ok(kind) = e.file_type() {
            if kind.is_dir() {
                clean_frames(&e.path());
            } else if kind.is_file()
                && e.metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|t| t > Duration::from_secs(3600))
            {
                let _ = fs::remove_file(e.path());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn micro_prompt_uses_the_end_window_and_clears_the_bottom_safe_zone() {
        let end = 12.;
        let start = BADGE_WINDOW.start(end).unwrap();
        let filters = micro_prompt_filter(3, "[base]", OverlayTiming { start, end });
        assert!(filters[0].contains("fade=t=in:st=8.800:d=0.200:alpha=1"));
        // One badge frame repeated only over the 3.2s window, starting at 8.8s.
        assert!(filters[0].starts_with(
            "[3:v]format=yuva420p,loop=loop=96:size=1:start=0,settb=AVTB,setpts=N/(30*TB)+8.800/TB,"
        ));
        assert!(filters[1].contains("eof_action=pass"));
        assert!(filters[1].contains("enable='between(t,8.800,12.000)'"));
        assert!(filters[1].contains("y=main_h*0.72-overlay_h"));
        assert_eq!(BADGE_WINDOW.start(1.5), Some(0.));
        let timed = OverlayWindow {
            start_offset_sec: Some(9.),
            ..BADGE_WINDOW
        };
        assert_eq!(timed.start(end), Some(9.));
    }

    #[test]
    fn filled_hook_is_kept_and_empty_hook_is_written_unless_suppressed() {
        assert!(!should_write_hook(true, Some("Keep this hook"), None));
        assert!(!should_write_hook(true, Some("  "), Some("")));
        assert!(!should_write_hook(false, None, None));
        assert!(should_write_hook(true, None, None));
        assert!(should_write_hook(true, Some("   "), None));
    }

    #[test]
    fn escape_filter_option_strips_windows_extended_length_prefix() {
        assert_eq!(
            escape_filter_option(Path::new(r"\\?\C:\Users\me\fonts")),
            r"C\\:/Users/me/fonts"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn hook_poster_survives_intro_failure_without_replacing_clip() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let clip = dir.path().join("clip-01.mp4");
        let sidecar = dir.path().join("clip-01.mp4.hook.png");
        let cover = dir.path().join("cover.png");
        let ffprobe = dir.path().join("ffprobe");
        fs::write(&clip, b"original clip").unwrap();
        fs::write(&sidecar, b"stale poster").unwrap();
        image::RgbImage::from_pixel(480, 270, image::Rgb([12, 90, 180]))
            .save(&cover)
            .unwrap();
        fs::write(
            &ffprobe,
            r#"#!/bin/sh
printf '%s\n' '{"streams":[{"codec_type":"video","width":480,"height":270,"duration":"2.0"}]}'
"#,
        )
        .unwrap();
        fs::set_permissions(&ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
        let pipeline = Pipeline::new(PipelineConfig::new(
            ToolPaths {
                ffmpeg: "/usr/bin/false".into(),
                ffprobe,
                ytdlp: PathBuf::new(),
            },
            dir.path(),
        ));
        let moment = Moment {
            title: "Fallback title".into(),
            hook_text: Some("  ".into()),
            end: 2.,
            ..Default::default()
        };
        let cancel = CancellationToken::new();
        assert!(pipeline
            .add_hook(
                &clip,
                &moment,
                &clip,
                Some(&cover),
                HookTemplate::PaperCut,
                HookMotion::default(),
                &cancel
            )
            .await
            .is_err());
        assert_eq!(fs::read(&clip).unwrap(), b"original clip");
        assert_eq!(
            (480, 270),
            image::open(&sidecar).unwrap().to_rgb8().dimensions()
        );

        // A retry whose reframed and source cover extraction both fail must not retain it.
        fs::remove_file(&cover).unwrap();
        assert!(pipeline
            .add_hook(
                &clip,
                &moment,
                &clip,
                Some(&cover),
                HookTemplate::PaperCut,
                HookMotion::default(),
                &cancel
            )
            .await
            .is_err());
        assert!(!sidecar.exists());
    }

    #[tokio::test]
    async fn hook_poster_is_removed_when_disabled_or_missing_text() {
        let dir = tempfile::tempdir().unwrap();
        let clip = dir.path().join("clip-01.mp4");
        let sidecar = dir.path().join("clip-01.mp4.hook.png");
        let cover = dir.path().join("cover.png");
        let pipeline = Pipeline::new(PipelineConfig::new(
            ToolPaths {
                ffmpeg: PathBuf::new(),
                ffprobe: PathBuf::new(),
                ytdlp: PathBuf::new(),
            },
            dir.path(),
        ));
        let title_only = Moment {
            title: "Disabled hook".into(),
            ..Default::default()
        };
        for (moment, cover_path) in [
            (&title_only, None),
            (&Moment::default(), Some(cover.as_path())),
        ] {
            fs::write(&sidecar, b"stale poster").unwrap();
            pipeline
                .add_hook(
                    &clip,
                    moment,
                    &clip,
                    cover_path,
                    HookTemplate::PaperCut,
                    HookMotion::default(),
                    &CancellationToken::new(),
                )
                .await
                .unwrap();
            assert!(!sidecar.exists());
        }
    }

    #[test]
    fn js_runtime_flags_are_opt_in() {
        let mut config = PipelineConfig::new(
            ToolPaths {
                ffmpeg: PathBuf::from("ffmpeg"),
                ffprobe: PathBuf::new(),
                ytdlp: PathBuf::from("yt-dlp"),
            },
            ".",
        );
        let args = |config: &PipelineConfig| {
            Pipeline::new(config.clone())
                .ytdlp_with_cookies(None)
                .as_std()
                .get_args()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(args(&config), ["--ffmpeg-location", "ffmpeg"]);
        config.ytdlp_js_runtimes = true;
        assert_eq!(
            args(&config),
            [
                "--ffmpeg-location",
                "ffmpeg",
                "--js-runtimes",
                "deno",
                "--js-runtimes",
                "node",
                "--js-runtimes",
                "bun",
            ]
        );
    }

    #[test]
    fn split_subtitles_default_to_the_seam_without_overriding_position() {
        let cues = [TranscriptCue {
            start: 0.,
            end: 2.,
            text: "example".into(),
            words: vec![],
        }];
        let style = subtitles::with_split_seam(None, Some(0.4));
        assert!(
            subtitles::ass_text(&cues, 1080, 1920, false, style.as_ref())
                .contains(r"\an5\pos(540,768)")
        );
        let explicit = CaptionStyle {
            position_y: Some(0.7),
            ..Default::default()
        };
        let style = subtitles::with_split_seam(Some(&explicit), Some(0.4));
        assert!(
            subtitles::ass_text(&cues, 1080, 1920, false, style.as_ref())
                .contains(r"\an5\pos(540,1344)")
        );
    }

    #[test]
    fn split_watermarks_start_after_both_video_inputs() {
        let (chain, output) = with_watermarks(
            vec![],
            "[stacked]",
            1080,
            &[Watermark::default(), Watermark::default()],
            2,
        );
        assert!(chain[0].starts_with("[2:v]"));
        assert!(chain[2].starts_with("[3:v]"));
        assert_eq!(output, "[wmout]");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn preview_routes_sources_and_rejects_missing_stt_config() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let ytdlp = dir.path().join("yt-dlp");
        fs::write(
            &ytdlp,
            r#"#!/bin/sh
case "$1" in --ffmpeg-location) shift 2;; esac
output=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then output="$2"; shift; fi
  url="$1"
  shift
done
case "$url" in
  */vtt) printf 'WEBVTT\n\n00:05.000 --> 00:07.000\nSpeech\n' > "${output%.*}.en.vtt";;
  */empty) printf 'WEBVTT\n' > "${output%.*}.en.vtt";;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&ytdlp, fs::Permissions::from_mode(0o755)).unwrap();
        let tool_paths = ToolPaths {
            ytdlp,
            ffmpeg: "unused".into(),
            ffprobe: "unused".into(),
        };
        let pipeline = Pipeline::new(PipelineConfig::new(tool_paths, dir.path()));
        let cancel = CancellationToken::new();
        for (source, url, expected) in [
            ("youtube", "vtt", "LLM tidak dikonfigurasi"),
            ("youtube", "empty", NO_SUBTITLE_ERROR),
            ("auto", "vtt", "LLM tidak dikonfigurasi"),
            ("auto", "empty", "STT_BASE_URL"),
            ("auto", "missing", "STT_BASE_URL"),
            ("live_chat_stt", "vtt", "STT_BASE_URL"),
        ] {
            let req = serde_json::from_value(serde_json::json!({"url":format!("https://example.test/{url}"), "transcriptSource":source})).unwrap();
            let error = pipeline
                .run_preview(&req, &cancel)
                .await
                .unwrap_err()
                .to_string();
            assert!(error.contains(expected), "{source} {url}: {error}");
        }
    }

    #[test]
    fn caption_filters_reset_pts_before_burning_subtitles() {
        let sf = Some("subtitles=caption.ass");
        for base in [
            black_bars(1080, 1920),
            blurred_fill(1920, 1080),
            cut_crop_filter(&[(0., 5., 0.5)], 1080, 1920),
        ] {
            let filter = standard_video_filter(&base, sf);
            assert!(filter.starts_with("setpts=PTS-STARTPTS,"));
            assert!(filter.ends_with(",subtitles=caption.ass"));
        }
        for (graph, output) in [
            two_speaker_graph(0.25, 0.75, sf),
            facecam_graph((10, 10, 200, 200), sf),
        ] {
            assert!(graph[0].starts_with("[0:v]setpts=PTS-STARTPTS,split"));
            assert!(graph.last().unwrap().contains("subtitles=caption.ass"));
            assert_eq!(output, "[vout]");
        }
        // Preview frames use render_one -> render_window, the same filter path.
    }

    #[test]
    fn center_crop_is_default_and_crops_before_scaling() {
        assert_eq!(RenderOptions::default().reframe, ReframeMode::CenterCrop);
        assert_eq!(
            center_crop(1080, 1920),
            "crop=w='min(in_w,ih*0.56250)':h='min(in_h,iw/0.56250)':x='(in_w-out_w)/2':y='(in_h-out_h)/2',scale=1080:1920,setsar=1"
        );
        assert_eq!(
            center_crop(1080, 1080),
            "crop=w='min(in_w,ih*1.00000)':h='min(in_h,iw/1.00000)':x='(in_w-out_w)/2':y='(in_h-out_h)/2',scale=1080:1080,setsar=1"
        );
    }

    #[test]
    fn reframe_graphs_match_worker_dimensions() {
        assert_eq!(black_bars(1080,1920),"scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black,setsar=1");
        assert!(blurred_fill(1920, 1080).contains(r"[bg]scale=480:270:force_original_aspect_ratio=increase,crop=480:270,boxblur=luma_radius=min(h\,w)/10:luma_power=2,scale=1920:1080:flags=bilinear[blurred]"));
        assert_eq!(
            (
                quarter_even(1080),
                quarter_even(1920),
                quarter_even(960),
                quarter_even(3)
            ),
            (270, 480, 240, 2)
        );
        let filter = free_crop_filter(
            LegacyFreeCrop {
                center_x: 1.,
                center_y: 0.,
                scale: 2.,
            },
            1920,
            1080,
        );
        assert!(filter.contains("x='clip(1*iw-ow/2,0,iw-ow)':y='clip(0*ih-oh/2,0,ih-oh)'"));
        assert!(filter.ends_with("scale=1920:1080,setsar=1"));
        assert_eq!(
            portrait_crop_filter(0.5, 1080, 1920),
            "crop=ih*0.56250:ih:0.50000*in_w-ih*0.28125:0,scale=1080:1920"
        );
        assert!(
            cut_crop_filter(&[(0., 1.5, 0.25), (1.5, 3., 0.75)], 1080, 1920)
                .contains("0.2500*gte(t,0.000)*lt(t,1.500)+0.7500*gte(t,1.500)")
        );
        assert!(panel_crop_filter(0.25).ends_with("scale=1080:960,setsar=1"));
        let (g, l) = facecam_graph((1, 2, 300, 200), Some("subtitles=clip.ass"));
        assert_eq!(l, "[vout]");
        assert!(g[1].contains("crop=300:200:1:2,scale=1080:840"));
        assert!(g[2].contains("scale=1080:1080"));
    }
    #[test]
    fn watermark_layers_are_clamped_to_five_and_chroma_is_selected_by_color() {
        let key = |color: &str| WatermarkChromaKey {
            enabled: true,
            color: color.into(),
            ..Default::default()
        };
        assert!(chroma_key_filters(&key("#333333"))[0].starts_with("colorkey="));
        assert_eq!(chroma_key_filters(&key("#0000FF"))[1], "despill=type=blue");
        let wm = Watermark {
            file_path: "video.webm".into(),
            chroma_key: Some(key("#00ff00")),
            scale: 0.251,
            y: 0.8,
            ..Default::default()
        };
        let (graph, label) = with_watermarks(
            vec!["[0:v]null[base]".into()],
            "[base]",
            1080,
            &vec![wm; 6],
            1,
        );
        assert_eq!(label, "[wmout]");
        assert_eq!(graph.len(), 11);
        assert!(
            graph[1].contains("[1:v]setpts=PTS-STARTPTS,scale=w=272:h=-2,chromakey=color=0x00FF00")
        );
        assert!(graph[1]
            .contains("despill=type=green,format=rgba,colorchannelmixer=aa=1.000,format=yuva420p"));
        assert!(graph[10].starts_with("[wmout3][wm4]overlay"));
        assert!(graph[10].contains("main_h*0.8000-overlay_h/2"));

        let sw = SourceWatermark {
            x: 0.5,
            y: 0.16,
            ..Default::default()
        };
        let (graph_with_src, src_label) = with_source_watermark(graph, &label, &sw, 1 + 5);
        assert_eq!(src_label, "[srcwmout]");
        assert!(graph_with_src
            .last()
            .unwrap()
            .starts_with("[wmout][6:v]overlay="));
        assert!(graph_with_src
            .last()
            .unwrap()
            .contains("main_h*0.1600-overlay_h/2"));
    }
    #[test]
    fn paths_cannot_traverse_clips_root() {
        assert_eq!(
            relative_output(".frames/../still.jpg").unwrap(),
            Path::new("still.jpg")
        );
        assert!(relative_output("../still.jpg").is_err());
        assert!(relative_output("C:/still.jpg").is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sections_stream_copy_first_except_for_split_broll() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("ytdlp.log");
        let ytdlp = dir.path().join("yt-dlp");
        let ffprobe = dir.path().join("ffprobe");
        fs::write(
            &ytdlp,
            format!(
                r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "-j" ] || [ "$arg" = "--skip-download" ]; then
    printf '%s\n' '{{"protocol":"https"}}'
    exit 0
  fi
done
printf '%s\n' "$*" >> "{}"
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then out="$2"; shift; fi
  shift
done
printf 'mp4' > "${{out%.*}}.mp4"
"#,
                log.display()
            ),
        )
        .unwrap();
        fs::write(
            &ffprobe,
            format!(
                r#"#!/bin/sh
case "$*" in
  *v:0*stream=start_time*)
    if grep -q -- '--force-keyframes-at-cuts' "{}"; then echo '0.000'; else echo '0.450'; fi
    ;;
  *a:0*stream=start_time*) echo '0.000';;
  *) printf '%s\n' '{{"streams":[{{"codec_type":"video","width":1920,"height":1080,"r_frame_rate":"60/1","duration":"10.0"}},{{"codec_type":"audio","duration":"10.0"}}]}}';;
esac
"#,
                log.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&ytdlp, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
        let pipeline = Pipeline::new(PipelineConfig::new(
            ToolPaths {
                ytdlp,
                ffprobe,
                ffmpeg: "unused".into(),
            },
            dir.path(),
        ));
        let path = pipeline
            .section(
                "https://example.test/vod",
                dir.path(),
                "section-01",
                (100., 110.),
                false,
                Duration::from_secs(30),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(path.is_file());
        let calls: Vec<String> = fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();
        assert_eq!(calls.len(), 2);
        assert!(calls[0].contains("height<=1080"));
        assert!(calls[0].contains("vcodec^=avc1"));
        assert!(calls[0].contains("--downloader ffmpeg"));
        assert!(calls[0].contains("ffmpeg_i:-rw_timeout 30000000"));
        assert!(!calls[0].contains("--force-keyframes-at-cuts"));
        assert!(calls[1].contains("--force-keyframes-at-cuts"));
        assert!(calls[1].contains("ffmpeg_o:-preset veryfast"));
        assert!(calls[1].contains("--downloader ffmpeg"));
        for call in &calls {
            assert!(call.contains("-N 8"), "{call}");
            assert!(call.contains("--http-chunk-size 10M"), "{call}");
        }

        fs::write(&log, "").unwrap();
        let downloaded_section = pipeline
            .download_broll(
                "https://example.test/vod",
                dir.path(),
                "broll",
                Some(100.),
                Some(110.),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap()
            .is_exact_section();
        assert!(downloaded_section);
        let calls = fs::read_to_string(&log).unwrap();
        assert_eq!(calls.lines().count(), 1);
        assert!(calls.contains("--force-keyframes-at-cuts"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn editor_preview_prefers_480p_reconnects_and_encodes_ultrafast() {
        use std::os::unix::fs::PermissionsExt;

        assert!(EDITOR_SECTION_FORMAT.starts_with("bv*[height<=480][vcodec^=avc1]"));
        assert!(
            EDITOR_SECTION_FORMAT.find("height<=480").unwrap()
                < EDITOR_SECTION_FORMAT.find("height<=720").unwrap()
        );
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("ffmpeg.log");
        let ytdlp = dir.path().join("yt-dlp");
        let ffmpeg = dir.path().join("ffmpeg");
        fs::write(
            &ytdlp,
            r#"#!/bin/sh
printf '%s\n' '{"requested_formats":[{"url":"https://cdn.test/v","protocol":"https"},{"url":"https://cdn.test/a","protocol":"https"}]}'
"#,
        )
        .unwrap();
        fs::write(
            &ffmpeg,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{}\"\nexit 1\n",
                log.display()
            ),
        )
        .unwrap();
        for tool in [&ytdlp, &ffmpeg] {
            fs::set_permissions(tool, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let pipeline = Pipeline::new(PipelineConfig::new(
            ToolPaths {
                ytdlp,
                ffprobe: "unused".into(),
                ffmpeg,
            },
            dir.path(),
        ));
        assert!(pipeline
            .direct_editor_preview(
                "https://example.test/vod",
                (7315., 7405.),
                &dir.path().join("out.mp4"),
                &CancellationToken::new(),
            )
            .await
            .is_err());
        let call = fs::read_to_string(&log).unwrap();
        let input = "-reconnect 1 -reconnect_streamed 1 -reconnect_on_network_error 1 -reconnect_delay_max 5 -rw_timeout 30000000 -ss 7315.000000 -t 92.000000 -i https://cdn.test/";
        assert_eq!(call.matches(input).count(), 2, "{call}");
        assert!(call.contains("-preset ultrafast -crf 28"), "{call}");
        assert!(call.contains("-t 90.000000"), "{call}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn section_retries_once_after_timeout_instead_of_hanging() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("ytdlp.log");
        let attempts = dir.path().join("attempts.txt");
        let ytdlp = dir.path().join("yt-dlp");
        let ffprobe = dir.path().join("ffprobe");
        fs::write(
            &ytdlp,
            format!(
                r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "-j" ] || [ "$arg" = "--skip-download" ]; then
    printf '%s\n' '{{"protocol":"https"}}'
    exit 0
  fi
done
count=0
if [ -f "{}" ]; then count=$(cat "{}"); fi
count=$((count + 1))
echo "$count" > "{}"
printf '%s\n' "$*" >> "{}"
if [ "$count" -eq 1 ]; then sleep 2; fi
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then out="$2"; shift; fi
  shift
done
printf 'mp4' > "${{out%.*}}.mp4"
"#,
                attempts.display(),
                attempts.display(),
                attempts.display(),
                log.display()
            ),
        )
        .unwrap();
        fs::write(
            &ffprobe,
            r#"#!/bin/sh
case "$*" in
  *v:0*stream=start_time*) echo '0.000';;
  *a:0*stream=start_time*) echo '0.000';;
  *) printf '%s\n' '{"streams":[{"codec_type":"video","width":1920,"height":1080,"r_frame_rate":"60/1","duration":"10.0"},{"codec_type":"audio","duration":"10.0"}]}';;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&ytdlp, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
        let pipeline = Pipeline::new(PipelineConfig::new(
            ToolPaths {
                ytdlp,
                ffprobe,
                ffmpeg: "unused".into(),
            },
            dir.path(),
        ));
        let path = pipeline
            .section(
                "https://example.test/vod",
                dir.path(),
                "section-01",
                (10., 20.),
                false,
                Duration::from_secs(1),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(path.is_file());
        let calls: Vec<String> = fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();
        assert_eq!(calls.len(), 2);
        for call in &calls {
            assert!(call.contains("-N 8"), "{call}");
            assert!(call.contains("--http-chunk-size 10M"), "{call}");
            assert!(call.contains("--downloader ffmpeg"), "{call}");
        }
    }

    #[test]
    fn full_video_fallback_only_for_a_known_short_source() {
        assert!(full_video_fallback_allowed(Some(1.)));
        assert!(full_video_fallback_allowed(Some(1200.)));
        assert!(!full_video_fallback_allowed(Some(1200.1)));
        assert!(!full_video_fallback_allowed(Some(10_620.)));
        assert!(!full_video_fallback_allowed(None));
        assert!(!full_video_fallback_allowed(Some(0.)));
        assert!(!full_video_fallback_allowed(Some(f64::NAN)));
        assert!(!full_video_fallback_allowed(Some(f64::INFINITY)));
        assert_eq!(parse_duration_print(b"1200\n"), Some(1200.));
        assert_eq!(parse_duration_print(b"NA\n"), None);
        assert_eq!(parse_duration_print(b"\n"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dash_section_keeps_parallel_connections_without_http_chunk_size() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("ytdlp.log");
        let ytdlp = dir.path().join("yt-dlp");
        let ffprobe = dir.path().join("ffprobe");
        fs::write(
            &ytdlp,
            format!(
                r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "-j" ] || [ "$arg" = "--skip-download" ]; then
    printf '%s\n' '{{"requested_formats":[{{"protocol":"http_dash_segments"}},{{"protocol":"m3u8_native"}}]}}'
    exit 0
  fi
done
printf '%s\n' "$*" >> "{}"
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then out="$2"; shift; fi
  shift
done
printf 'mp4' > "${{out%.*}}.mp4"
"#,
                log.display()
            ),
        )
        .unwrap();
        fs::write(
            &ffprobe,
            r#"#!/bin/sh
case "$*" in
  *v:0*stream=start_time*) echo '0.000';;
  *a:0*stream=start_time*) echo '0.000';;
  *) printf '%s\n' '{"streams":[{"codec_type":"video","width":1920,"height":1080,"r_frame_rate":"60/1","duration":"10.0"},{"codec_type":"audio","duration":"10.0"}]}';;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&ytdlp, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
        let pipeline = Pipeline::new(PipelineConfig::new(
            ToolPaths {
                ytdlp,
                ffprobe,
                ffmpeg: "unused".into(),
            },
            dir.path(),
        ));
        let path = pipeline
            .section(
                "https://example.test/vod",
                dir.path(),
                "section-01",
                (840., 960.),
                false,
                Duration::from_secs(30),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(path.is_file());
        let calls: Vec<String> = fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].contains("-N 8"), "{}", calls[0]);
        assert!(!calls[0].contains("--http-chunk-size"), "{}", calls[0]);
        assert!(calls[0].contains("--downloader ffmpeg"), "{}", calls[0]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn native_section_runs_once_after_ffmpeg_and_retries_desync_once() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("ytdlp.log");
        let ytdlp = dir.path().join("yt-dlp");
        let ffprobe = dir.path().join("ffprobe");
        fs::write(
            &ytdlp,
            format!(
                r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "-j" ] || [ "$arg" = "--skip-download" ]; then
    printf '%s\n' '{{"protocol":"https"}}'
    exit 0
  fi
done
printf '%s\n' "$*" >> "{}"
case " $* " in
  *" --downloader "*) exit 1;;
esac
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then out="$2"; shift; fi
  shift
done
printf 'mp4' > "${{out%.*}}.mp4"
"#,
                log.display()
            ),
        )
        .unwrap();
        fs::write(
            &ffprobe,
            format!(
                r#"#!/bin/sh
case "$*" in
  *v:0*stream=start_time*)
    if grep -q -- '--force-keyframes-at-cuts' "{}"; then echo '0.000'; else echo '0.450'; fi
    ;;
  *a:0*stream=start_time*) echo '0.000';;
  *) printf '%s\n' '{{"streams":[{{"codec_type":"video","width":1920,"height":1080,"r_frame_rate":"60/1","duration":"10.0"}},{{"codec_type":"audio","duration":"10.0"}}]}}';;
esac
"#,
                log.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&ytdlp, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
        let pipeline = Pipeline::new(PipelineConfig::new(
            ToolPaths {
                ytdlp,
                ffprobe,
                ffmpeg: "unused".into(),
            },
            dir.path(),
        ));
        let path = pipeline
            .section(
                "https://example.test/vod",
                dir.path(),
                "section-01",
                (840., 960.),
                false,
                Duration::from_secs(30),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(path.is_file());
        let calls: Vec<String> = fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();
        assert_eq!(calls.len(), 3, "{calls:?}");
        assert!(calls[0].contains("--downloader ffmpeg"), "{}", calls[0]);
        assert!(
            !calls[0].contains("--force-keyframes-at-cuts"),
            "{}",
            calls[0]
        );
        assert!(calls[1].contains("--download-sections"), "{}", calls[1]);
        assert!(!calls[1].contains("--downloader"), "{}", calls[1]);
        assert!(
            !calls[1].contains("--force-keyframes-at-cuts"),
            "{}",
            calls[1]
        );
        assert!(
            calls[2].contains("--force-keyframes-at-cuts"),
            "{}",
            calls[2]
        );
        assert!(!calls[2].contains("--downloader "), "{}", calls[2]);
        assert!(
            calls[2].contains("ffmpeg_o:-preset veryfast"),
            "{}",
            calls[2]
        );
        for call in &calls {
            assert!(call.contains("-N 8"), "{call}");
            assert!(call.contains("--http-chunk-size 10M"), "{call}");
        }
    }

    #[cfg(unix)]
    fn install_fake_render_tools(
        bin_dir: &Path,
        video_log: &Path,
        probe_log: &Path,
        ffmpeg_log: &Path,
    ) -> ToolPaths {
        use std::os::unix::fs::PermissionsExt;

        let ytdlp = bin_dir.join("yt-dlp");
        let ffmpeg = bin_dir.join("ffmpeg");
        let ffprobe = bin_dir.join("ffprobe");

        fs::write(
            &ytdlp,
            format!(
                r#"#!/bin/sh
all_args="$*"
skip=0
is_json=0
is_print=0
out=''
for arg in "$@"; do
  case "$arg" in
    --skip-download) skip=1 ;;
    -j|--dump-single-json) is_json=1 ;;
    --print) is_print=1 ;;
  esac
done
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
if [ "$skip" -eq 1 ]; then
  printf '%s\n' "$all_args" >> "{probe_log}"
  if [ "$is_print" -eq 1 ]; then
    printf '300\n'
    exit 0
  fi
  if [ "$is_json" -eq 1 ]; then
    printf '%s\n' '{{"protocol":"https","live_status":"not_live","duration":300}}'
    exit 0
  fi
  if [ -n "$out" ]; then
    base="${{out%.*}}"
    printf 'WEBVTT\n\n00:00:01.000 --> 00:02:30.000\nhello world sample transcript line\n' > "${{base}}.en.vtt"
  fi
  exit 0
fi
printf '%s\n' "$all_args" >> "{video_log}"
printf 'fake-mp4-video-bytes' > "${{out%.*}}.mp4"
"#,
                probe_log = probe_log.display(),
                video_log = video_log.display(),
            ),
        )
        .unwrap();

        fs::write(
            &ffmpeg,
            format!(
                r#"#!/bin/sh
printf '%s\n' "$*" >> "{ffmpeg_log}"
if [ -f "{bin_dir}/fail_ffmpeg" ]; then
  exit 1
fi
for arg in "$@"; do
  case "$arg" in
    *source_watermark.png) [ -f "$arg" ] || exit 9 ;;
  esac
done
last=''
for arg in "$@"; do last="$arg"; done
case "$last" in
  pipe:1) exit 0 ;;
  *)
    mkdir -p "$(dirname "$last")"
    printf 'rendered-media-bytes' > "$last"
    ;;
esac
"#,
                ffmpeg_log = ffmpeg_log.display(),
                bin_dir = bin_dir.display(),
            ),
        )
        .unwrap();

        fs::write(
            &ffprobe,
            r#"#!/bin/sh
case "$*" in
  *stream=start_time*|*format=start_time*) echo '0.000' ;;
  *extradata_hash*) printf '%s\n' '{"streams":[]}' ;;
  *) printf '%s\n' '{"streams":[{"codec_type":"video","width":1080,"height":1920,"r_frame_rate":"30/1","avg_frame_rate":"30/1","duration":"120.0"},{"codec_type":"audio","duration":"120.0"}],"format":{"duration":"120.0"}}' ;;
esac
"#,
        )
        .unwrap();

        for tool in [&ytdlp, &ffmpeg, &ffprobe] {
            fs::set_permissions(tool, fs::Permissions::from_mode(0o755)).unwrap();
        }
        ToolPaths {
            ffmpeg,
            ffprobe,
            ytdlp,
        }
    }

    fn count_lines(path: &Path) -> usize {
        fs::read_to_string(path)
            .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
            .unwrap_or(0)
    }

    fn hermetic_cache_config(tools: ToolPaths, clips_dir: &Path) -> PipelineConfig {
        let mut cfg = PipelineConfig::new(tools, clips_dir);
        cfg.render_source_cache.min_free_bytes_override = Some(0);
        cfg.render_source_cache.cookie_source =
            crate::render_source_cache::CookieSource::Fixed(None);
        cfg.render_source_cache.ytdlp_config_paths_override = Some(vec![]);
        cfg.render_source_cache.external_auth_env_override = Some(false);
        cfg
    }

    #[cfg(unix)]
    fn install_pts_aware_fake_render_tools(
        bin_dir: &Path,
        state_dir: &Path,
        video_log: &Path,
        probe_log: &Path,
        ffmpeg_log: &Path,
    ) -> ToolPaths {
        use std::os::unix::fs::PermissionsExt;

        let ytdlp = bin_dir.join("yt-dlp-pts");
        let ffmpeg = bin_dir.join("ffmpeg-pts");
        let ffprobe = bin_dir.join("ffprobe-pts");

        fs::write(
            &ytdlp,
            format!(
                r#"#!/bin/sh
all_args="$*"
skip=0
is_json=0
is_print=0
print_fmt=''
section=''
copyts=0
out=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --skip-download) skip=1; shift ;;
    -j|--dump-single-json) is_json=1; shift ;;
    --print) is_print=1; print_fmt="$2"; shift 2 ;;
    --download-sections) section="$2"; shift 2 ;;
    --downloader-args)
      case "$2" in *-copyts*) copyts=1 ;; esac
      shift 2 ;;
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
dur=$(cat "{state_dir}/vod_duration" 2>/dev/null || echo "120")
if [ "$skip" -eq 1 ]; then
  printf '%s\n' "$all_args" >> "{probe_log}"
  if [ "$is_print" -eq 1 ]; then
    case "$print_fmt" in
      *live_status*)
        if [ "$dur" = "NA" ]; then
          printf '%s\n' '{{"id":"yt123456789","live_status":"not_live","is_live":false,"duration":null}}'
        else
          printf '{{"id":"yt123456789","live_status":"not_live","is_live":false,"duration":%s}}\n' "$dur"
        fi
        ;;
      *)
        printf '%s\n' "$dur"
        ;;
    esac
    exit 0
  fi
  if [ "$is_json" -eq 1 ]; then
    printf '%s\n' '{{"protocol":"https","live_status":"not_live"}}'
    exit 0
  fi
  if [ -n "$out" ]; then
    base="${{out%.*}}"
    printf 'WEBVTT\n\n00:00:01.000 --> 00:25:00.000\nhello world sample transcript line\n' > "${{base}}.en.vtt"
  fi
  exit 0
fi
printf '%s\n' "$all_args" >> "{video_log}"
if [ -f "{state_dir}/fail_padded" ]; then
  case "$section" in
    "$(cat "{state_dir}/fail_padded")") exit 1 ;;
  esac
fi
actual_dur="$dur"
if [ "$actual_dur" = "NA" ]; then actual_dur="120"; fi
dest="${{out%.*}}.mp4"
if [ -n "$section" ] && [ "$copyts" -eq 1 ]; then
  s=$(printf '%s' "$section" | sed -E 's/^\*([0-9.]+)-.*/\1/')
  e=$(printf '%s' "$section" | sed -E 's/^\*[0-9.]+-([0-9.]+).*/\1/')
  awk -v s="$s" -v e="$e" -v mx="$actual_dur" 'BEGIN {{
    if (e > mx) e = mx;
    fp = int(s * 15360 + 0.5);
    ep = int(e * 15360 + 0.5);
    fu = int(s * 1000000 + 0.5);
    printf "PTSPEC:%d:%d:%d\n", fp, ep, fu;
  }}' > "$dest"
else
  awk -v mx="$actual_dur" 'BEGIN {{
    printf "PTSPEC:0:%d:0\n", int(mx * 15360 + 0.5);
  }}' > "$dest"
fi
"#,
                state_dir = state_dir.display(),
                probe_log = probe_log.display(),
                video_log = video_log.display(),
            ),
        )
        .unwrap();

        fs::write(
            &ffmpeg,
            format!(
                r#"#!/bin/sh
printf '%s\n' "$*" >> "{ffmpeg_log}"
last=''
for arg in "$@"; do last="$arg"; done
case "$last" in
  pipe:1|-) exit 0 ;;
  *)
    mkdir -p "$(dirname "$last")"
    printf 'PTSPEC:0:153600:0\nrendered\n' > "$last"
    ;;
esac
"#,
                ffmpeg_log = ffmpeg_log.display(),
            ),
        )
        .unwrap();

        fs::write(
            &ffprobe,
            r#"#!/bin/sh
last=''
for arg in "$@"; do last="$arg"; done
header=$(head -n 1 "$last" 2>/dev/null || true)
case "$*" in
  *stream=start_time*|*format=start_time*)
    case "$header" in
      PTSPEC:*)
        fu=$(printf '%s' "$header" | cut -d: -f4)
        awk -v fu="$fu" 'BEGIN { printf "%.6f\n", fu / 1000000.0 }'
        ;;
      *) echo '0.000' ;;
    esac
    exit 0
    ;;
  *a:0*stream=index*)
    echo '1'
    exit 0
    ;;
  *extradata_hash*)
    printf '%s\n' '{"streams":[]}'
    exit 0
    ;;
esac
case "$header" in
  PTSPEC:*)
    fp=$(printf '%s' "$header" | cut -d: -f2)
    ep=$(printf '%s' "$header" | cut -d: -f3)
    fu=$(printf '%s' "$header" | cut -d: -f4)
    case " $* " in
      *"-of csv=p=0"*)
        awk -v fp="$fp" -v ep="$ep" 'BEGIN {
          step = 7680;
          for (p = fp; p < ep; p += step) {
            d = (p + step <= ep) ? step : (ep - p);
            printf "video,0,%d,%d,K_\n", p, d;
          }
          af = int((fp / 15360.0) * 44100 + 0.5);
          ae = int((ep / 15360.0) * 44100 + 0.5);
          if (ae > af) {
            printf "audio,1,%d,1024,K_\n", af;
            if (ae - 1024 > af) printf "audio,1,%d,1024,K_\n", ae - 1024;
          }
        }'
        ;;
      *)
        awk -v fp="$fp" -v ep="$ep" -v fu="$fu" 'BEGIN {
          dur = (ep - fp) / 15360.0;
          fs_sec = fu / 1000000.0;
          printf "{\"format\":{\"format_name\":\"mov,mp4,m4a\",\"start_time\":\"%.6f\",\"duration\":\"%.6f\"},\"streams\":[{\"index\":0,\"codec_type\":\"video\",\"width\":1920,\"height\":1080,\"r_frame_rate\":\"2/1\",\"avg_frame_rate\":\"2/1\",\"time_base\":\"1/15360\",\"duration\":\"%.6f\"},{\"index\":1,\"codec_type\":\"audio\",\"time_base\":\"1/44100\",\"duration\":\"%.6f\"}]}\n", fs_sec, dur, dur, dur;
        }'
        ;;
    esac
    ;;
  *)
    printf '%s\n' '{"streams":[{"codec_type":"video","width":1080,"height":1920,"r_frame_rate":"30/1","avg_frame_rate":"30/1","duration":"120.0"},{"codec_type":"audio","duration":"120.0"}],"format":{"duration":"120.0"}}'
    ;;
esac
"#,
        )
        .unwrap();

        for tool in [&ytdlp, &ffmpeg, &ffprobe] {
            fs::set_permissions(tool, fs::Permissions::from_mode(0o755)).unwrap();
        }
        ToolPaths {
            ffmpeg,
            ffprobe,
            ytdlp,
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn render_cache_reuses_downloads_across_watermark_retry_editor_auto_broll_and_multicut() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        let clips_dir = dir.path().join("clips");
        let work_dir = dir.path().join("work");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&clips_dir).unwrap();
        fs::create_dir_all(&work_dir).unwrap();

        // Create a real PNG watermark inside clips_dir/watermarks so resolve_asset includes it.
        let wm_dir = clips_dir.join("watermarks");
        fs::create_dir_all(&wm_dir).unwrap();
        let mut wm_img = image::RgbaImage::new(16, 16);
        for px in wm_img.pixels_mut() {
            *px = image::Rgba([0, 255, 0, 255]);
        }
        wm_img.save(wm_dir.join("brand.png")).unwrap();

        let video_log = dir.path().join("video.log");
        let probe_log = dir.path().join("probe.log");
        let ffmpeg_log = dir.path().join("ffmpeg.log");
        let tools = install_fake_render_tools(&bin_dir, &video_log, &probe_log, &ffmpeg_log);

        let make_pipeline = || {
            let mut cfg = hermetic_cache_config(tools.clone(), &clips_dir);
            cfg.temp_root = Some(work_dir.clone());
            Pipeline::new(cfg)
        };

        let job1 = JobData::from_json(serde_json::json!({
            "jobId": "wm-run-1",
            "url": "https://example.test/watch?v=vid1",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{"start": 10.04, "end": 20.04, "title": "Clip One"}],
            "watermark": {"filePath": "watermarks/brand.png", "x": 0.10, "y": 0.12, "scale": 0.15, "opacity": 0.9}
        }))
        .unwrap();
        let res1 = make_pipeline()
            .run_job(&job1, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(res1.clips.len(), 1);
        assert_eq!(count_lines(&video_log), 1);

        let job2 = JobData::from_json(serde_json::json!({
            "jobId": "wm-run-2",
            "url": "https://example.test/watch?v=vid1",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{"start": 10.04, "end": 20.04, "title": "Clip One"}],
            "watermark": {"filePath": "watermarks/brand.png", "x": 0.82, "y": 0.86, "scale": 0.28, "opacity": 0.65}
        }))
        .unwrap();
        let res2 = make_pipeline()
            .run_job(&job2, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(res2.clips.len(), 1);
        assert_eq!(
            count_lines(&video_log),
            1,
            "re-rendering with moved watermark must hit cache (0 new video downloads)"
        );

        // Clip Editor sets top-level hookText override while keeping rounded manual bounds.
        let editor_job = JobData::from_json(serde_json::json!({
            "jobId": "clip-editor-save-1",
            "url": "https://example.test/watch?v=vid1",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "hookText": "",
            "ranges": [{"start": res1.clips[0].start, "end": res1.clips[0].end, "title": "Clip One"}],
            "watermark": {"filePath": "watermarks/brand.png", "x": 0.50, "y": 0.50, "scale": 0.20, "opacity": 1.0}
        }))
        .unwrap();
        make_pipeline()
            .run_job(&editor_job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(
            count_lines(&video_log),
            1,
            "Clip Editor save after Workspace Manual render must reuse cached section"
        );

        fs::write(&video_log, "").unwrap();
        fs::write(bin_dir.join("fail_ffmpeg"), "1").unwrap();
        let retry_job_1 = JobData::from_json(serde_json::json!({
            "jobId": "retry-1",
            "url": "https://example.test/watch?v=retryvid",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{"start": 30.0, "end": 40.0}]
        }))
        .unwrap();
        assert!(make_pipeline()
            .run_job(&retry_job_1, &CancellationToken::new(), |_| async {})
            .await
            .is_err());
        assert_eq!(count_lines(&video_log), 1);

        fs::remove_file(bin_dir.join("fail_ffmpeg")).unwrap();
        let retry_job_2 = JobData::from_json(serde_json::json!({
            "jobId": "retry-2",
            "url": "https://example.test/watch?v=retryvid",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{"start": 30.0, "end": 40.0}]
        }))
        .unwrap();
        make_pipeline()
            .run_job(&retry_job_2, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(count_lines(&video_log), 1, "retry job must hit cache");

        fs::write(&video_log, "").unwrap();
        let multicut_1 = JobData::from_json(serde_json::json!({
            "jobId": "mc-1",
            "url": "https://example.test/watch?v=mcvid",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{
                "start": 50.0,
                "end": 70.0,
                "primarySegments": [
                    {"startSec": 50.0, "endSec": 56.0},
                    {"startSec": 62.0, "endSec": 70.0}
                ]
            }]
        }))
        .unwrap();
        make_pipeline()
            .run_job(&multicut_1, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(count_lines(&video_log), 1);

        let multicut_2 = JobData::from_json(serde_json::json!({
            "jobId": "mc-2",
            "url": "https://example.test/watch?v=mcvid",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{
                "start": 50.0,
                "end": 70.0,
                "primarySegments": [
                    {"startSec": 50.0, "endSec": 54.0},
                    {"startSec": 64.0, "endSec": 70.0}
                ]
            }],
            "watermark": {"filePath": "watermarks/brand.png", "x": 0.75, "y": 0.25, "scale": 0.2, "opacity": 0.8}
        }))
        .unwrap();
        make_pipeline()
            .run_job(&multicut_2, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(
            count_lines(&video_log),
            1,
            "multi-cut interior trim change with same outer envelope must hit cache"
        );

        // Multi-cluster pre-render cuts (gap > 15s -> separate cluster windows):
        // moving watermark hits both cluster entries (0 new downloads), while changing only
        // the second cluster reuses cluster 0 and downloads only cluster 1.
        fs::write(&video_log, "").unwrap();
        let cluster_1 = JobData::from_json(serde_json::json!({
            "jobId": "cluster-1",
            "url": "https://example.test/watch?v=clustervid",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{
                "start": 10.0,
                "end": 46.0,
                "primarySegments": [
                    {"startSec": 10.0, "endSec": 16.0},
                    {"startSec": 40.0, "endSec": 46.0}
                ]
            }],
            "watermark": {"filePath": "watermarks/brand.png", "x": 0.10, "y": 0.10, "scale": 0.2, "opacity": 0.9}
        }))
        .unwrap();
        make_pipeline()
            .run_job(&cluster_1, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(
            count_lines(&video_log),
            2,
            "2 disjoint clusters (>15s gap) downloaded on cold run"
        );

        let cluster_2 = JobData::from_json(serde_json::json!({
            "jobId": "cluster-2",
            "url": "https://example.test/watch?v=clustervid",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{
                "start": 10.0,
                "end": 46.0,
                "primarySegments": [
                    {"startSec": 10.0, "endSec": 16.0},
                    {"startSec": 40.0, "endSec": 46.0}
                ]
            }],
            "watermark": {"filePath": "watermarks/brand.png", "x": 0.85, "y": 0.85, "scale": 0.25, "opacity": 0.7}
        }))
        .unwrap();
        make_pipeline()
            .run_job(&cluster_2, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(
            count_lines(&video_log),
            2,
            "moving watermark on multi-cluster clip must reuse both cached clusters with 0 downloads"
        );

        let cluster_3 = JobData::from_json(serde_json::json!({
            "jobId": "cluster-3",
            "url": "https://example.test/watch?v=clustervid",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{
                "start": 10.0,
                "end": 48.0,
                "primarySegments": [
                    {"startSec": 10.0, "endSec": 16.0},
                    {"startSec": 42.0, "endSec": 48.0}
                ]
            }]
        }))
        .unwrap();
        make_pipeline()
            .run_job(&cluster_3, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(
            count_lines(&video_log),
            3,
            "changing only cluster 1 must reuse cluster 0 and download only the updated cluster"
        );

        fs::write(&video_log, "").unwrap();
        let split_1 = JobData::from_json(serde_json::json!({
            "jobId": "split-1",
            "url": "https://example.test/watch?v=split-primary",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{"start": 5.0, "end": 15.0}],
            "splitScreen": {
                "enabled": true,
                "ratio": "50:50",
                "clips": [{"id": "broll-id-one", "kind": "url", "url": "https://example.test/watch?v=broll-shared", "startSec": 2.0, "endSec": 12.0}]
            }
        }))
        .unwrap();
        make_pipeline()
            .run_job(&split_1, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(
            count_lines(&video_log),
            2,
            "1 primary + 1 B-roll download on cold run"
        );

        let split_2 = JobData::from_json(serde_json::json!({
            "jobId": "split-2",
            "url": "https://example.test/watch?v=split-primary",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "ranges": [{"start": 5.0, "end": 15.0}],
            "splitScreen": {
                "enabled": true,
                "ratio": "60:40",
                "syncOffsetSec": 1.5,
                "clips": [{"id": "broll-id-two", "kind": "url", "url": "https://example.test/watch?v=broll-shared", "startSec": 2.0, "endSec": 12.0}]
            },
            "watermark": {"filePath": "watermarks/brand.png", "x": 0.3, "y": 0.7, "scale": 0.2, "opacity": 1.0}
        }))
        .unwrap();
        make_pipeline()
            .run_job(&split_2, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(
            count_lines(&video_log),
            2,
            "warm Split Screen run with changed B-roll ID, ratio, syncOffset, and watermark must do 0 downloads"
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let llm_task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let mut buf = vec![0_u8; 8192];
                    let _ = socket.read(&mut buf).await;
                    let body = r#"{"choices":[{"message":{"content":"[{\"start\":5.0,\"end\":15.0,\"title\":\"Auto Clip\",\"reason\":\"good\",\"caption\":\"cap\",\"hashtags\":[\"tag\"]}]"}}]}"#;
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
                base_url: format!("http://{addr}/v1"),
                api_key: "test-key".into(),
                model: "test-model".into(),
            },
            refine: false,
            ..Default::default()
        })
        .unwrap();

        for max_sec in [Some(120_u32), None] {
            fs::write(&video_log, "").unwrap();
            for (run_idx, wm_x) in [(1, 0.15), (2, 0.85)] {
                let mut payload = serde_json::json!({
                    "jobId": format!("auto-{}-{run_idx}", max_sec.unwrap_or(0)),
                    "url": format!("https://example.test/watch?v=autovid-{}", max_sec.unwrap_or(0)),
                    "editorSourceCacheScope": "workspace:user-1",
                    "mode": "auto",
                    "captions": false,
                    "normalizeAudio": false,
                    "transcriptSource": "youtube",
                    "params": {"clipCount": 1, "targetDurationSec": 10},
                    "watermark": {"filePath": "watermarks/brand.png", "x": wm_x, "y": 0.2, "scale": 0.2, "opacity": 1.0}
                });
                if let Some(limit) = max_sec {
                    payload["maxSourceSec"] = serde_json::json!(limit);
                }
                let auto_job = JobData::from_json(payload).unwrap();
                make_pipeline()
                    .with_llm(llm_client.clone())
                    .run_job(&auto_job, &CancellationToken::new(), |_| async {})
                    .await
                    .unwrap();
            }
            assert_eq!(
                count_lines(&video_log),
                1,
                "auto mode (maxSourceSec={max_sec:?}) must reuse source on second run"
            );
        }

        // Superset Full (>1200s!) -> Edit Clip Section = 0 yt-dlp media downloads & 0 duration guard probes,
        // plus Edit Clip +-15s cold padding -> outward trim hit & mixed multi-cluster honest progress.
        let pts_state = dir.path().join("pts-state");
        let pts_clips = dir.path().join("pts-clips");
        let pts_video_log = dir.path().join("pts-video.log");
        let pts_probe_log = dir.path().join("pts-probe.log");
        let pts_ffmpeg_log = dir.path().join("pts-ffmpeg.log");
        fs::create_dir_all(&pts_state).unwrap();
        fs::create_dir_all(&pts_clips).unwrap();
        let pts_tools = install_pts_aware_fake_render_tools(
            &bin_dir,
            &pts_state,
            &pts_video_log,
            &pts_probe_log,
            &pts_ffmpeg_log,
        );
        let make_pts_pipeline = || {
            let mut cfg = hermetic_cache_config(pts_tools.clone(), &pts_clips);
            cfg.temp_root = Some(work_dir.clone());
            Pipeline::new(cfg)
        };

        // 1. Uncapped Mode Auto on a 1500s (>1200s) VOD stores Full, then Edit Clip Section [200..215]
        // hits local cached Full BEFORE the 1200s download guard with 0 media downloads and honest progress.
        fs::write(pts_state.join("vod_duration"), "1500").unwrap();
        let auto_long = JobData::from_json(serde_json::json!({
            "jobId": "auto-long-1500",
            "url": "https://www.youtube.com/watch?v=longvod1500",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "auto",
            "captions": false,
            "normalizeAudio": false,
            "transcriptSource": "youtube",
            "params": {"clipCount": 1, "targetDurationSec": 10}
        }))
        .unwrap();
        make_pts_pipeline()
            .with_llm(llm_client.clone())
            .run_job(&auto_long, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(count_lines(&pts_video_log), 1);

        fs::write(&pts_video_log, "").unwrap();
        fs::write(&pts_probe_log, "").unwrap();
        let progress_seen = Arc::new(std::sync::Mutex::new(Vec::<(String, String)>::new()));
        let progress_rec = progress_seen.clone();
        let edit_from_long_full = JobData::from_json(serde_json::json!({
            "jobId": "edit-from-full-1500",
            "url": "https://www.youtube.com/watch?v=longvod1500",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "editorTimelineVersion": 1,
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 200.0, "end": 215.0, "title": "From Long Auto Full"}]
        }))
        .unwrap();
        make_pts_pipeline()
            .run_job(&edit_from_long_full, &CancellationToken::new(), move |p| {
                let progress_rec = progress_rec.clone();
                async move {
                    progress_rec.lock().unwrap().push((p.stage, p.message));
                }
            })
            .await
            .unwrap();
        assert_eq!(
            count_lines(&pts_video_log),
            0,
            "Edit Clip must reuse cached >1200s Auto Full with 0 yt-dlp media downloads"
        );
        assert!(
            !fs::read_to_string(&pts_probe_log)
                .unwrap_or_default()
                .contains("%(duration)s"),
            "local Full hit must happen BEFORE require_short_full_fallback %(duration)s probe"
        );
        let msgs: Vec<String> = progress_seen
            .lock()
            .unwrap()
            .iter()
            .filter(|(st, _)| st == "download")
            .map(|(_, m)| m.clone())
            .collect();
        assert!(
            msgs.iter().any(|m| m == "menyiapkan sumber video"),
            "{msgs:?}"
        );
        assert!(
            msgs.iter().any(|m| m == "menyiapkan sumber klip 1/1"),
            "{msgs:?}"
        );
        assert!(
            msgs.iter()
                .any(|m| m == "menggunakan sumber video tersimpan"),
            "{msgs:?}"
        );
        assert!(
            !msgs.iter().any(|m| m.contains("mengunduh")),
            "warm cache hit without subtitle fetch must emit zero download messages: {msgs:?}"
        );

        // 2. Cold Edit Clip +-15s padding on YouTube VOD (duration=120s):
        // [30..40] downloads *15.000-55.000, then outward trim [20..50] hits superset Section with 0 downloads,
        // and multi-cluster [22..28] + [85..95] reports mixed hit/download progress.
        fs::write(pts_state.join("vod_duration"), "120").unwrap();
        fs::write(&pts_video_log, "").unwrap();
        let cold_pad_job = JobData::from_json(serde_json::json!({
            "jobId": "edit-cold-pad-1",
            "url": "https://www.youtube.com/watch?v=padvod12000",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "editorTimelineVersion": 1,
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 30.0, "end": 40.0, "title": "Cold Padded"}]
        }))
        .unwrap();
        make_pts_pipeline()
            .run_job(&cold_pad_job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        let pad_dl = fs::read_to_string(&pts_video_log).unwrap();
        assert_eq!(count_lines(&pts_video_log), 1);
        assert!(
            pad_dl.contains("*15.000-55.000"),
            "cold Edit Clip [30..40] with 120s VOD duration must pad to *15.000-55.000: {pad_dl}"
        );

        fs::write(&pts_video_log, "").unwrap();
        let outward_job = JobData::from_json(serde_json::json!({
            "jobId": "edit-outward-hit",
            "url": "https://www.youtube.com/watch?v=padvod12000",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "editorTimelineVersion": 1,
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 20.0, "end": 50.0, "title": "Outward Hit"}]
        }))
        .unwrap();
        make_pts_pipeline()
            .run_job(&outward_job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(
            count_lines(&pts_video_log),
            0,
            "outward trim within +-15s cold-padded section must execute 0 media downloads"
        );

        // Multi-cluster: cluster 0 [22..28] hits [15..55], cluster 1 [85..95] downloads (*70.000-110.000).
        let mixed_prog = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let mixed_rec = mixed_prog.clone();
        let mixed_cluster_job = JobData::from_json(serde_json::json!({
            "jobId": "edit-mixed-cluster",
            "url": "https://www.youtube.com/watch?v=padvod12000",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "editorTimelineVersion": 1,
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{
                "start": 22.0,
                "end": 95.0,
                "primarySegments": [
                    {"startSec": 22.0, "endSec": 28.0},
                    {"startSec": 85.0, "endSec": 95.0}
                ]
            }]
        }))
        .unwrap();
        make_pts_pipeline()
            .run_job(&mixed_cluster_job, &CancellationToken::new(), move |p| {
                let mixed_rec = mixed_rec.clone();
                async move {
                    if p.stage == "download" {
                        mixed_rec.lock().unwrap().push(p.message);
                    }
                }
            })
            .await
            .unwrap();
        assert_eq!(count_lines(&pts_video_log), 1);
        let mixed_msgs = mixed_prog.lock().unwrap().clone();
        assert!(
            mixed_msgs.iter().any(
                |m| m == "sebagian menggunakan sumber video tersimpan (1 tersimpan, 1 diunduh)"
            ),
            "expected mixed multi-cluster cache summary, got {mixed_msgs:?}"
        );

        // Unknown duration, EOF clamping, failed padded attempt fallback, and tight deadline skip padding.
        fs::write(pts_state.join("vod_duration"), "NA").unwrap();
        fs::write(&pts_video_log, "").unwrap();
        let unk_dur_job = JobData::from_json(serde_json::json!({
            "jobId": "edit-unk-dur",
            "url": "https://www.youtube.com/watch?v=unkdur12000",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "editorTimelineVersion": 1,
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 30.0, "end": 40.0}]
        }))
        .unwrap();
        make_pts_pipeline()
            .run_job(&unk_dur_job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert!(
            fs::read_to_string(&pts_video_log)
                .unwrap()
                .contains("*30.000-40.000"),
            "unknown duration must download unpadded original bounds"
        );

        fs::write(pts_state.join("vod_duration"), "120").unwrap();
        fs::write(pts_state.join("fail_padded"), "*97.000-120.000").unwrap();
        fs::write(&pts_video_log, "").unwrap();
        let eof_fallback_job = JobData::from_json(serde_json::json!({
            "jobId": "edit-eof-pad-fb",
            "url": "https://www.youtube.com/watch?v=eofpad12000",
            "editorSourceCacheScope": "workspace:user-1",
            "mode": "manual",
            "editorTimelineVersion": 1,
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 112.0, "end": 120.0}]
        }))
        .unwrap();
        make_pts_pipeline()
            .run_job(&eof_fallback_job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        let eof_calls = fs::read_to_string(&pts_video_log).unwrap();
        assert!(
            eof_calls.contains("*97.000-120.000") && eof_calls.contains("*112.000-120.000"),
            "EOF padded clamp *97.000-120.000 failure must fall back cleanly to unpadded *112.000-120.000: {eof_calls}"
        );
        let _ = fs::remove_file(pts_state.join("fail_padded"));

        assert_eq!(
            compute_edit_clip_padded_window(
                (30.0, 40.0),
                Some(120.0),
                now_unix_ms().map(|now| now + 20_000),
            ),
            None,
            "tight render deadline (<45s remaining) must skip cold padding"
        );

        llm_task.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn render_cache_misses_on_changed_inputs_and_guards_midflight_cookie_mutation() {
        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        let clips_dir = dir.path().join("clips");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&clips_dir).unwrap();

        let video_log = dir.path().join("video.log");
        let probe_log = dir.path().join("probe.log");
        let ffmpeg_log = dir.path().join("ffmpeg.log");
        let tools = install_fake_render_tools(&bin_dir, &video_log, &probe_log, &ffmpeg_log);

        let cookie_a = dir.path().join("cookies-a.txt");
        let cookie_b = dir.path().join("cookies-b.txt");
        fs::write(&cookie_a, "SID=cookie-a\n").unwrap();
        fs::write(&cookie_b, "SID=cookie-b\n").unwrap();

        let run_section =
            |url: &'static str, window: (f64, f64), exact_cut: bool, cookie: Option<PathBuf>| {
                let tools = tools.clone();
                let clips_dir = clips_dir.clone();
                async move {
                    let mut cfg = hermetic_cache_config(tools, &clips_dir);
                    cfg.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
                    cfg.render_source_cache.cookie_source =
                        crate::render_source_cache::CookieSource::Fixed(cookie);
                    let pipeline = Pipeline::new(cfg);
                    let ctx = RenderJobCacheCtx {
                        scope: Some(RenderSourceCacheScope::DesktopLocal),
                        is_live_dvr: false,
                        root: render_source_cache::cache_root_for(
                            &clips_dir,
                            &pipeline.config.render_source_cache,
                        ),
                        limits: CacheLimits::from_policy(&pipeline.config.render_source_cache),
                    };
                    let work = tempfile::tempdir_in(&clips_dir).unwrap();
                    pipeline
                        .render_section(
                            &ctx,
                            RenderSourceRole::Primary,
                            url,
                            work.path(),
                            "section-01",
                            window,
                            exact_cut,
                            Duration::from_secs(30),
                            None,
                            &CancellationToken::new(),
                        )
                        .await
                        .unwrap();
                }
            };

        // Base download + repeat hit with cookie_a.
        run_section(
            "https://example.test/v1",
            (10., 20.),
            false,
            Some(cookie_a.clone()),
        )
        .await;
        assert_eq!(count_lines(&video_log), 1);
        run_section(
            "https://example.test/v1",
            (10., 20.),
            false,
            Some(cookie_a.clone()),
        )
        .await;
        assert_eq!(count_lines(&video_log), 1);

        // Changed range -> miss.
        run_section(
            "https://example.test/v1",
            (10., 21.),
            false,
            Some(cookie_a.clone()),
        )
        .await;
        assert_eq!(count_lines(&video_log), 2);

        // Changed URL -> miss.
        run_section(
            "https://example.test/v2",
            (10., 20.),
            false,
            Some(cookie_a.clone()),
        )
        .await;
        assert_eq!(count_lines(&video_log), 3);

        // Changed force_keyframes -> miss.
        run_section(
            "https://example.test/v1",
            (10., 20.),
            true,
            Some(cookie_a.clone()),
        )
        .await;
        assert_eq!(count_lines(&video_log), 4);

        // Changed cookie bytes -> miss.
        run_section(
            "https://example.test/v1",
            (10., 20.),
            false,
            Some(cookie_b.clone()),
        )
        .await;
        assert_eq!(count_lines(&video_log), 5);

        // Concurrent desktop settings change mid-download: fake yt-dlp flips Shared cookie slot
        // from None -> Some(cookie_a) during download, so store must bypass (`auth_changed`).
        let shared_slot = Arc::new(std::sync::Mutex::new(None::<PathBuf>));
        let mutating_ytdlp = bin_dir.join("yt-dlp-mutate");
        {
            use std::os::unix::fs::PermissionsExt;
            let trigger = dir.path().join("mutated.flag");
            fs::write(
                &mutating_ytdlp,
                format!(
                    r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "-j" ] || [ "$arg" = "--skip-download" ]; then
    printf '%s\n' '{{"protocol":"https"}}'
    exit 0
  fi
done
touch "{}"
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
sleep 0.05
printf 'mp4' > "${{out%.*}}.mp4"
"#,
                    trigger.display()
                ),
            )
            .unwrap();
            fs::set_permissions(&mutating_ytdlp, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut race_tools = tools.clone();
        race_tools.ytdlp = mutating_ytdlp;
        let mut cfg = hermetic_cache_config(race_tools, &clips_dir);
        cfg.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
        cfg.render_source_cache.cookie_source =
            crate::render_source_cache::CookieSource::Shared(shared_slot.clone());
        let race_pipeline = Pipeline::new(cfg);
        let ctx = RenderJobCacheCtx {
            scope: Some(RenderSourceCacheScope::DesktopLocal),
            is_live_dvr: false,
            root: dir.path().join("race-cache"),
            limits: CacheLimits::from_policy(&race_pipeline.config.render_source_cache),
        };
        let slot_bg = shared_slot.clone();
        let trigger = dir.path().join("mutated.flag");
        let cookie_a_bg = cookie_a.clone();
        let flipper = tokio::spawn(async move {
            while !trigger.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            *slot_bg.lock().unwrap() = Some(cookie_a_bg);
        });
        let race_work = tempfile::tempdir_in(&clips_dir).unwrap();
        let out = race_pipeline
            .render_section(
                &ctx,
                RenderSourceRole::Primary,
                "https://example.test/race",
                race_work.path(),
                "section-01",
                (1., 5.),
                true,
                Duration::from_secs(10),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        flipper.await.unwrap();
        assert!(out.is_file());
        assert!(
            !ctx.root.join("entries").exists()
                || fs::read_dir(ctx.root.join("entries")).unwrap().count() == 0,
            "mid-download cookie mutation must not publish mismatched cache entry"
        );

        // Central DesktopLocal scope precedence: configured DesktopLocal MUST NOT be overridden
        // by general job JSON `editorSourceCacheScope`, while ServerOwner scopes and cookies stay isolated
        // across both Section and Full superset lookups.
        let iso_state = dir.path().join("iso-state");
        let iso_clips = dir.path().join("iso-clips");
        let iso_video_log = dir.path().join("iso-video.log");
        let iso_probe_log = dir.path().join("iso-probe.log");
        let iso_ffmpeg_log = dir.path().join("iso-ffmpeg.log");
        fs::create_dir_all(&iso_state).unwrap();
        fs::create_dir_all(&iso_clips).unwrap();
        fs::write(iso_state.join("vod_duration"), "120").unwrap();
        let iso_tools = install_pts_aware_fake_render_tools(
            &bin_dir,
            &iso_state,
            &iso_video_log,
            &iso_probe_log,
            &iso_ffmpeg_log,
        );

        let desktop_pipeline = {
            let mut c = hermetic_cache_config(iso_tools.clone(), &iso_clips);
            c.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
            Pipeline::new(c)
        };
        for (jid, injected_scope, range) in [
            ("desk-1", Some("workspace:untrusted-caller-a"), (10.0, 40.0)),
            ("desk-2", Some("workspace:untrusted-caller-b"), (15.0, 25.0)),
            ("desk-3", None, (18.0, 24.0)),
        ] {
            let mut raw = serde_json::json!({
                "jobId": jid,
                "url": "https://example.test/desktop-precedence",
                "mode": "manual",
                "captions": false,
                "normalizeAudio": false,
                "hookBanner": false,
                "hookText": "",
                "ranges": [{"start": range.0, "end": range.1}]
            });
            if let Some(sc) = injected_scope {
                raw["editorSourceCacheScope"] = serde_json::json!(sc);
            }
            let job = JobData::from_json(raw).unwrap();
            desktop_pipeline
                .run_job(&job, &CancellationToken::new(), |_| async {})
                .await
                .unwrap();
        }
        assert_eq!(
            count_lines(&iso_video_log),
            1,
            "DesktopLocal configured scope must take precedence over job JSON editorSourceCacheScope"
        );

        // Populate Full under ServerOwner("workspace:owner-a") + cookie_a; verify owner-b, Secondary role,
        // and cookie_b NEVER reuse owner-a's cached Full for Section superset lookup.
        fs::write(&iso_video_log, "").unwrap();
        let server_p_a = {
            let mut c = hermetic_cache_config(iso_tools.clone(), &iso_clips);
            c.render_source_cache.cookie_source =
                crate::render_source_cache::CookieSource::Fixed(Some(cookie_a.clone()));
            Pipeline::new(c)
        };
        let ctx_owner_a = RenderJobCacheCtx {
            scope: Some(RenderSourceCacheScope::ServerOwner(
                "workspace:owner-a".into(),
            )),
            is_live_dvr: false,
            root: render_source_cache::cache_root_for(
                &iso_clips,
                &server_p_a.config.render_source_cache,
            ),
            limits: CacheLimits::from_policy(&server_p_a.config.render_source_cache),
        };
        let full_work = tempfile::tempdir_in(&iso_clips).unwrap();
        server_p_a
            .render_download_full(
                &ctx_owner_a,
                RenderSourceRole::Primary,
                "https://example.test/full-iso",
                full_work.path(),
                "full-a",
                Duration::from_secs(30),
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(count_lines(&iso_video_log), 1);

        // Same owner + cookie_a -> Section hits cached Full (0 downloads).
        server_p_a
            .render_section(
                &ctx_owner_a,
                RenderSourceRole::Primary,
                "https://example.test/full-iso",
                full_work.path(),
                "sec-a-hit",
                (10.0, 20.0),
                true,
                Duration::from_secs(30),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(count_lines(&iso_video_log), 1);

        // Secondary role -> must NOT hit Primary Full.
        server_p_a
            .render_section(
                &ctx_owner_a,
                RenderSourceRole::Secondary,
                "https://example.test/full-iso",
                full_work.path(),
                "sec-role-miss",
                (10.0, 20.0),
                true,
                Duration::from_secs(30),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(count_lines(&iso_video_log), 2);

        // Different owner -> must NOT hit owner-a Full.
        let ctx_owner_b = RenderJobCacheCtx {
            scope: Some(RenderSourceCacheScope::ServerOwner(
                "workspace:owner-b".into(),
            )),
            ..ctx_owner_a
        };
        server_p_a
            .render_section(
                &ctx_owner_b,
                RenderSourceRole::Primary,
                "https://example.test/full-iso",
                full_work.path(),
                "sec-owner-b-miss",
                (10.0, 20.0),
                true,
                Duration::from_secs(30),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(count_lines(&iso_video_log), 3);

        // Same owner-a but rotated cookie_b -> must NOT hit cookie_a Full.
        let server_p_cookie_b = {
            let mut c = hermetic_cache_config(iso_tools, &iso_clips);
            c.render_source_cache.cookie_source =
                crate::render_source_cache::CookieSource::Fixed(Some(cookie_b));
            Pipeline::new(c)
        };
        let ctx_owner_a_cb = RenderJobCacheCtx {
            scope: Some(RenderSourceCacheScope::ServerOwner(
                "workspace:owner-a".into(),
            )),
            is_live_dvr: false,
            root: render_source_cache::cache_root_for(
                &iso_clips,
                &server_p_cookie_b.config.render_source_cache,
            ),
            limits: CacheLimits::from_policy(&server_p_cookie_b.config.render_source_cache),
        };
        server_p_cookie_b
            .render_section(
                &ctx_owner_a_cb,
                RenderSourceRole::Primary,
                "https://example.test/full-iso",
                full_work.path(),
                "sec-cookie-b-miss",
                (10.0, 20.0),
                true,
                Duration::from_secs(30),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(count_lines(&iso_video_log), 4);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn render_cache_preserves_fallbacks_cancellation_and_ancillary_isolation() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        let clips_dir = dir.path().join("clips");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&clips_dir).unwrap();

        let video_log = dir.path().join("video.log");
        let probe_log = dir.path().join("probe.log");
        let ffmpeg_log = dir.path().join("ffmpeg.log");
        let mut tools = install_fake_render_tools(&bin_dir, &video_log, &probe_log, &ffmpeg_log);

        let desync_ytdlp = bin_dir.join("yt-dlp-desync");
        let desync_ffprobe = bin_dir.join("ffprobe-desync");
        fs::write(
            &desync_ytdlp,
            format!(
                r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "-j" ] || [ "$arg" = "--skip-download" ]; then
    printf '%s\n' '{{"protocol":"https"}}'
    exit 0
  fi
done
printf '%s\n' "$*" >> "{video_log}"
case " $* " in
  *" --downloader "*) exit 1 ;;
esac
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
printf 'native-forced-ok' > "${{out%.*}}.mp4"
"#,
                video_log = video_log.display()
            ),
        )
        .unwrap();
        fs::write(
            &desync_ffprobe,
            format!(
                r#"#!/bin/sh
case "$*" in
  *v:0*stream=start_time*)
    if tail -n 1 "{video_log}" | grep -q -- '--force-keyframes-at-cuts'; then echo '0.000'; else echo '0.450'; fi
    ;;
  *a:0*stream=start_time*) echo '0.000' ;;
  *) printf '%s\n' '{{"streams":[{{"codec_type":"video","width":1920,"height":1080,"r_frame_rate":"30/1","duration":"10.0"}},{{"codec_type":"audio","duration":"10.0"}}]}}' ;;
esac
"#,
                video_log = video_log.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&desync_ytdlp, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&desync_ffprobe, fs::Permissions::from_mode(0o755)).unwrap();

        let mut cfg = hermetic_cache_config(
            ToolPaths {
                ytdlp: desync_ytdlp,
                ffprobe: desync_ffprobe,
                ffmpeg: tools.ffmpeg.clone(),
            },
            &clips_dir,
        );
        cfg.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
        let p_desync = Pipeline::new(cfg);
        let ctx = RenderJobCacheCtx {
            scope: Some(RenderSourceCacheScope::DesktopLocal),
            is_live_dvr: false,
            root: render_source_cache::cache_root_for(
                &clips_dir,
                &p_desync.config.render_source_cache,
            ),
            limits: CacheLimits::from_policy(&p_desync.config.render_source_cache),
        };
        let w1 = tempfile::tempdir_in(&clips_dir).unwrap();
        p_desync
            .render_section(
                &ctx,
                RenderSourceRole::Primary,
                "https://example.test/desync",
                w1.path(),
                "section-01",
                (100., 110.),
                false,
                Duration::from_secs(30),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(count_lines(&video_log), 3);

        let w2 = tempfile::tempdir_in(&clips_dir).unwrap();
        let hit_path = p_desync
            .render_section(
                &ctx,
                RenderSourceRole::Primary,
                "https://example.test/desync",
                w2.path(),
                "section-01",
                (100., 110.),
                false,
                Duration::from_secs(30),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(fs::read(&hit_path).unwrap(), b"native-forced-ok");
        assert_eq!(
            count_lines(&video_log),
            3,
            "warm run after fallback must execute 0 yt-dlp calls"
        );

        // Native fallback output without proven source-PTS coverage MUST remain exact-only
        // and NEVER be reused for a narrower subrange (102..108).
        let w_sub = tempfile::tempdir_in(&clips_dir).unwrap();
        p_desync
            .render_section(
                &ctx,
                RenderSourceRole::Primary,
                "https://example.test/desync",
                w_sub.path(),
                "section-sub",
                (102., 108.),
                false,
                Duration::from_secs(30),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(
            count_lines(&video_log),
            6,
            "unverified native fallback section must reject subrange reuse and fetch fresh media"
        );

        // Pre-cancelled token must fail immediately and never return cached file.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(p_desync
            .render_section(
                &ctx,
                RenderSourceRole::Primary,
                "https://example.test/desync",
                w2.path(),
                "section-02",
                (100., 110.),
                false,
                Duration::from_secs(30),
                None,
                &cancelled,
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("job cancelled"));

        let section_fail_ytdlp = bin_dir.join("yt-dlp-sec-fail");
        let full_log = dir.path().join("full.log");
        fs::write(
            &section_fail_ytdlp,
            format!(
                r#"#!/bin/sh
case " $* " in
  *" %(duration)s "*) printf '300\n'; exit 0 ;;
esac
for arg in "$@"; do
  if [ "$arg" = "-j" ] || [ "$arg" = "--skip-download" ]; then
    printf '%s\n' '{{"protocol":"https","live_status":"not_live","duration":300}}'
    exit 0
  fi
done
case " $* " in
  *" --download-sections "*) exit 1 ;;
esac
printf '%s\n' "$*" >> "{full_log}"
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
printf 'full-video-bytes' > "${{out%.*}}.mp4"
"#,
                full_log = full_log.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&section_fail_ytdlp, fs::Permissions::from_mode(0o755)).unwrap();
        tools.ytdlp = section_fail_ytdlp;

        let p_full_fb = Pipeline::new({
            let mut c = hermetic_cache_config(tools.clone(), &clips_dir);
            c.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
            c
        });
        for run in 1..=2 {
            fs::write(&ffmpeg_log, "").unwrap();
            let job = JobData::from_json(serde_json::json!({
                "jobId": format!("fb-{run}"),
                "url": "https://example.test/watch?v=shortvod",
                "mode": "manual",
                "captions": false,
                "normalizeAudio": false,
                "hookText": "Short fallback",
                "sourceWatermark": {
                    "format": "custom",
                    "text": "@dartclip",
                    "x": if run == 1 { 0.2 } else { 0.8 },
                    "y": 0.9
                },
                "ranges": [{"start": 10.0, "end": 20.0}]
            }))
            .unwrap();
            p_full_fb
                .run_job(&job, &CancellationToken::new(), |_| async {})
                .await
                .unwrap();
            let ff_calls = fs::read_to_string(&ffmpeg_log).unwrap();
            assert!(
                ff_calls.contains("source_watermark.png"),
                "run {run}: full-fallback cache hit must preserve source_watermark.png in workdir: {ff_calls}"
            );
        }
        assert_eq!(
            count_lines(&full_log),
            1,
            "full fallback video downloaded once across 2 runs"
        );

        let ancillary_clips = dir.path().join("ancillary-clips");
        fs::create_dir_all(&ancillary_clips).unwrap();
        let tools_anc = install_fake_render_tools(&bin_dir, &video_log, &probe_log, &ffmpeg_log);
        let p_anc = Pipeline::new({
            let mut c = hermetic_cache_config(tools_anc, &ancillary_clips);
            c.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
            c
        });
        let frame_req: FrameRequest = serde_json::from_value(serde_json::json!({
            "url": "https://example.test/watch?v=frame-only",
            "atSec": 15.0,
            "outPath": ".frames/test-frame.mp4",
            "aspectRatio": "9:16",
            "sourcePreview": true
        }))
        .unwrap();
        p_anc
            .run_frame(&frame_req, &CancellationToken::new())
            .await
            .unwrap();
        assert!(!ancillary_clips.join(".render-source-cache").exists());

        // Corrupt superset candidate during run_job must invalidate the corrupt file, fall back
        // to network download, emit "mengunduh sumber video", and NEVER emit "menggunakan sumber video tersimpan".
        let cor_state = dir.path().join("cor-state");
        let cor_clips = dir.path().join("cor-clips");
        let cor_video_log = dir.path().join("cor-video.log");
        let cor_probe_log = dir.path().join("cor-probe.log");
        let cor_ffmpeg_log = dir.path().join("cor-ffmpeg.log");
        fs::create_dir_all(&cor_state).unwrap();
        fs::create_dir_all(&cor_clips).unwrap();
        fs::write(cor_state.join("vod_duration"), "120").unwrap();
        let cor_tools = install_pts_aware_fake_render_tools(
            &bin_dir,
            &cor_state,
            &cor_video_log,
            &cor_probe_log,
            &cor_ffmpeg_log,
        );
        let p_cor = Pipeline::new({
            let mut c = hermetic_cache_config(cor_tools, &cor_clips);
            c.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
            c
        });
        let seed_job = JobData::from_json(serde_json::json!({
            "jobId": "cor-seed",
            "url": "https://example.test/corrupt-superset",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 10.0, "end": 40.0}]
        }))
        .unwrap();
        p_cor
            .run_job(&seed_job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(count_lines(&cor_video_log), 1);

        let entries_dir = cor_clips.join(".render-source-cache/v1/entries");
        for entry in fs::read_dir(&entries_dir).unwrap().flatten() {
            let mp4 = entry.path().join("media.mp4");
            if mp4.is_file() {
                fs::remove_file(&mp4).unwrap();
                fs::write(&mp4, b"CORRUPTED_BYTES").unwrap();
            }
        }
        let cor_msgs = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let cor_rec = cor_msgs.clone();
        let sub_job = JobData::from_json(serde_json::json!({
            "jobId": "cor-recover",
            "url": "https://example.test/corrupt-superset",
            "mode": "manual",
            "editorTimelineVersion": 1,
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "hookText": "",
            "ranges": [{"start": 15.0, "end": 25.0}]
        }))
        .unwrap();
        p_cor
            .run_job(&sub_job, &CancellationToken::new(), move |p| {
                let cor_rec = cor_rec.clone();
                async move {
                    if p.stage == "download" {
                        cor_rec.lock().unwrap().push(p.message);
                    }
                }
            })
            .await
            .unwrap();
        assert_eq!(count_lines(&cor_video_log), 2);
        let seen_cor = cor_msgs.lock().unwrap().clone();
        assert!(
            seen_cor.iter().any(|m| m == "mengunduh sumber video"),
            "{seen_cor:?}"
        );
        assert!(
            !seen_cor
                .iter()
                .any(|m| m.contains("menggunakan sumber video tersimpan")),
            "corrupt candidate must never report a false cache hit: {seen_cor:?}"
        );

        // Unreadable `format=start_time` when PTS coverage is unproven must fail closed
        // and re-fetch a rebased legacy section (without `-copyts`).
        let fc_video_log = dir.path().join("fc-video.log");
        let fc_probe_log = dir.path().join("fc-probe.log");
        let fc_ffmpeg_log = dir.path().join("fc-ffmpeg.log");
        let mut fc_tools =
            install_fake_render_tools(&bin_dir, &fc_video_log, &fc_probe_log, &fc_ffmpeg_log);
        let fc_ffprobe = bin_dir.join("ffprobe-no-fmt-start");
        fs::write(
            &fc_ffprobe,
            r#"#!/bin/sh
case "$*" in
  *format=start_time*) echo 'N/A' ;;
  *stream=start_time*) echo '0.000' ;;
  *extradata_hash*) printf '%s\n' '{"streams":[]}' ;;
  *) printf '%s\n' '{"streams":[{"codec_type":"video","width":1080,"height":1920,"r_frame_rate":"30/1","avg_frame_rate":"30/1","duration":"120.0"},{"codec_type":"audio","duration":"120.0"}],"format":{"duration":"120.0"}}' ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&fc_ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
        fc_tools.ffprobe = fc_ffprobe;
        let fc_clips = dir.path().join("fc-clips");
        fs::create_dir_all(&fc_clips).unwrap();
        let p_fc = Pipeline::new({
            let mut c = hermetic_cache_config(fc_tools, &fc_clips);
            c.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
            c
        });
        let fc_ctx = RenderJobCacheCtx {
            scope: Some(RenderSourceCacheScope::DesktopLocal),
            is_live_dvr: false,
            root: render_source_cache::cache_root_for(&fc_clips, &p_fc.config.render_source_cache),
            limits: CacheLimits::from_policy(&p_fc.config.render_source_cache),
        };
        let fc_work = tempfile::tempdir_in(&fc_clips).unwrap();
        p_fc.render_section(
            &fc_ctx,
            RenderSourceRole::Primary,
            "https://example.test/fail-closed-start",
            fc_work.path(),
            "section-fc",
            (10.0, 20.0),
            false,
            Duration::from_secs(30),
            None,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        let fc_calls: Vec<String> = fs::read_to_string(&fc_video_log)
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect();
        assert_eq!(
            fc_calls.len(),
            2,
            "failed format=start_time probe must fail closed and re-fetch legacy section: {fc_calls:?}"
        );
        assert!(fc_calls[0].contains("-copyts"));
        assert!(!fc_calls[1].contains("-copyts"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn full_fallback_guard_enforces_1200s_across_auto_broll_capture_and_editor_deadline() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        let clips_dir = dir.path().join("clips");
        let work_dir = dir.path().join("work");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&clips_dir).unwrap();
        fs::create_dir_all(&work_dir).unwrap();

        let sample_jpg = dir.path().join("sample.jpg");
        image::RgbImage::from_pixel(4, 4, image::Rgb([20, 40, 60]))
            .save(&sample_jpg)
            .unwrap();

        let state_dir = dir.path().join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let video_log = dir.path().join("video.log");
        let probe_log = dir.path().join("probe.log");
        let ffmpeg_log = dir.path().join("ffmpeg.log");

        let ytdlp = bin_dir.join("yt-dlp");
        let ffmpeg = bin_dir.join("ffmpeg");
        let ffprobe = bin_dir.join("ffprobe");

        fs::write(
            &ytdlp,
            format!(
                r#"#!/bin/sh
all_args="$*"
skip=0
is_json=0
is_print=0
is_dur_print=0
is_section=0
out=''
prev=''
for arg in "$@"; do
  case "$arg" in
    --skip-download) skip=1 ;;
    -j|--dump-single-json) is_json=1 ;;
    --print) is_print=1 ;;
    --download-sections) is_section=1 ;;
  esac
  if [ "$prev" = "--print" ] && [ "$arg" = "%(duration)s" ]; then
    is_dur_print=1
  fi
  prev="$arg"
done
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
if [ "$skip" -eq 1 ]; then
  printf '%s\n' "$all_args" >> "{probe_log}"
  if [ "$is_dur_print" -eq 1 ]; then
    if [ -f "{state}/sleep_probe" ]; then sleep 5; fi
    if [ -f "{state}/fail_dur_print" ]; then exit 1; fi
    cat "{state}/dur_print"
    exit 0
  fi
  if [ "$is_print" -eq 1 ]; then
    printf 'not_live\n'
    exit 0
  fi
  if [ "$is_json" -eq 1 ]; then
    if [ -f "{state}/fail_meta" ]; then exit 1; fi
    cat "{state}/meta_json"
    exit 0
  fi
  if [ -n "$out" ]; then
    base="${{out%.*}}"
    printf 'WEBVTT\n\n00:00:01.000 --> 00:00:25.000\nhello world sample transcript line\n' > "${{base}}.en.vtt"
  fi
  exit 0
fi
printf '%s\n' "$all_args" >> "{video_log}"
if [ "$is_section" -eq 1 ]; then
  if [ -f "{state}/sleep_section" ]; then sleep 5; fi
  if [ -f "{state}/fail_section" ]; then
    echo "simulated section failure" >&2
    exit 1
  fi
fi
printf 'fake-mp4-video-bytes' > "${{out%.*}}.mp4"
"#,
                probe_log = probe_log.display(),
                video_log = video_log.display(),
                state = state_dir.display(),
            ),
        )
        .unwrap();

        fs::write(
            &ffmpeg,
            format!(
                r#"#!/bin/sh
printf '%s\n' "$*" >> "{ffmpeg_log}"
last=''
for arg in "$@"; do last="$arg"; done
case "$last" in
  pipe:1) exit 0 ;;
  *.jpg|*.png)
    mkdir -p "$(dirname "$last")"
    cp "{sample_jpg}" "$last"
    ;;
  *)
    mkdir -p "$(dirname "$last")"
    printf 'rendered-media-bytes' > "$last"
    ;;
esac
"#,
                ffmpeg_log = ffmpeg_log.display(),
                sample_jpg = sample_jpg.display(),
            ),
        )
        .unwrap();

        fs::write(
            &ffprobe,
            r#"#!/bin/sh
case "$*" in
  *stream=start_time*|*format=start_time*) echo '0.000' ;;
  *extradata_hash*) printf '%s\n' '{"streams":[]}' ;;
  *) printf '%s\n' '{"streams":[{"codec_type":"video","width":1080,"height":1920,"r_frame_rate":"30/1","avg_frame_rate":"30/1","duration":"120.0"},{"codec_type":"audio","duration":"120.0"}],"format":{"duration":"120.0"}}' ;;
esac
"#,
        )
        .unwrap();

        for tool in [&ytdlp, &ffmpeg, &ffprobe] {
            fs::set_permissions(tool, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let tools = ToolPaths {
            ffmpeg,
            ffprobe,
            ytdlp,
        };

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let llm_task = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let mut buf = vec![0_u8; 8192];
                    let _ = socket.read(&mut buf).await;
                    let body = r#"{"choices":[{"message":{"content":"[{\"start\":2.0,\"end\":12.0,\"title\":\"Auto\",\"reason\":\"ok\",\"caption\":\"c\",\"hashtags\":[\"t\"]}]"}}]}"#;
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
                base_url: format!("http://{addr}/v1"),
                api_key: "test-key".into(),
                model: "test-model".into(),
            },
            refine: false,
            ..Default::default()
        })
        .unwrap();

        let reset_logs = || {
            for p in [&video_log, &probe_log, &ffmpeg_log] {
                fs::write(p, "").unwrap();
            }
            for f in [
                "fail_section",
                "fail_meta",
                "fail_dur_print",
                "sleep_section",
                "sleep_probe",
            ] {
                let _ = fs::remove_file(state_dir.join(f));
            }
            fs::write(state_dir.join("dur_print"), "1200\n").unwrap();
            fs::write(
                state_dir.join("meta_json"),
                r#"{"protocol":"https","live_status":"not_live","duration":1200}"#,
            )
            .unwrap();
        };

        let video_calls = || -> Vec<String> {
            fs::read_to_string(&video_log)
                .unwrap_or_default()
                .lines()
                .filter(|l| !l.trim().is_empty())
                .map(str::to_owned)
                .collect()
        };
        let dur_probes = || -> usize {
            fs::read_to_string(&probe_log)
                .unwrap_or_default()
                .lines()
                .filter(|l| l.contains("%(duration)s"))
                .count()
        };
        let full_downloads = || -> usize {
            video_calls()
                .iter()
                .filter(|l| !l.contains("--download-sections"))
                .count()
        };

        let make_pipeline = || {
            let mut cfg = hermetic_cache_config(tools.clone(), &clips_dir);
            cfg.temp_root = Some(work_dir.clone());
            cfg.render_source_cache.scope = Some(RenderSourceCacheScope::DesktopLocal);
            Pipeline::new(cfg).with_llm(llm_client.clone())
        };

        reset_logs();
        let auto_ok = JobData::from_json(serde_json::json!({
            "jobId": "auto-cap-ok",
            "url": "https://example.test/watch?v=auto-ok",
            "mode": "auto",
            "maxSourceSec": 180,
            "captions": false,
            "normalizeAudio": false,
            "transcriptSource": "youtube",
            "params": {"clipCount": 1, "targetDurationSec": 10}
        }))
        .unwrap();
        make_pipeline()
            .run_job(&auto_ok, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(dur_probes(), 0);
        assert_eq!(full_downloads(), 0);
        assert_eq!(video_calls().len(), 1);

        // Warm Primary Full cache on a 3600s URL via uncapped Auto so later capped refusal proves cache-independence.
        reset_logs();
        fs::write(state_dir.join("dur_print"), "3600\n").unwrap();
        let auto_uncapped = JobData::from_json(serde_json::json!({
            "jobId": "auto-uncapped-long",
            "url": "https://example.test/watch?v=auto-shared-long",
            "mode": "auto",
            "captions": false,
            "normalizeAudio": false,
            "transcriptSource": "youtube",
            "params": {"clipCount": 1, "targetDurationSec": 10}
        }))
        .unwrap();
        make_pipeline()
            .run_job(&auto_uncapped, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(dur_probes(), 0);
        assert_eq!(full_downloads(), 1);
        assert_eq!(video_calls().len(), 1);

        for bad_dur in ["1200.1\n", "NA\n", "0\n"] {
            reset_logs();
            fs::write(state_dir.join("fail_section"), "1").unwrap();
            fs::write(state_dir.join("dur_print"), bad_dur).unwrap();
            let job = JobData::from_json(serde_json::json!({
                "jobId": "auto-cap-refused",
                "url": "https://example.test/watch?v=auto-shared-long",
                "mode": "auto",
                "maxSourceSec": 180,
                "captions": false,
                "normalizeAudio": false,
                "transcriptSource": "youtube",
                "params": {"clipCount": 1, "targetDurationSec": 10}
            }))
            .unwrap();
            let err = make_pipeline()
                .run_job(&job, &CancellationToken::new(), |_| async {})
                .await
                .unwrap_err()
                .to_string();
            assert!(
                err.contains(FULL_VIDEO_TOO_LONG),
                "bad_dur={bad_dur:?}: {err}"
            );
            assert!(
                err.contains("simulated section failure"),
                "section error must be preserved: {err}"
            );
            assert_eq!(dur_probes(), 1);
            assert_eq!(full_downloads(), 0);
        }

        reset_logs();
        fs::write(state_dir.join("fail_section"), "1").unwrap();
        fs::write(state_dir.join("dur_print"), "1200\n").unwrap();
        let auto_1200 = JobData::from_json(serde_json::json!({
            "jobId": "auto-cap-1200",
            "url": "https://example.test/watch?v=auto-1200",
            "mode": "auto",
            "maxSourceSec": 180,
            "captions": false,
            "normalizeAudio": false,
            "transcriptSource": "youtube",
            "params": {"clipCount": 1, "targetDurationSec": 10}
        }))
        .unwrap();
        make_pipeline()
            .run_job(&auto_1200, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(dur_probes(), 1);
        assert_eq!(full_downloads(), 1);

        reset_logs();
        fs::write(state_dir.join("fail_section"), "1").unwrap();
        fs::write(state_dir.join("sleep_probe"), "1").unwrap();
        let cancel_probe = CancellationToken::new();
        let cancel_trigger = cancel_probe.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            cancel_trigger.cancel();
        });
        let cancel_err = make_pipeline()
            .run_job(&auto_1200, &cancel_probe, |_| async {})
            .await
            .unwrap_err()
            .to_string();
        assert!(cancel_err.contains("job cancelled"), "{cancel_err}");
        assert_eq!(full_downloads(), 0);

        let p = make_pipeline();
        let cache_ctx = RenderJobCacheCtx {
            scope: Some(RenderSourceCacheScope::DesktopLocal),
            is_live_dvr: false,
            root: render_source_cache::cache_root_for(&clips_dir, &p.config.render_source_cache),
            limits: CacheLimits::from_policy(&p.config.render_source_cache),
        };
        let broll_work = tempfile::tempdir_in(&work_dir).unwrap();

        // Warm Secondary Full cache via untrimmed B-roll before verifying explicit-end refusal on the same URL.
        reset_logs();
        fs::write(state_dir.join("dur_print"), "3600\n").unwrap();
        let is_sec = p
            .download_broll(
                "https://example.test/watch?v=broll-long",
                broll_work.path(),
                "broll_0",
                None,
                None,
                Some(&cache_ctx),
                &CancellationToken::new(),
            )
            .await
            .unwrap()
            .is_exact_section();
        assert!(!is_sec);
        assert_eq!(dur_probes(), 0);
        assert_eq!(full_downloads(), 1);

        reset_logs();
        let is_sec = p
            .download_broll(
                "https://example.test/watch?v=broll-bounded-ok",
                broll_work.path(),
                "broll_1",
                Some(5.),
                Some(15.),
                Some(&cache_ctx),
                &CancellationToken::new(),
            )
            .await
            .unwrap()
            .is_exact_section();
        assert!(is_sec);
        assert_eq!(dur_probes(), 0);
        assert_eq!(full_downloads(), 0);

        for ctx_opt in [Some(&cache_ctx), None] {
            reset_logs();
            fs::write(state_dir.join("fail_section"), "1").unwrap();
            fs::write(state_dir.join("dur_print"), "3600\n").unwrap();
            let err = p
                .download_broll(
                    "https://example.test/watch?v=broll-long",
                    broll_work.path(),
                    "broll_2",
                    Some(5.),
                    Some(15.),
                    ctx_opt,
                    &CancellationToken::new(),
                )
                .await
                .unwrap_err()
                .to_string();
            assert!(err.contains(FULL_VIDEO_TOO_LONG), "{err}");
            assert!(err.contains("simulated section failure"), "{err}");
            assert_eq!(dur_probes(), 1);
            assert_eq!(full_downloads(), 0);
        }

        reset_logs();
        fs::write(state_dir.join("fail_section"), "1").unwrap();
        fs::write(state_dir.join("dur_print"), "1200\n").unwrap();
        let is_sec = p
            .download_broll(
                "https://example.test/watch?v=broll-1200",
                broll_work.path(),
                "broll_3",
                Some(5.),
                Some(15.),
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap()
            .is_exact_section();
        assert!(!is_sec);
        assert_eq!(dur_probes(), 1);
        assert_eq!(full_downloads(), 1);

        reset_logs();
        fs::write(state_dir.join("fail_section"), "1").unwrap();
        fs::write(
            state_dir.join("meta_json"),
            r#"{"protocol":"https","duration":1200}"#,
        )
        .unwrap();
        let is_sec = p
            .download_broll(
                "https://example.test/watch?v=broll-start-1200",
                broll_work.path(),
                "broll_4",
                Some(10.),
                None,
                Some(&cache_ctx),
                &CancellationToken::new(),
            )
            .await
            .unwrap()
            .is_exact_section();
        assert!(!is_sec);
        assert_eq!(dur_probes(), 0, "known metadata duration must be reused");
        assert_eq!(full_downloads(), 1);

        reset_logs();
        fs::write(state_dir.join("fail_section"), "1").unwrap();
        fs::write(
            state_dir.join("meta_json"),
            r#"{"protocol":"https","duration":1500}"#,
        )
        .unwrap();
        let err = p
            .download_broll(
                "https://example.test/watch?v=broll-start-1500",
                broll_work.path(),
                "broll_5",
                Some(10.),
                None,
                Some(&cache_ctx),
                &CancellationToken::new(),
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains(FULL_VIDEO_TOO_LONG), "{err}");
        assert_eq!(dur_probes(), 0);
        assert_eq!(full_downloads(), 0);

        reset_logs();
        fs::write(
            state_dir.join("meta_json"),
            r#"{"protocol":"https","duration":300}"#,
        )
        .unwrap();
        let range_err = p
            .download_broll(
                "https://example.test/watch?v=broll-range-err",
                broll_work.path(),
                "broll_6",
                Some(400.),
                None,
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(
            range_err.contains("invalid B-roll download range"),
            "{range_err}"
        );
        assert_eq!(video_calls().len(), 0);

        reset_logs();
        fs::write(state_dir.join("fail_meta"), "1").unwrap();
        fs::write(state_dir.join("dur_print"), "NA\n").unwrap();
        let unk_err = p
            .download_broll(
                "https://example.test/watch?v=broll-unk",
                broll_work.path(),
                "broll_7",
                Some(10.),
                None,
                Some(&cache_ctx),
                &CancellationToken::new(),
            )
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(
            unk_err,
            format!("durasi sumber B-roll tidak diketahui; {FULL_VIDEO_TOO_LONG}")
        );
        assert_eq!(dur_probes(), 1);
        assert_eq!(full_downloads(), 0);

        reset_logs();
        fs::write(state_dir.join("fail_meta"), "1").unwrap();
        fs::write(state_dir.join("dur_print"), "1200\n").unwrap();
        let is_sec = p
            .download_broll(
                "https://example.test/watch?v=broll-unk-short",
                broll_work.path(),
                "broll_8",
                Some(10.),
                None,
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap()
            .is_exact_section();
        assert!(!is_sec);
        assert_eq!(dur_probes(), 1);
        assert_eq!(full_downloads(), 1);

        reset_logs();
        let cap_req = CaptureFrameRequest {
            kind: MediaSourceKind::Url,
            url: Some("https://example.test/watch?v=cap-ok".into()),
            file_path: None,
            at_sec: 10.0,
            out_path: "captures/ok.jpg".into(),
        };
        p.run_capture_frame(&cap_req, &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(dur_probes(), 0);
        assert_eq!(full_downloads(), 0);
        let ff_seek = fs::read_to_string(&ffmpeg_log).unwrap();
        assert!(
            ff_seek.contains("-ss 1.000000"),
            "section offset=9 -> seek=1: {ff_seek}"
        );

        reset_logs();
        fs::write(state_dir.join("fail_section"), "1").unwrap();
        fs::write(state_dir.join("dur_print"), "1200\n").unwrap();
        let cap_fb = CaptureFrameRequest {
            url: Some("https://example.test/watch?v=cap-1200".into()),
            out_path: "captures/fb.jpg".into(),
            ..cap_req.clone()
        };
        p.run_capture_frame(&cap_fb, &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(dur_probes(), 1);
        assert_eq!(full_downloads(), 1);
        let ff_seek_fb = fs::read_to_string(&ffmpeg_log).unwrap();
        assert!(
            ff_seek_fb.contains("-ss 10.000000"),
            "full fallback offset=0 -> seek=10: {ff_seek_fb}"
        );

        reset_logs();
        fs::write(state_dir.join("fail_section"), "1").unwrap();
        fs::write(state_dir.join("dur_print"), "1201\n").unwrap();
        let cap_long_err = p
            .run_capture_frame(
                &CaptureFrameRequest {
                    url: Some("https://example.test/watch?v=cap-long".into()),
                    out_path: "captures/long.jpg".into(),
                    ..cap_req.clone()
                },
                &CancellationToken::new(),
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(cap_long_err.contains(FULL_VIDEO_TOO_LONG), "{cap_long_err}");
        assert!(
            cap_long_err.contains("simulated section failure"),
            "{cap_long_err}"
        );
        assert_eq!(full_downloads(), 0);

        reset_logs();
        fs::write(clips_dir.join("local-cap.mp4"), b"local-mp4").unwrap();
        p.run_capture_frame(
            &CaptureFrameRequest {
                kind: MediaSourceKind::Upload,
                url: None,
                file_path: Some("local-cap.mp4".into()),
                at_sec: 5.0,
                out_path: "captures/local.jpg".into(),
            },
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(video_calls().len(), 0);
        assert_eq!(dur_probes(), 0);

        reset_logs();
        fs::write(state_dir.join("sleep_section"), "1").unwrap();
        let now_ms = now_unix_ms().unwrap();
        let editor_job = JobData::from_json(serde_json::json!({
            "jobId": "editor-deadline",
            "url": "https://example.test/watch?v=editor-dl",
            "mode": "manual",
            "captions": false,
            "normalizeAudio": false,
            "hookText": "",
            "renderDeadlineMs": now_ms + 250,
            "ranges": [{"start": 10.0, "end": 20.0}]
        }))
        .unwrap();
        let dl_err = make_pipeline()
            .run_job(&editor_job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap_err()
            .to_string();
        assert!(dl_err.contains(EDITOR_SECTION_TIMEOUT_ERROR), "{dl_err}");
        assert_eq!(
            dur_probes(),
            0,
            "editor deadline timeout must exit before duration probe"
        );
        assert_eq!(full_downloads(), 0);

        llm_task.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn explicit_manual_two_panel_skips_unreferenced_broll_videos_and_preserves_fallbacks() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        let clips_dir = dir.path().join("clips");
        let work_dir = dir.path().join("work");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&clips_dir).unwrap();
        fs::create_dir_all(&work_dir).unwrap();

        fs::write(clips_dir.join("primary.mp4"), b"local-primary").unwrap();
        image::RgbImage::from_pixel(16, 16, image::Rgb([0, 128, 255]))
            .save(clips_dir.join("still.png"))
            .unwrap();

        let video_log = dir.path().join("video.log");
        let probe_log = dir.path().join("probe.log");
        let ffmpeg_log = dir.path().join("ffmpeg.log");
        let mut tools = install_fake_render_tools(&bin_dir, &video_log, &probe_log, &ffmpeg_log);

        // Poison URL `poison.test` exits 99 on any yt-dlp call so touching an unused entry fails immediately.
        let ytdlp = bin_dir.join("yt-dlp-poison");
        fs::write(
            &ytdlp,
            format!(
                r#"#!/bin/sh
case "$*" in
  *poison.test*)
    printf 'POISON_TOUCHED: %s\n' "$*" >> "{probe_log}"
    exit 99
    ;;
esac
exec "{base_ytdlp}" "$@"
"#,
                probe_log = probe_log.display(),
                base_ytdlp = tools.ytdlp.display(),
            ),
        )
        .unwrap();
        fs::set_permissions(&ytdlp, fs::Permissions::from_mode(0o755)).unwrap();
        tools.ytdlp = ytdlp;

        // Short 6.0s primary.mp4 clamps a 4.5..8.0 range down to 1.5s so late-start 2.0..3.5 collapses.
        let ffprobe = bin_dir.join("ffprobe-clamped");
        fs::write(
            &ffprobe,
            r#"#!/bin/sh
case "$*" in
  *stream=start_time*|*format=start_time*) echo '0.000' ;;
  *extradata_hash*) printf '%s\n' '{"streams":[]}' ;;
  *primary.mp4*) printf '%s\n' '{"streams":[{"codec_type":"video","width":1080,"height":1920,"r_frame_rate":"30/1","avg_frame_rate":"30/1","duration":"6.0"},{"codec_type":"audio","duration":"6.0"}],"format":{"duration":"6.0"}}' ;;
  *) printf '%s\n' '{"streams":[{"codec_type":"video","width":1080,"height":1920,"r_frame_rate":"30/1","avg_frame_rate":"30/1","duration":"30.0"},{"codec_type":"audio","duration":"30.0"}],"format":{"duration":"30.0"}}' ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&ffprobe, fs::Permissions::from_mode(0o755)).unwrap();
        tools.ffprobe = ffprobe;

        let llm_seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_bg = llm_seen.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let llm_task = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let seen_bg = seen_bg.clone();
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let mut buf = vec![0_u8; 16384];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req_str = String::from_utf8_lossy(&buf[..n]).into_owned();
                    seen_bg.lock().unwrap().push(req_str);
                    let body = r#"{"choices":[{"message":{"content":"[{\"start\":0.5,\"end\":3.5,\"title\":\"Auto\",\"reason\":\"ok\"}]"}}]}"#;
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
                base_url: format!("http://{addr}/v1"),
                api_key: "test-key".into(),
                model: "test-model".into(),
            },
            vision_model: "vision-model".into(),
            refine: false,
            ..Default::default()
        })
        .unwrap();

        let make_pipeline = || {
            let mut cfg = hermetic_cache_config(tools.clone(), &clips_dir);
            cfg.temp_root = Some(work_dir.clone());
            Pipeline::new(cfg).with_llm(llm_client.clone())
        };

        let split_catalog = serde_json::json!({
            "enabled": true,
            "ratio": "50:50",
            "matchMode": "auto",
            "syncOffsetSec": 0.4,
            "clips": [
                {"id": "b1", "kind": "url", "url": "https://example.test/watch?v=b1", "startSec": 1.0, "endSec": 8.0, "label": "Gameplay Alpha"},
                {"id": "b2-unused", "kind": "url", "url": "https://poison.test/watch?v=unused", "momentPrompt": "find explosion", "label": "IMG_0001.mp4"},
                {"id": "img1", "kind": "upload", "mediaType": "image", "filePath": "still.png", "label": "Banner Overlay"},
                {"id": "b3", "kind": "url", "url": "https://example.test/watch?v=b3", "startSec": 2.0, "endSec": 9.0, "label": "Gameplay Gamma"}
            ]
        });

        let explicit_job = JobData::from_json(serde_json::json!({
            "jobId": "explicit-multi",
            "url": "https://example.test/watch?v=primary-vod",
            "editorSourceCacheScope": "workspace:owner-44a",
            "mode": "manual",
            "aspectRatio": "9:16",
            "captions": false,
            "normalizeAudio": false,
            "hookBanner": false,
            "splitScreen": split_catalog,
            "ranges": [
                {
                    "start": 0.0,
                    "end": 4.0,
                    "primarySegments": [{"startSec": 0.0, "endSec": 1.5}, {"startSec": 2.0, "endSec": 4.0}],
                    "splitTimeline": [
                        {"atStart": 0.0, "atEnd": 1.8, "clipId": "b1", "sourceStartSec": 0.0},
                        {"atStart": 1.8, "atEnd": 3.5, "clipId": "img1"}
                    ]
                },
                {
                    "start": 4.0,
                    "end": 6.0,
                    "splitTimeline": [
                        {"atStart": 0.0, "atEnd": 2.0, "clipId": "b3", "sourceStartSec": 0.5}
                    ]
                }
            ]
        }))
        .unwrap();
        let res = make_pipeline()
            .run_job(&explicit_job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap();
        assert_eq!(res.clips.len(), 2);
        let probes = fs::read_to_string(&probe_log).unwrap_or_default();
        let videos = fs::read_to_string(&video_log).unwrap_or_default();
        assert!(!probes.contains("poison.test"), "{probes}");
        assert!(!videos.contains("poison.test"), "{videos}");
        assert!(videos.contains("watch?v=b1") && videos.contains("watch?v=b3"));
        let prompts = llm_seen.lock().unwrap().join("\n");
        assert!(
            !prompts.contains("find explosion") && !prompts.contains("IMG_0001"),
            "unused B-roll must trigger neither Find Moment nor vision summary: {prompts}"
        );
        let seed_root = clips_dir.join(editor_source_cache::CACHE_DIRECTORY);
        let b2_seed = seed_root.join(editor_source_cache::fingerprint(
            "https://poison.test/watch?v=unused",
            0.0,
            30.0,
            Some("b2-unused"),
            Some("workspace:owner-44a"),
        ));
        assert!(!b2_seed.exists());

        let dup_job = JobData::from_json(serde_json::json!({
            "jobId": "explicit-dup",
            "primarySource": {"kind": "upload", "filePath": "primary.mp4"},
            "mode": "manual",
            "aspectRatio": "9:16",
            "captions": false,
            "normalizeAudio": false,
            "hookText": "Dup",
            "splitScreen": {
                "enabled": true,
                "clips": [
                    {"id": "b1", "kind": "url", "url": "https://example.test/watch?v=b1", "startSec": 1.0, "endSec": 5.0},
                    {"id": "b1", "kind": "url", "url": "https://poison.test/watch?v=dup"}
                ]
            },
            "ranges": [{
                "start": 0.0,
                "end": 2.0,
                "splitTimeline": [{"atStart": 0.0, "atEnd": 2.0, "clipId": "b1"}]
            }]
        }))
        .unwrap();
        let dup_err = make_pipeline()
            .run_job(&dup_job, &CancellationToken::new(), |_| async {})
            .await
            .unwrap_err()
            .to_string();
        assert!(
            dup_err.contains("missing or duplicate B-roll clip ID"),
            "{dup_err}"
        );

        for (case_name, bad_range) in [
            (
                "omitted-timeline",
                serde_json::json!({"start": 0.0, "end": 2.0}),
            ),
            (
                "empty-timeline",
                serde_json::json!({"start": 0.0, "end": 2.0, "splitTimeline": []}),
            ),
            (
                "unknown-id",
                serde_json::json!({"start": 0.0, "end": 2.0, "splitTimeline": [{"atStart": 0.0, "atEnd": 2.0, "clipId": "unknown-id"}]}),
            ),
            (
                "late-start-only",
                serde_json::json!({"start": 4.5, "end": 8.0, "splitTimeline": [{"atStart": 2.0, "atEnd": 3.5, "clipId": "b1"}]}),
            ),
        ] {
            fs::write(&probe_log, "").unwrap();
            let job = JobData::from_json(serde_json::json!({
                "jobId": format!("fallback-{case_name}"),
                "primarySource": {"kind": "upload", "filePath": "primary.mp4"},
                "mode": "manual",
                "aspectRatio": "9:16",
                "captions": false,
                "normalizeAudio": false,
                "hookBanner": false,
                "splitScreen": split_catalog,
                "ranges": [
                    {"start": 0.0, "end": 2.0, "splitTimeline": [{"atStart": 0.0, "atEnd": 2.0, "clipId": "b1"}]},
                    bad_range
                ]
            }))
            .unwrap();
            assert!(
                make_pipeline()
                    .run_job(&job, &CancellationToken::new(), |_| async {})
                    .await
                    .is_err(),
                "{case_name} must prepare full catalog and hit poison URL"
            );
            assert!(
                fs::read_to_string(&probe_log)
                    .unwrap_or_default()
                    .contains("POISON_TOUCHED"),
                "{case_name} did not touch full catalog"
            );
        }

        fs::write(&probe_log, "").unwrap();
        let frame_req: FrameRequest = serde_json::from_value(serde_json::json!({
            "primarySource": {"kind": "upload", "filePath": "primary.mp4"},
            "url": "",
            "atSec": 1.0,
            "outPath": ".frames/two-panel.jpg",
            "aspectRatio": "9:16",
            "captions": false,
            "splitScreen": split_catalog
        }))
        .unwrap();
        make_pipeline()
            .run_frame(&frame_req, &CancellationToken::new())
            .await
            .unwrap();
        assert!(
            !fs::read_to_string(&probe_log)
                .unwrap_or_default()
                .contains("POISON_TOUCHED"),
            "run_frame still truncates two-panel to first source"
        );

        fs::write(&probe_log, "").unwrap();
        let preview_req: PreviewRequest = serde_json::from_value(serde_json::json!({
            "url": "https://example.test/watch?v=preview-vod",
            "transcriptSource": "youtube",
            "params": {"clipCount": 1, "targetDurationSec": 10},
            "splitScreen": split_catalog
        }))
        .unwrap();
        assert!(make_pipeline()
            .run_preview(&preview_req, &CancellationToken::new())
            .await
            .is_err());
        assert!(fs::read_to_string(&probe_log)
            .unwrap_or_default()
            .contains("POISON_TOUCHED"));

        fs::write(&probe_log, "").unwrap();
        let parsed_split: SplitScreenConfig = serde_json::from_value(split_catalog).unwrap();
        let pub_work = tempfile::tempdir_in(&work_dir).unwrap();
        assert!(split_screen::prepare_broll_sources(
            &make_pipeline(),
            &parsed_split,
            pub_work.path(),
            false,
            None,
            &CancellationToken::new(),
        )
        .await
        .is_err());
        assert!(fs::read_to_string(&probe_log)
            .unwrap_or_default()
            .contains("POISON_TOUCHED"));

        llm_task.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn seed_editor_preview_stripe_lock_skips_concurrent_same_key_and_allows_distinct_stripe()
    {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        let clips_dir = dir.path().join("clips");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&clips_dir).unwrap();

        let source_media = dir.path().join("input.mp4");
        fs::write(&source_media, b"source-video").unwrap();

        let barrier_dir = dir.path().join("barrier");
        fs::create_dir_all(&barrier_dir).unwrap();
        let encode_log = dir.path().join("encode.log");

        let ffmpeg = bin_dir.join("ffmpeg");
        let ffprobe = bin_dir.join("ffprobe");
        fs::write(
            &ffmpeg,
            format!(
                r#"#!/bin/sh
printf '%s\n' "$*" >> "{encode_log}"
last=''
for arg in "$@"; do last="$arg"; done
if [ -f "{barrier}/fail_encode" ]; then
  exit 1
fi
if [ -f "{barrier}/hold_first" ] && [ ! -f "{barrier}/first_entered" ]; then
  touch "{barrier}/first_entered"
  while [ ! -f "{barrier}/release_first" ]; do
    sleep 0.02
  done
fi
mkdir -p "$(dirname "$last")"
printf 'encoded-preview-mp4' > "$last"
"#,
                encode_log = encode_log.display(),
                barrier = barrier_dir.display(),
            ),
        )
        .unwrap();
        fs::write(
            &ffprobe,
            r#"#!/bin/sh
printf '%s\n' '{"streams":[{"codec_type":"video","width":640,"height":360,"r_frame_rate":"30/1","avg_frame_rate":"30/1","duration":"8.125"},{"codec_type":"audio","duration":"8.125"}],"format":{"duration":"8.125"}}'
"#,
        )
        .unwrap();
        for tool in [&ffmpeg, &ffprobe] {
            fs::set_permissions(tool, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let tools = ToolPaths {
            ffmpeg,
            ffprobe,
            ytdlp: "unused".into(),
        };

        let make_pipeline = || Pipeline::new(PipelineConfig::new(tools.clone(), &clips_dir));
        let root = clips_dir.canonicalize().unwrap();
        let url = "https://youtube.test/v";
        let scope = "workspace:owner";

        let fp_primary = editor_source_cache::fingerprint(url, 1.125, 9.25, None, Some(scope));
        let fp_secondary =
            editor_source_cache::fingerprint(url, 1.125, 9.25, Some("b1"), Some(scope));
        assert_ne!(&fp_primary[..2], &fp_secondary[..2]);

        fs::write(barrier_dir.join("hold_first"), "1").unwrap();
        let p1 = make_pipeline();
        let root_1 = root.clone();
        let src_1 = source_media.clone();
        let holder = tokio::spawn(async move {
            let mut budget = Duration::from_secs(30);
            p1.try_seed_editor_preview(
                &root_1,
                PreviewSeed {
                    url,
                    path: &src_1,
                    input_origin: 0.,
                    window: (1.125, 9.25),
                    secondary_id: None,
                    workspace_scope: Some(scope),
                    reached_eof: false,
                },
                &mut budget,
                None,
                &CancellationToken::new(),
            )
            .await;
        });

        while !barrier_dir.join("first_entered").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let p2 = make_pipeline();
        let started = std::time::Instant::now();
        let mut budget_2 = Duration::from_secs(30);
        p2.try_seed_editor_preview(
            &root,
            PreviewSeed {
                url,
                path: &source_media,
                input_origin: 0.,
                window: (1.125, 9.25),
                secondary_id: None,
                workspace_scope: Some(scope),
                reached_eof: false,
            },
            &mut budget_2,
            None,
            &CancellationToken::new(),
        )
        .await;
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "contending seed must not block: {:?}",
            started.elapsed()
        );
        assert_eq!(
            count_lines(&encode_log),
            1,
            "contender must start 0 encodes"
        );

        let p3 = make_pipeline();
        let mut budget_3 = Duration::from_secs(30);
        p3.try_seed_editor_preview(
            &root,
            PreviewSeed {
                url,
                path: &source_media,
                input_origin: 0.,
                window: (1.125, 9.25),
                secondary_id: Some("b1"),
                workspace_scope: Some(scope),
                reached_eof: false,
            },
            &mut budget_3,
            None,
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(count_lines(&encode_log), 2);
        assert!(root
            .join(editor_source_cache::CACHE_DIRECTORY)
            .join(&fp_secondary)
            .join("source.mp4")
            .is_file());

        fs::write(barrier_dir.join("release_first"), "1").unwrap();
        holder.await.unwrap();
        assert_eq!(count_lines(&encode_log), 2);
        let primary_dir = root
            .join(editor_source_cache::CACHE_DIRECTORY)
            .join(&fp_primary);
        assert!(primary_dir.join("source.mp4").is_file());
        assert!(primary_dir.join("meta.json").is_file());

        let mut budget_4 = Duration::from_secs(30);
        p2.try_seed_editor_preview(
            &root,
            PreviewSeed {
                url,
                path: &source_media,
                input_origin: 0.,
                window: (1.125, 9.25),
                secondary_id: None,
                workspace_scope: Some(scope),
                reached_eof: false,
            },
            &mut budget_4,
            None,
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(count_lines(&encode_log), 2);

        let _ = fs::remove_file(barrier_dir.join("hold_first"));
        let _ = fs::remove_file(barrier_dir.join("first_entered"));
        let _ = fs::remove_file(barrier_dir.join("release_first"));
        fs::write(barrier_dir.join("fail_encode"), "1").unwrap();
        let retry_url = "https://youtube.test/retry-lock";
        let fp_retry = editor_source_cache::fingerprint(retry_url, 2.0, 6.0, None, Some(scope));
        let mut budget_fail = Duration::from_secs(30);
        p2.try_seed_editor_preview(
            &root,
            PreviewSeed {
                url: retry_url,
                path: &source_media,
                input_origin: 0.,
                window: (2.0, 6.0),
                secondary_id: None,
                workspace_scope: Some(scope),
                reached_eof: false,
            },
            &mut budget_fail,
            None,
            &CancellationToken::new(),
        )
        .await;
        assert!(!root
            .join(editor_source_cache::CACHE_DIRECTORY)
            .join(&fp_retry)
            .exists());

        let _ = fs::remove_file(barrier_dir.join("fail_encode"));
        let _ = fs::remove_file(barrier_dir.join("first_entered"));
        fs::write(barrier_dir.join("hold_first"), "1").unwrap();
        let cancel_tok = CancellationToken::new();
        let cancel_bg = cancel_tok.clone();
        let cancel_entered = barrier_dir.join("first_entered");
        tokio::spawn(async move {
            while !cancel_entered.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            cancel_bg.cancel();
        });
        let mut budget_cancel = Duration::from_secs(30);
        p2.try_seed_editor_preview(
            &root,
            PreviewSeed {
                url: retry_url,
                path: &source_media,
                input_origin: 0.,
                window: (2.0, 6.0),
                secondary_id: None,
                workspace_scope: Some(scope),
                reached_eof: false,
            },
            &mut budget_cancel,
            None,
            &cancel_tok,
        )
        .await;
        let _ = fs::remove_file(barrier_dir.join("hold_first"));

        let mut budget_ok = Duration::from_secs(30);
        p2.try_seed_editor_preview(
            &root,
            PreviewSeed {
                url: retry_url,
                path: &source_media,
                input_origin: 0.,
                window: (2.0, 6.0),
                secondary_id: None,
                workspace_scope: Some(scope),
                reached_eof: false,
            },
            &mut budget_ok,
            None,
            &CancellationToken::new(),
        )
        .await;
        assert!(
            root.join(editor_source_cache::CACHE_DIRECTORY)
                .join(&fp_retry)
                .join("source.mp4")
                .is_file(),
            "retry after failed + cancelled holders must acquire lock and publish"
        );
    }

    #[test]
    fn metadata_duration_parser_rejects_booleans_and_nonpositive_values() {
        assert_eq!(parse_metadata_duration(&serde_json::json!(true)), None);
        assert_eq!(parse_metadata_duration(&serde_json::json!(false)), None);
        assert_eq!(parse_metadata_duration(&serde_json::json!(null)), None);
        assert_eq!(parse_metadata_duration(&serde_json::json!(0)), None);
        assert_eq!(parse_metadata_duration(&serde_json::json!(-12.5)), None);
        assert_eq!(parse_metadata_duration(&serde_json::json!("NA")), None);
        assert_eq!(
            parse_metadata_duration(&serde_json::json!(125.5)),
            Some(125.5)
        );
        assert_eq!(
            parse_metadata_duration(&serde_json::json!(" 300.25 ")),
            Some(300.25)
        );
    }

    #[test]
    fn editor_source_deadlines_scale_with_span_and_clamp_bounds() {
        assert_eq!(editor_source_attempt_budget(10.0), Duration::from_secs(180));
        assert_eq!(
            editor_source_attempt_budget(120.0),
            Duration::from_secs(180)
        );
        assert_eq!(
            editor_source_attempt_budget(600.0),
            Duration::from_secs(480)
        );
        let nine_hundred = editor_source_attempt_budget(900.0);
        assert!(
            nine_hundred >= Duration::from_secs(600),
            "900s direct attempt needs >=600s budget, got {nine_hundred:?}"
        );
        assert_eq!(nine_hundred, Duration::from_secs(690));
        assert_eq!(editor_source_work_budget(900.0), Duration::from_secs(1470));
        assert_eq!(
            editor_source_attempt_budget(1800.0),
            Duration::from_secs(1320)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn editor_source_fallback_honors_scaled_budget_and_retries_immediate_403_once() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let attempts = dir.path().join("attempts.txt");
        let mode_file = dir.path().join("mode.txt");
        let ytdlp = dir.path().join("yt-dlp");
        let ffprobe = dir.path().join("ffprobe");
        fs::write(
            &ytdlp,
            format!(
                r#"#!/bin/sh
count=0
if [ -f "{attempts}" ]; then count=$(cat "{attempts}"); fi
count=$((count + 1))
echo "$count" > "{attempts}"
mode=$(cat "{mode}")
if [ "$mode" = "timeout" ]; then
  sleep 10
  exit 0
fi
if [ "$mode" = "403_once" ] && [ "$count" -eq 1 ]; then
  echo "HTTP Error 403: Forbidden https://googlevideo.com/videoplayback?sig=SECRET" >&2
  exit 1
fi
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then out="$2"; shift; fi
  shift
done
printf 'mp4' > "${{out%.*}}.mp4"
"#,
                attempts = attempts.display(),
                mode = mode_file.display(),
            ),
        )
        .unwrap();
        fs::write(
            &ffprobe,
            r#"#!/bin/sh
case "$*" in
  *v:0*stream=start_time*) echo '0.000';;
  *a:0*stream=start_time*) echo '0.000';;
  *) printf '%s\n' '{"streams":[{"codec_type":"video","width":640,"height":360,"r_frame_rate":"30/1","duration":"10.0"},{"codec_type":"audio","duration":"10.0"}]}';;
esac
"#,
        )
        .unwrap();
        for bin in [&ytdlp, &ffprobe] {
            fs::set_permissions(bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let pipeline = Pipeline::new(PipelineConfig::new(
            ToolPaths {
                ytdlp,
                ffprobe,
                ffmpeg: "unused".into(),
            },
            dir.path(),
        ));

        fs::write(&mode_file, "timeout").unwrap();
        let started = std::time::Instant::now();
        let err = pipeline
            .editor_source_section(
                "https://example.test/vod",
                dir.path(),
                (65.15, 965.15),
                Duration::from_secs(6),
                &CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("timed out after"));
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "timeout should not multiply across stall/native retries"
        );
        assert_eq!(fs::read_to_string(&attempts).unwrap().trim(), "1");

        let _ = fs::remove_file(&attempts);
        fs::write(&mode_file, "403_once").unwrap();
        let ok_path = pipeline
            .editor_source_section(
                "https://example.test/vod",
                dir.path(),
                (65.15, 75.15),
                Duration::from_secs(20),
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(ok_path.is_file());
        assert_eq!(fs::read_to_string(&attempts).unwrap().trim(), "2");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn editor_source_authoritative_eof_rejects_short_8818s_vod_and_sanitizes_errors() {
        use std::os::unix::fs::PermissionsExt;

        assert_eq!(
            verify_editor_source_duration(65.15, 965.15, 251.866_666, Some(8818.233)),
            Err(EditorSourceErrorKind::Truncated)
        );
        assert_eq!(
            verify_editor_source_duration(65.15, 965.15, 251.866_666, None),
            Err(EditorSourceErrorKind::Truncated)
        );
        assert_eq!(
            verify_editor_source_duration(65.15, 965.15, 900.0, Some(8818.233)),
            Ok(false)
        );
        assert_eq!(
            verify_editor_source_duration(65.15, 965.15, 251.866_666, Some(317.0)),
            Ok(true)
        );

        let dir = tempfile::tempdir().unwrap();
        let ytdlp = dir.path().join("yt-dlp");
        let ffmpeg = dir.path().join("ffmpeg");
        let ffprobe = dir.path().join("ffprobe");
        let vod_dur_file = dir.path().join("vod_dur.txt");
        fs::write(&vod_dur_file, "8818.233").unwrap();
        fs::write(
            &ytdlp,
            format!(
                r#"#!/bin/sh
dur=$(cat "{}")
for arg in "$@"; do
  if [ "$arg" = "-j" ]; then
    printf '%s\n' "{{\"duration\":$dur,\"requested_formats\":[{{\"url\":\"https://cdn.test/v?sig=SECRET_URL\",\"protocol\":\"https\"}}]}}"
    exit 0
  fi
done
out=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then out="$2"; shift; fi
  shift
done
printf 'partial-mp4' > "${{out%.*}}.mp4"
"#,
                vod_dur_file.display()
            ),
        )
        .unwrap();
        fs::write(
            &ffmpeg,
            r#"#!/bin/sh
echo "https://googlevideo.com/videoplayback?sig=SECRET_FFMPEG --cookies /tmp/secret_cookies.txt" >&2
for last do :; done
printf 'partial-mp4' > "$last"
"#,
        )
        .unwrap();
        fs::write(
            &ffprobe,
            r#"#!/bin/sh
case "$*" in
  *v:0*stream=start_time*) echo '0.000';;
  *a:0*stream=start_time*) echo '0.000';;
  *) printf '%s\n' '{"streams":[{"codec_type":"video","codec_name":"h264","pix_fmt":"yuv420p","width":640,"height":360,"r_frame_rate":"30/1","duration":"251.866666"},{"codec_type":"audio","codec_name":"aac","duration":"251.866666"}],"format":{"duration":"251.866666"}}';;
esac
"#,
        )
        .unwrap();
        for bin in [&ytdlp, &ffmpeg, &ffprobe] {
            fs::set_permissions(bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let pipeline = Pipeline::new(PipelineConfig::new(
            ToolPaths {
                ytdlp,
                ffprobe,
                ffmpeg,
            },
            dir.path(),
        ));
        let req = EditorSourceRequest {
            url: "https://youtube.com/watch?v=long8818".into(),
            start_sec: 65.15,
            end_sec: 965.15,
            segments: None,
            editor_source_cache_scope: None,
            out_path: "staged/out.mp4".into(),
        };
        fs::create_dir_all(dir.path().join("staged")).unwrap();
        let err = pipeline
            .run_editor_source(&req, &CancellationToken::new())
            .await
            .unwrap_err();
        let msg = err.to_string();
        assert!(!msg.contains("SECRET_URL"), "{msg}");
        assert!(!msg.contains("SECRET_FFMPEG"), "{msg}");
        assert!(!msg.contains("secret_cookies"), "{msg}");
        let typed = err.downcast_ref::<EditorSourceError>().unwrap();
        assert_eq!(typed.kind, EditorSourceErrorKind::Truncated);
        assert_eq!(typed.source_duration_sec, Some(8818.233));
        assert!(!dir.path().join("staged/out.mp4").exists());

        fs::write(&vod_dur_file, "317.0").unwrap();
        let eof_res = pipeline
            .run_editor_source(&req, &CancellationToken::new())
            .await
            .unwrap();
        assert!(eof_res.reached_eof);
        assert!((eof_res.duration_sec - 251.866_666).abs() < 0.01);
        assert!(dir.path().join("staged/out.mp4").is_file());
    }

    #[tokio::test]
    async fn layered_free_crop_ffmpeg_renders_exact_frames_audio_zorder_and_ratios() {
        let dir = tempfile::tempdir().unwrap();
        let Ok(tools) = ToolPaths::for_merge(dir.path()) else {
            return;
        };
        let src = dir.path().join("quad.mp4");
        // 4-quadrant 320x180 synthetic video (TL=red, TR=lime, BL=blue, BR=yellow), 15 frames @ 30fps + sine audio.
        let status = std::process::Command::new(&tools.ffmpeg)
            .args([
                "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "color=c=red:s=160x90:r=30:d=0.5",
                "-f", "lavfi", "-i", "color=c=lime:s=160x90:r=30:d=0.5",
                "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=30:d=0.5",
                "-f", "lavfi", "-i", "color=c=yellow:s=160x90:r=30:d=0.5",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=0.5",
                "-filter_complex", "[0:v][1:v]hstack=inputs=2[top];[2:v][3:v]hstack=inputs=2[bot];[top][bot]vstack=inputs=2,format=yuv420p[v]",
                "-map", "[v]", "-map", "4:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
            ])
            .arg(&src)
            .status()
            .unwrap();
        assert!(status.success());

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

        // Two overlapping layers (bottom=red TL in top half, top=lime TR overlapping bottom-right of top half) + black matte gap in bottom half
        let overlap_layers = vec![
            FreeCropLayer {
                x: 0.0,
                y: 0.0,
                width: 0.5,
                height: 0.5,
                out_x: 0.0,
                out_y: 0.0,
                out_width: 1.0,
                out_height: 0.5,
            },
            FreeCropLayer {
                x: 0.5,
                y: 0.0,
                width: 0.5,
                height: 0.5,
                out_x: 0.5,
                out_y: 0.0,
                out_width: 0.5,
                out_height: 0.5,
            },
        ];
        for (w, h, tag) in [
            (1080, 1920, "9_16"),
            (1080, 1080, "1_1"),
            (1920, 1080, "16_9"),
        ] {
            let out_path = dir.path().join(format!("out_{tag}.mp4"));
            let graph =
                layered_free_crop_graph("[0:v]", &overlap_layers, w, h, "[out]", "t_").join(";");
            let st = std::process::Command::new(&tools.ffmpeg)
                .args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
                .arg(&src)
                .args([
                    "-filter_complex",
                    &graph,
                    "-map",
                    "[out]",
                    "-map",
                    "0:a",
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:a",
                    "copy",
                ])
                .arg(&out_path)
                .status()
                .unwrap();
            assert!(st.success(), "ffmpeg failed for {tag}");
            let info = tools::probe_media(&tools.ffprobe, &out_path).await.unwrap();
            assert_eq!((info.width, info.height), (w, h));
            assert!(info.has_audio, "audio must be preserved for {tag}");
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
                ])
                .arg(&out_path)
                .output()
                .unwrap();
            let frames: u64 = String::from_utf8_lossy(&probe_frames.stdout)
                .trim()
                .parse()
                .unwrap();
            assert_eq!(frames, 15, "exact frame count for {tag}");

            // Verify z-order overlap (layer 1 lime wins on right side), layer 0 red on left, black matte gap in bottom half
            let p0 = compute_free_crop_layer_placement(&overlap_layers[0], 320, 180, w, h);
            let p1 = compute_free_crop_layer_placement(&overlap_layers[1], 320, 180, w, h);
            let red_px = sample_rgb(
                &out_path,
                p0.draw.x + p0.draw.width / 4,
                p0.draw.y + p0.draw.height / 2,
            );
            let lime_px = sample_rgb(
                &out_path,
                p1.draw.x + p1.draw.width / 2,
                p1.draw.y + p1.draw.height / 2,
            );
            let black_px = sample_rgb(&out_path, w / 2, h - 20);
            assert!(
                red_px.0 > 180 && red_px.1 < 60,
                "expected red layer 0 in {tag}: {red_px:?}"
            );
            assert!(
                lime_px.1 > 180 && lime_px.0 < 60,
                "expected lime layer 1 over layer 0 in {tag}: {lime_px:?}"
            );
            assert!(
                black_px.0 < 25 && black_px.1 < 25 && black_px.2 < 25,
                "expected black matte gap in {tag}: {black_px:?}"
            );
        }

        // 4 layers (one per quadrant) in 1080x1080
        let four_layers = vec![
            FreeCropLayer {
                x: 0.0,
                y: 0.0,
                width: 0.5,
                height: 0.5,
                out_x: 0.0,
                out_y: 0.0,
                out_width: 0.5,
                out_height: 0.5,
            },
            FreeCropLayer {
                x: 0.5,
                y: 0.0,
                width: 0.5,
                height: 0.5,
                out_x: 0.5,
                out_y: 0.0,
                out_width: 0.5,
                out_height: 0.5,
            },
            FreeCropLayer {
                x: 0.0,
                y: 0.5,
                width: 0.5,
                height: 0.5,
                out_x: 0.0,
                out_y: 0.5,
                out_width: 0.5,
                out_height: 0.5,
            },
            FreeCropLayer {
                x: 0.5,
                y: 0.5,
                width: 0.5,
                height: 0.5,
                out_x: 0.5,
                out_y: 0.5,
                out_width: 0.5,
                out_height: 0.5,
            },
        ];
        let out4 = dir.path().join("out_4layers.mp4");
        let graph4 =
            layered_free_crop_graph("[0:v]", &four_layers, 1080, 1080, "[out]", "q4_").join(";");
        let st4 = std::process::Command::new(&tools.ffmpeg)
            .args(["-y", "-hide_banner", "-loglevel", "error", "-i"])
            .arg(&src)
            .args([
                "-filter_complex",
                &graph4,
                "-map",
                "[out]",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(&out4)
            .status()
            .unwrap();
        assert!(st4.success());
        let p_br = compute_free_crop_layer_placement(&four_layers[3], 320, 180, 1080, 1080);
        let yellow_px = sample_rgb(
            &out4,
            p_br.draw.x + p_br.draw.width / 2,
            p_br.draw.y + p_br.draw.height / 2,
        );
        assert!(
            yellow_px.0 > 180 && yellow_px.1 > 180 && yellow_px.2 < 60,
            "expected yellow 4th layer: {yellow_px:?}"
        );
    }

    #[test]
    fn layered_free_crop_graph_preserves_f64_roundtrip_and_canonical_display_dims() {
        let layer = FreeCropLayer {
            x: 0.104687499999,
            y: 0.12,
            width: 0.08,
            height: 0.28,
            out_x: 0.0,
            out_y: 0.0,
            out_width: 1.0,
            out_height: 1.0,
        };
        let graph = layered_free_crop_graph("[0:v]", &[layer], 1080, 1920, "[out]", "rt_").join(";");
        assert!(
            graph.contains("0.104687499999*iw/2+0.5"),
            "expected full f64 round-trip precision in FFmpeg graph: {graph}"
        );
        let p = compute_free_crop_layer_placement(&layer, 1920, 1080, 1080, 1920);
        assert_eq!(p.source.x, 200);
        // Canonical display dimensions account for SAR and 90-degree rotation.
        assert_eq!(tools::canonical_display_dimensions(1920, 1080, 1.0, 1.0, 90), (1080, 1920));
        assert_eq!(tools::canonical_display_dimensions(1440, 1080, 4.0, 3.0, 0), (1920, 1080));
        assert_eq!(tools::canonical_display_dimensions(1921, 1081, 1.0, 1.0, 0), (1920, 1080));
    }

    #[tokio::test]
    async fn editor_preview_downscale_preserves_pre_encode_source_display_dimensions() {
        let dir = tempfile::tempdir().unwrap();
        let Ok(tools_paths) = ToolPaths::for_merge(dir.path()) else {
            return;
        };
        let src = dir.path().join("source_1080p.mp4");
        let status = std::process::Command::new(&tools_paths.ffmpeg)
            .args([
                "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "color=c=black:s=1920x1080:r=30:d=0.5",
                "-c:v", "libx264", "-pix_fmt", "yuv420p",
            ])
            .arg(&src)
            .status()
            .unwrap();
        assert!(status.success());
        let cancel = CancellationToken::new();
        let pre = tools::probe_media_cancel(&tools_paths.ffprobe, &src, &cancel)
            .await
            .unwrap();
        assert_eq!((pre.display_width, pre.display_height), (1920, 1080));
        let proxy = dir.path().join("proxy_720p.mp4");
        let pipe = Pipeline::new(PipelineConfig::new(tools_paths, dir.path()));
        let encoded = pipe
            .encode_local_preview(&src, 0.0, 0.5, &proxy, Duration::from_secs(30), &cancel)
            .await
            .unwrap();
        assert_eq!((encoded.width, encoded.height), (1280, 720));
        let result = EditorSourceResult {
            file: "proxy_720p.mp4".into(),
            duration_sec: encoded.duration,
            width: encoded.width,
            height: encoded.height,
            source_display_width: Some(pre.display_width),
            source_display_height: Some(pre.display_height),
            source_display_pre_encode: true,
            reached_eof: true,
            proxy_segments: None,
        };
        assert_eq!(result.width, 1280);
        assert_eq!(result.height, 720);
        assert_eq!(result.source_display_width, Some(1920));
        assert_eq!(result.source_display_height, Some(1080));
        assert!(result.source_display_pre_encode);

        // Warm segment seed preserves verified 1920x1080 source display dims even though stored file is 1280x720.
        persist_single_editor_cache_seed(
            dir.path(),
            "https://example.com/vod",
            0.0,
            0.5,
            &proxy,
            encoded.duration,
            true,
            Some("workspace:test"),
            Some((pre.display_width, pre.display_height)),
        )
        .unwrap();
        let seeds = editor_source_cache::find_verified_entries(
            dir.path(),
            "https://example.com/vod",
            None,
            Some("workspace:test"),
        );
        assert_eq!(seeds.len(), 1);
        assert!(seeds[0].source_display_pre_encode);
        assert_eq!(seeds[0].source_display_width, Some(1920));
        assert_eq!(seeds[0].source_display_height, Some(1080));

        // Anamorphic 1440x1080 SAR 4:3 input resolves to canonical square-pixel 1920x1080 via ffprobe.
        let anamorphic = dir.path().join("anamorphic_1440x1080.mp4");
        let st_sar = std::process::Command::new(&pipe.config.tools.ffmpeg)
            .args([
                "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "color=c=black:s=1440x1080:r=30:d=0.5,setsar=4/3",
                "-c:v", "libx264", "-pix_fmt", "yuv420p",
            ])
            .arg(&anamorphic)
            .status()
            .unwrap();
        assert!(st_sar.success());
        let sar_info = tools::probe_media_cancel(&pipe.config.tools.ffprobe, &anamorphic, &cancel)
            .await
            .unwrap();
        assert_eq!((sar_info.width, sar_info.height), (1440, 1080));
        assert_eq!((sar_info.display_width, sar_info.display_height), (1920, 1080));

        // Referer-gated HTTP stream: ffprobe without headers gets 403; with sanitized Referer succeeds -> 1920x1080.
        let payload = std::sync::Arc::new(std::fs::read(&anamorphic).unwrap());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_payload = payload.clone();
        let server = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            for _ in 0..8 {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let data = srv_payload.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let has_referer = req
                        .lines()
                        .any(|l| l.to_ascii_lowercase().starts_with("referer: https://allowed.example/"));
                    if !has_referer {
                        let _ = sock.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                        return;
                    }
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        data.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(&data).await;
                });
            }
        });
        let gated_url = format!("http://{addr}/video.mp4");
        let ytdlp_gated = serde_json::json!({
            "url": gated_url,
            "protocol": "http",
            "width": 1440,
            "height": 1080,
            "http_headers": { "Referer": "https://allowed.example/" }
        });
        let (sel_url, sel_headers) =
            select_render_quality_video_stream(&ytdlp_gated, std::slice::from_ref(&ytdlp_gated))
                .unwrap();
        assert!(sel_headers.as_deref().is_some_and(|h| h.contains("Referer: https://allowed.example/")));
        assert!(tools::probe_media_with_headers(&pipe.config.tools.ffprobe, Path::new(sel_url), None, &cancel).await.is_err());
        let gated_dims = pipe
            .probe_remote_source_display_dimensions(
                &ytdlp_gated,
                std::slice::from_ref(&ytdlp_gated),
                &cancel,
            )
            .await;
        assert_eq!(gated_dims, Some((1920, 1080)));
        // When remote ffprobe fails (e.g. 403), yt-dlp's auto-synthesized aspect_ratio: 1.33
        // must never be promoted to verified source display dimensions.
        let ytdlp_failing_with_ar = serde_json::json!({
            "url": gated_url,
            "protocol": "http",
            "width": 1440,
            "height": 1080,
            "aspect_ratio": 1.33,
            "formats": [
                {
                    "url": gated_url,
                    "protocol": "http",
                    "vcodec": "avc1",
                    "width": 1440,
                    "height": 1080,
                    "aspect_ratio": 1.33
                }
            ]
        });
        let unverified_dims = pipe
            .probe_remote_source_display_dimensions(
                &ytdlp_failing_with_ar,
                std::slice::from_ref(&ytdlp_failing_with_ar),
                &cancel,
            )
            .await;
        assert_eq!(unverified_dims, None);
        server.abort();
    }
}
