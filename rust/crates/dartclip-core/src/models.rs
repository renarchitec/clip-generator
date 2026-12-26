use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MediaSourceKind {
    #[default]
    Url,
    Upload,
    Clip,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MediaType {
    #[default]
    Video,
    Image,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookTemplate {
    #[default]
    Editorial,
    BoldBox,
    PaperCut,
    NeonPulse,
    Breaking,
    ComicPop,
    GoldLuxe,
    TapeSlam,
    SignalGlitch,
    MarkerSwipe,
    NoteCard,
    StaggerBlock,
    PosterStamp,
    StickyPad,
    ReplyBubble,
    RetroPopup,
    ReceiptTicket,
    HazardTag,
    HeadlinePress,
    PriceTag,
    SocialPost,
    TicketStub,
    DossierTab,
    SearchBar,
    DmStack,
    ParcelLabel,
    RedactedDoc,
    CassetteLabel,
    DropSticker,
}

impl HookTemplate {
    pub const ALL: [Self; 29] = [
        Self::Editorial,
        Self::BoldBox,
        Self::PaperCut,
        Self::NeonPulse,
        Self::Breaking,
        Self::ComicPop,
        Self::GoldLuxe,
        Self::TapeSlam,
        Self::SignalGlitch,
        Self::MarkerSwipe,
        Self::NoteCard,
        Self::StaggerBlock,
        Self::PosterStamp,
        Self::StickyPad,
        Self::ReplyBubble,
        Self::RetroPopup,
        Self::ReceiptTicket,
        Self::HazardTag,
        Self::HeadlinePress,
        Self::PriceTag,
        Self::SocialPost,
        Self::TicketStub,
        Self::DossierTab,
        Self::SearchBar,
        Self::DmStack,
        Self::ParcelLabel,
        Self::RedactedDoc,
        Self::CassetteLabel,
        Self::DropSticker,
    ];

    pub fn from_value(value: &Value) -> Self {
        value
            .as_str()
            .and_then(|s| serde_json::from_value(Value::String(s.trim().to_ascii_lowercase())).ok())
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookMotionPreset {
    #[default]
    None,
    Fade,
    Zoom,
    Slide,
}

impl HookMotionPreset {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Fade => "fade",
            Self::Zoom => "zoom",
            Self::Slide => "slide",
        }
    }

    fn parse(value: &Value) -> Self {
        match value
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "fade" => Self::Fade,
            "zoom" => Self::Zoom,
            "slide" => Self::Slide,
            _ => Self::None,
        }
    }
}

/// Entrance and exit presets for the hook text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookMotion {
    pub entrance: HookMotionPreset,
    pub exit: HookMotionPreset,
}

impl Default for HookMotion {
    fn default() -> Self {
        Self {
            entrance: HookMotionPreset::None,
            exit: HookMotionPreset::None,
        }
    }
}

impl HookMotion {
    pub fn is_none(self) -> bool {
        self.entrance == HookMotionPreset::None && self.exit == HookMotionPreset::None
    }

    pub fn from_value(value: &Value) -> Self {
        let Some(obj) = value.as_object() else {
            return Self::default();
        };
        Self {
            entrance: HookMotionPreset::parse(obj.get("entrance").unwrap_or(&Value::Null)),
            exit: HookMotionPreset::parse(obj.get("exit").unwrap_or(&Value::Null)),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookDisplayMode {
    LiveOverlay,
    #[default]
    IntroCard,
}

impl HookDisplayMode {
    pub fn from_value(value: &Value) -> Option<Self> {
        match value.as_str()? {
            "live_overlay" => Some(Self::LiveOverlay),
            "intro_card" => Some(Self::IntroCard),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookOverlayPosition {
    #[default]
    Top,
    Middle,
    Bottom,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum HookOverlayDuration {
    Seconds(f64),
    FullClip,
}

impl Serialize for HookOverlayDuration {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match *self {
            Self::Seconds(seconds) => serializer.serialize_f64(seconds),
            Self::FullClip => serializer.serialize_str("full_clip"),
        }
    }
}

impl Default for HookOverlayDuration {
    fn default() -> Self {
        Self::Seconds(3.2)
    }
}

impl HookOverlayDuration {
    pub fn from_value(value: &Value) -> Option<Self> {
        match value {
            Value::String(s) if s == "full_clip" => Some(Self::FullClip),
            Value::Number(n) => match n.as_f64()? {
                2.5 => Some(Self::Seconds(2.5)),
                3.2 => Some(Self::Seconds(3.2)),
                4.0 => Some(Self::Seconds(4.0)),
                _ => None,
            },
            _ => None,
        }
    }
}

impl<'de> Deserialize<'de> for HookOverlayDuration {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::from_value(&Value::deserialize(deserializer)?)
            .ok_or_else(|| serde::de::Error::custom("invalid hook overlay duration"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MicroPromptPreset {
    Debate,
    Rating,
    Sides,
    Follow,
}

impl MicroPromptPreset {
    fn default_text(self, english: bool) -> &'static str {
        match (self, english) {
            (Self::Debate, false) => "Skill atau Luck? Komen ↓",
            (Self::Debate, true) => "Skill or luck? Comment ↓",
            (Self::Rating, false) => "Rate momen ini 1–10 ↓",
            (Self::Rating, true) => "Rate this play 1–10 ↓",
            (Self::Sides, false) => "Setuju atau nggak? ↓",
            (Self::Sides, true) => "Agree or disagree? ↓",
            (Self::Follow, false) => "Klip {{niche}} harian → Follow {{handle}}",
            (Self::Follow, true) => "Daily {{niche}} clips → Follow {{handle}}",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MicroPromptBadge {
    pub preset_id: MicroPromptPreset,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default)]
    pub enabled: bool,
}

impl MicroPromptBadge {
    pub fn from_value(value: &Value) -> Option<Self> {
        Some(Self {
            preset_id: serde_json::from_value(first(value, &["presetId", "preset_id"]).clone())
                .ok()?,
            text: single_line(&value["text"], 160),
            enabled: value["enabled"].as_bool().unwrap_or(false),
        })
    }

    pub fn from_payload(value: &Value) -> Option<Self> {
        Self::from_value(first(
            value,
            &["microPrompt", "microPromptBadge", "micro_prompt_badge"],
        ))
    }

    pub fn resolve_text(
        &self,
        language: &str,
        context: Option<&WorkspaceCaptionContext>,
    ) -> String {
        let english = language == "en";
        let niche = context.and_then(|context| context.niche.as_deref());
        let handle = context.and_then(|context| context.channel_handle.as_deref());
        let template = self
            .text
            .as_deref()
            .unwrap_or_else(|| self.preset_id.default_text(english));
        let resolved = template
            .replace(
                " {{niche}}",
                &niche.map(|value| format!(" {value}")).unwrap_or_default(),
            )
            .replace(
                " {{handle}}",
                &handle.map(|value| format!(" {value}")).unwrap_or_default(),
            )
            .replace("{{niche}}", niche.unwrap_or_default())
            .replace("{{handle}}", handle.unwrap_or_default());
        cut(resolved.trim(), 160)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PrimaryMediaSource {
    pub kind: MediaSourceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SplitScreenRatio {
    #[default]
    #[serde(rename = "50:50")]
    FiftyFifty,
    #[serde(rename = "40:60")]
    FortySixty,
    #[serde(rename = "60:40")]
    SixtyForty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SplitPanelFit {
    #[default]
    Cover,
    #[serde(rename = "contain_blur")]
    ContainBlur,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SplitMatchMode {
    #[default]
    Auto,
    Sequential,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SplitScreenClipSource {
    pub id: String,
    pub kind: MediaSourceKind,
    pub media_type: MediaType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moment_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<f64>,
}

impl SplitScreenClipSource {
    pub fn is_image(&self) -> bool {
        if self.media_type == MediaType::Image {
            return true;
        }
        self.file_path.as_deref().is_some_and(is_image_filename)
    }
}

pub fn is_image_filename(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SplitScreenSegment {
    pub at_start: f64,
    pub at_end: f64,
    pub clip_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_start_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_end_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaCutSegment {
    pub start_sec: f64,
    pub end_sec: f64,
}

impl MediaCutSegment {
    pub fn canonicalize_list(cuts: &[Self], duration: Option<f64>) -> Option<Vec<Self>> {
        if !(1..=30).contains(&cuts.len()) {
            return None;
        }
        let mut out: Vec<Self> = Vec::with_capacity(cuts.len());
        for (i, cut) in cuts.iter().enumerate() {
            if !cut.start_sec.is_finite()
                || !cut.end_sec.is_finite()
                || cut.start_sec < 0.
                || cut.end_sec - cut.start_sec < 0.2 - 1e-9
                || (i > 0 && cut.start_sec < out[i - 1].end_sec - 0.001)
                || duration.is_some_and(|duration| cut.end_sec > duration + 0.001)
            {
                return None;
            }
            let start_sec = if i == 0 {
                cut.start_sec
            } else {
                cut.start_sec.max(out[i - 1].end_sec)
            };
            if cut.end_sec - start_sec < 0.2 - 1e-9 || Self::frames(start_sec, cut.end_sec) < 6 {
                return None;
            }
            out.push(Self {
                start_sec,
                end_sec: cut.end_sec,
            });
        }
        Some(out)
    }

    pub fn valid_for(cuts: &[Self], duration: Option<f64>) -> bool {
        Self::canonicalize_list(cuts, duration).is_some()
    }

    pub fn frames(start: f64, end: f64) -> u64 {
        ((end - start) * 30. + 0.5).floor().max(1.) as u64
    }

    pub fn effective_cuts(start: f64, end: f64, cuts: Option<&[Self]>) -> Vec<Self> {
        cuts.filter(|c| !c.is_empty()).map_or_else(
            || {
                vec![Self {
                    start_sec: start,
                    end_sec: end,
                }]
            },
            <[Self]>::to_vec,
        )
    }

    pub fn total_frames(start: f64, end: f64, cuts: Option<&[Self]>) -> u64 {
        Self::effective_cuts(start, end, cuts)
            .into_iter()
            .map(|cut| Self::frames(cut.start_sec, cut.end_sec))
            .sum()
    }

    pub fn stitched_duration(cuts: &[Self]) -> f64 {
        cuts.iter()
            .map(|cut| Self::frames(cut.start_sec, cut.end_sec))
            .sum::<u64>() as f64
            / 30.
    }

    pub fn cluster_editor_source_segments(cuts: &[Self]) -> Vec<Self> {
        Self::cluster_with_limits(
            cuts,
            EDITOR_SOURCE_CLUSTER_GAP_SEC,
            EDITOR_SOURCE_SINGLE_WINDOW_MAX_SEC,
        )
    }

    pub fn cluster_with_limits(cuts: &[Self], max_gap_sec: f64, max_window_sec: f64) -> Vec<Self> {
        let mut valid: Vec<Self> = cuts
            .iter()
            .copied()
            .filter(|cut| {
                cut.start_sec.is_finite()
                    && cut.end_sec.is_finite()
                    && cut.start_sec >= 0.
                    && cut.end_sec > cut.start_sec
            })
            .map(|cut| Self {
                start_sec: round_editor_ms(cut.start_sec),
                end_sec: round_editor_ms(cut.end_sec),
            })
            .collect();
        valid.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec));
        let mut clusters: Vec<Self> = Vec::with_capacity(valid.len());
        for cut in valid {
            match clusters.last_mut() {
                Some(last) => {
                    let merged_end = last.end_sec.max(cut.end_sec);
                    if cut.start_sec - last.end_sec <= max_gap_sec
                        && merged_end - last.start_sec <= max_window_sec
                    {
                        last.end_sec = merged_end;
                    } else {
                        clusters.push(cut);
                    }
                }
                None => clusters.push(cut),
            }
        }
        clusters
    }
}

pub const EDITOR_SOURCE_CLUSTER_GAP_SEC: f64 = 15.0;
pub const EDITOR_SOURCE_SINGLE_WINDOW_MAX_SEC: f64 = 900.0;

pub fn round_editor_ms(sec: f64) -> f64 {
    let rounded = (sec * 1000.).round() / 1000.;
    if rounded == 0. {
        0.
    } else {
        rounded
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditorSourceSegmentMap {
    pub source_start_sec: f64,
    pub source_end_sec: f64,
    pub proxy_start_sec: f64,
    pub proxy_end_sec: f64,
}

impl EditorSourceSegmentMap {
    pub fn build_list(segments: &[MediaCutSegment]) -> Vec<Self> {
        let mut out = Vec::with_capacity(segments.len());
        let mut cursor_frames = 0u64;
        for seg in segments {
            let frames = MediaCutSegment::frames(seg.start_sec, seg.end_sec);
            let proxy_start_sec = ((cursor_frames as f64 / 30.) * 1_000_000.).round() / 1_000_000.;
            cursor_frames += frames;
            let proxy_end_sec = ((cursor_frames as f64 / 30.) * 1_000_000.).round() / 1_000_000.;
            out.push(Self {
                source_start_sec: round_editor_ms(seg.start_sec),
                source_end_sec: round_editor_ms(seg.end_sec),
                proxy_start_sec,
                proxy_end_sec,
            });
        }
        out
    }

    pub fn valid_list(list: &[Self]) -> bool {
        (1..=30).contains(&list.len())
            && list.iter().enumerate().all(|(i, seg)| {
                seg.source_start_sec.is_finite()
                    && seg.source_end_sec.is_finite()
                    && seg.proxy_start_sec.is_finite()
                    && seg.proxy_end_sec.is_finite()
                    && seg.source_start_sec >= 0.
                    && seg.source_end_sec > seg.source_start_sec
                    && seg.proxy_start_sec >= 0.
                    && seg.proxy_end_sec > seg.proxy_start_sec
                    && (i == 0
                        || (seg.source_start_sec >= list[i - 1].source_end_sec - 0.001
                            && seg.proxy_start_sec >= list[i - 1].proxy_end_sec - 0.001))
            })
    }

    pub fn covers_cuts(list: &[Self], cuts: &[MediaCutSegment], eps_sec: f64) -> bool {
        !cuts.is_empty()
            && Self::valid_list(list)
            && cuts.iter().all(|req| {
                list.iter().any(|cov| {
                    cov.source_start_sec <= req.start_sec + eps_sec
                        && cov.source_end_sec >= req.end_sec - eps_sec
                })
            })
    }

    pub fn map_cut_to_proxy(
        list: &[Self],
        cut: MediaCutSegment,
        eps_sec: f64,
    ) -> Option<(f64, f64)> {
        let cov = list.iter().find(|cov| {
            cov.source_start_sec <= cut.start_sec + eps_sec
                && cov.source_end_sec >= cut.end_sec - eps_sec
        })?;
        let proxy_span = (cov.proxy_end_sec - cov.proxy_start_sec).max(0.);
        let local_offset = (cut.start_sec - cov.source_start_sec)
            .max(0.)
            .min(proxy_span);
        let proxy_start = cov.proxy_start_sec + local_offset;
        let requested_span = (cut.end_sec - cut.start_sec).max(0.001);
        Some((proxy_start, requested_span))
    }

    pub fn map_source_to_proxy(list: &[Self], source_sec: f64) -> f64 {
        let Some(first) = list.first() else {
            return source_sec.max(0.);
        };
        if source_sec <= first.source_start_sec {
            return first.proxy_start_sec.max(0.);
        }
        for (i, seg) in list.iter().enumerate() {
            let is_last = i + 1 == list.len();
            if source_sec < seg.source_start_sec {
                return seg.proxy_start_sec.max(0.);
            }
            if if is_last {
                source_sec <= seg.source_end_sec
            } else {
                source_sec < seg.source_end_sec
            } {
                let proxy_span = (seg.proxy_end_sec - seg.proxy_start_sec).max(0.);
                let local = (source_sec - seg.source_start_sec).clamp(0., proxy_span);
                return (seg.proxy_start_sec + local).max(0.);
            }
        }
        list.last().map_or(0., |last| last.proxy_end_sec.max(0.))
    }
}

pub fn valid_editor_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MotionPreset {
    ZoomIn,
    ZoomOut,
    PunchIn,
    PanLeft,
    PanRight,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MotionEasing {
    Linear,
    EaseInOut,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MotionSegment {
    pub id: String,
    pub start_sec: f64,
    pub end_sec: f64,
    pub preset: MotionPreset,
    pub intensity: f64,
    pub easing: MotionEasing,
}

impl MotionSegment {
    pub fn frame_bounds(&self) -> Option<(u64, u64)> {
        if !self.start_sec.is_finite()
            || !self.end_sec.is_finite()
            || self.start_sec < 0.
            || self.end_sec <= self.start_sec
        {
            return None;
        }
        let raw_a = self.start_sec * 30.;
        let raw_b = self.end_sec * 30.;
        let a = raw_a.round();
        let b = raw_b.round();
        if (raw_a - a).abs() > 1e-6 || (raw_b - b).abs() > 1e-6 || a < 0. || b <= a {
            return None;
        }
        Some((a as u64, b as u64))
    }

    pub fn validate_list(segments: &[Self], total_frames: u64) -> Result<()> {
        if segments.len() > 30 {
            bail!("motionSegments exceeds maximum of 30 items");
        }
        let mut seen_ids = HashSet::with_capacity(segments.len());
        let mut prev_end = 0_u64;
        for (i, seg) in segments.iter().enumerate() {
            if !valid_editor_id(&seg.id) || !seen_ids.insert(seg.id.as_str()) {
                bail!("invalid or duplicate motionSegments[{i}].id");
            }
            let Some((a, b)) = seg.frame_bounds() else {
                bail!("motionSegments[{i}] must align to the 30 fps frame grid");
            };
            if b - a < 6 || b > total_frames || (i > 0 && a < prev_end) {
                bail!("motionSegments[{i}] out of bounds, below 6 frames, or overlapping");
            }
            if !seg.intensity.is_finite() || !(0.05..=0.35).contains(&seg.intensity) {
                bail!("motionSegments[{i}].intensity must be within [0.05, 0.35]");
            }
            prev_end = b;
        }
        Ok(())
    }

    pub fn reflow(
        segments: &[Self],
        old_cuts: &[MediaCutSegment],
        new_cuts: &[MediaCutSegment],
    ) -> Vec<Self> {
        if segments.is_empty() || old_cuts.is_empty() || new_cuts.is_empty() {
            return vec![];
        }
        let mut old_bounds = Vec::with_capacity(old_cuts.len());
        let mut old_cursor = 0_u64;
        for cut in old_cuts {
            let frames = MediaCutSegment::frames(cut.start_sec, cut.end_sec);
            old_bounds.push((old_cursor, old_cursor + frames, cut.start_sec));
            old_cursor += frames;
        }
        let mut new_bounds = Vec::with_capacity(new_cuts.len());
        let mut new_cursor = 0_u64;
        for cut in new_cuts {
            let frames = MediaCutSegment::frames(cut.start_sec, cut.end_sec);
            new_bounds.push((
                new_cursor,
                frames,
                cut.start_sec,
                cut.start_sec + frames as f64 / 30.,
            ));
            new_cursor += frames;
        }
        let mut result = Vec::new();
        for seg in segments {
            let Some((a, b)) = seg.frame_bounds() else {
                continue;
            };
            let mut slices: Vec<(u64, u64)> = Vec::new();
            for &(old_start, old_end, old_src_start) in &old_bounds {
                let ia = a.max(old_start);
                let ib = b.min(old_end);
                if ib <= ia {
                    continue;
                }
                let src_a = old_src_start + (ia - old_start) as f64 / 30.;
                let src_b = old_src_start + (ib - old_start) as f64 / 30.;
                for &(new_out_start, new_frames, new_src_start, new_src_end) in &new_bounds {
                    let sa = src_a.max(new_src_start);
                    let sb = src_b.min(new_src_end);
                    if sb <= sa + 1e-6 {
                        continue;
                    }
                    let local_a =
                        (((sa - new_src_start) * 30.).round().max(0.) as u64).min(new_frames);
                    let local_b = (((sb - new_src_start) * 30.).round().max(0.) as u64)
                        .clamp(local_a, new_frames);
                    if local_b <= local_a {
                        continue;
                    }
                    let out_a = new_out_start + local_a;
                    let out_b = new_out_start + local_b;
                    if let Some(prev) = slices.last_mut().filter(|prev| prev.1 == out_a) {
                        prev.1 = out_b;
                    } else {
                        slices.push((out_a, out_b));
                    }
                }
            }
            let multi = slices.len() > 1;
            let mut part = 0_usize;
            for (out_a, out_b) in slices {
                if out_b - out_a < 6 {
                    continue;
                }
                part += 1;
                let suffix = if multi {
                    format!("_{part}")
                } else {
                    String::new()
                };
                let keep_len = 64_usize.saturating_sub(suffix.len()).min(seg.id.len());
                result.push(Self {
                    id: format!("{}{suffix}", &seg.id[..keep_len]),
                    start_sec: out_a as f64 / 30.,
                    end_sec: out_b as f64 / 30.,
                    preset: seg.preset,
                    intensity: seg.intensity,
                    easing: seg.easing,
                });
                if result.len() >= 30 {
                    return result;
                }
            }
        }
        result
    }
}

pub const EDITOR_MIN_SEGMENT_FRAMES: u64 = 6;
pub const EDITOR_MAX_PREP_RANGES: usize = 30;
pub const EDITOR_MAX_PREP_SPAN_SEC: f64 = 1800.0;
pub const EDITOR_CAPTION_SOURCE_VERSION: u8 = 1;
pub const EDITOR_CAPTION_SOURCE_MAX_RANGES: usize = 256;
pub const EDITOR_CAPTION_SOURCE_MAX_CUES: usize = 3000;
pub const EDITOR_CAPTION_SOURCE_MAX_WORDS: usize = 16000;
pub const EDITOR_CAPTION_SOURCE_MAX_BYTES: usize = 1024 * 1024;
pub const EDITOR_CAPTION_EDIT_MAX: usize = 500;
pub const EDITOR_CAPTION_TEXT_MAX_SCALARS: usize = 240;
pub const EDITOR_CAPTION_WORD_MAX_SCALARS: usize = 120;

pub fn normalize_editor_caption_text(raw: &str) -> Option<String> {
    if raw
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
    {
        return None;
    }
    let clean = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let len = clean.chars().count();
    (1..=EDITOR_CAPTION_TEXT_MAX_SCALARS)
        .contains(&len)
        .then_some(clean)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditorCaptionWord {
    pub start_sec: f64,
    pub end_sec: f64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditorSourceCaptionCue {
    pub id: String,
    pub start_sec: f64,
    pub end_sec: f64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<EditorCaptionWord>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditorCaptionSource {
    pub version: u8,
    pub covered_ranges: Vec<MediaCutSegment>,
    pub cues: Vec<EditorSourceCaptionCue>,
}

impl Default for EditorCaptionSource {
    fn default() -> Self {
        Self {
            version: EDITOR_CAPTION_SOURCE_VERSION,
            covered_ranges: vec![],
            cues: vec![],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptionCueEdit {
    pub cue_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_sec: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_sec: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
}

impl CaptionCueEdit {
    pub fn validate_syntax_and_normalize(edits: &[Self]) -> Result<Vec<Self>> {
        if edits.len() > EDITOR_CAPTION_EDIT_MAX {
            bail!("captionCueEdits exceeds maximum of {EDITOR_CAPTION_EDIT_MAX} items");
        }
        let mut seen = HashSet::with_capacity(edits.len());
        let mut out = Vec::with_capacity(edits.len());
        for (i, edit) in edits.iter().enumerate() {
            if !valid_editor_id(&edit.cue_id) || !seen.insert(edit.cue_id.as_str()) {
                bail!("invalid or duplicate captionCueEdits[{i}].cueId");
            }
            if edit.start_sec.is_none()
                && edit.end_sec.is_none()
                && edit.text.is_none()
                && edit.hidden.is_none()
            {
                bail!("captionCueEdits[{i}] must specify at least one edited field");
            }
            if let Some(start) = edit.start_sec {
                if !start.is_finite() || start < 0. {
                    bail!("captionCueEdits[{i}].startSec must be finite and non-negative");
                }
            }
            if let Some(end) = edit.end_sec {
                if !end.is_finite() || end <= 0. {
                    bail!("captionCueEdits[{i}].endSec must be finite and positive");
                }
            }
            let text = match &edit.text {
                Some(raw) => Some(
                    normalize_editor_caption_text(raw)
                        .ok_or_else(|| anyhow!("invalid captionCueEdits[{i}].text"))?,
                ),
                None => None,
            };
            out.push(Self {
                cue_id: edit.cue_id.clone(),
                start_sec: edit.start_sec,
                end_sec: edit.end_sec,
                text,
                hidden: edit.hidden,
            });
        }
        Ok(out)
    }
}

impl EditorCaptionSource {
    pub fn merge_ranges(ranges: &[MediaCutSegment], max_end: Option<f64>) -> Vec<MediaCutSegment> {
        let mut valid: Vec<MediaCutSegment> = ranges
            .iter()
            .filter_map(|r| {
                if !r.start_sec.is_finite() || !r.end_sec.is_finite() {
                    return None;
                }
                let start = r.start_sec.max(0.);
                let end = max_end.map_or(r.end_sec, |cap| r.end_sec.min(cap));
                (end > start + 1e-6).then_some(MediaCutSegment {
                    start_sec: start,
                    end_sec: end,
                })
            })
            .collect();
        valid.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec));
        let mut merged: Vec<MediaCutSegment> = Vec::with_capacity(valid.len());
        for r in valid {
            if let Some(last) = merged
                .last_mut()
                .filter(|last| r.start_sec <= last.end_sec + 1e-6)
            {
                last.end_sec = last.end_sec.max(r.end_sec);
            } else {
                merged.push(r);
            }
        }
        merged
    }

    pub fn covers_interval(&self, start_sec: f64, end_sec: f64) -> bool {
        self.covered_ranges
            .iter()
            .any(|r| r.start_sec <= start_sec + 1e-3 && r.end_sec >= end_sec - 1e-3)
    }

    pub fn covers_edl(&self, cuts: &[MediaCutSegment]) -> bool {
        cuts.iter()
            .all(|cut| self.covers_interval(cut.start_sec, cut.end_sec))
    }

    pub fn uncovered_ranges(&self, requested: &[MediaCutSegment]) -> Vec<MediaCutSegment> {
        let mut pending = Self::merge_ranges(requested, None);
        for covered in &self.covered_ranges {
            let mut next = Vec::new();
            for seg in pending {
                if covered.end_sec <= seg.start_sec + 1e-6
                    || covered.start_sec >= seg.end_sec - 1e-6
                {
                    next.push(seg);
                    continue;
                }
                if covered.start_sec > seg.start_sec + 1e-3 {
                    next.push(MediaCutSegment {
                        start_sec: seg.start_sec,
                        end_sec: covered.start_sec,
                    });
                }
                if covered.end_sec + 1e-3 < seg.end_sec {
                    next.push(MediaCutSegment {
                        start_sec: covered.end_sec,
                        end_sec: seg.end_sec,
                    });
                }
            }
            pending = next;
        }
        pending
    }

    pub fn validate(&self, known_duration: Option<f64>) -> Result<()> {
        if self.version != EDITOR_CAPTION_SOURCE_VERSION {
            bail!("unsupported editorCaptionSource.version {}", self.version);
        }
        if self.covered_ranges.len() > EDITOR_CAPTION_SOURCE_MAX_RANGES {
            bail!("editorCaptionSource.coveredRanges exceeds limit");
        }
        if self.cues.len() > EDITOR_CAPTION_SOURCE_MAX_CUES {
            bail!("editorCaptionSource.cues exceeds limit");
        }
        let mut prev_range_end = 0_f64;
        for (i, r) in self.covered_ranges.iter().enumerate() {
            if !r.start_sec.is_finite()
                || !r.end_sec.is_finite()
                || r.start_sec < 0.
                || r.end_sec <= r.start_sec
                || (i > 0 && r.start_sec <= prev_range_end)
                || known_duration.is_some_and(|d| r.end_sec > d + 0.05)
            {
                bail!("invalid editorCaptionSource.coveredRanges[{i}]");
            }
            prev_range_end = r.end_sec;
        }
        let mut seen_ids = HashSet::with_capacity(self.cues.len());
        let mut prev_cue_end = 0_f64;
        let mut total_words = 0_usize;
        for (i, cue) in self.cues.iter().enumerate() {
            if !valid_editor_id(&cue.id) || !seen_ids.insert(cue.id.as_str()) {
                bail!("invalid or duplicate editorCaptionSource.cues[{i}].id");
            }
            if !cue.start_sec.is_finite()
                || !cue.end_sec.is_finite()
                || cue.start_sec < 0.
                || cue.end_sec <= cue.start_sec
                || (i > 0 && cue.start_sec < prev_cue_end - 1e-9)
                || !self.covers_interval(cue.start_sec, cue.end_sec)
            {
                bail!("invalid or uncovered editorCaptionSource.cues[{i}] bounds");
            }
            if normalize_editor_caption_text(&cue.text).is_none() {
                bail!("invalid editorCaptionSource.cues[{i}].text");
            }
            if let Some(words) = &cue.words {
                if words.is_empty() {
                    bail!("editorCaptionSource.cues[{i}].words must not be empty when present");
                }
                total_words += words.len();
                if total_words > EDITOR_CAPTION_SOURCE_MAX_WORDS {
                    bail!("editorCaptionSource word count exceeds limit");
                }
                let mut prev_word_end = cue.start_sec;
                for (wi, w) in words.iter().enumerate() {
                    let word_len = w.text.chars().count();
                    if !w.start_sec.is_finite()
                        || !w.end_sec.is_finite()
                        || w.start_sec < cue.start_sec - 1e-6
                        || w.end_sec > cue.end_sec + 1e-6
                        || w.end_sec <= w.start_sec
                        || (wi > 0 && w.start_sec < prev_word_end - 1e-6)
                        || !(1..=EDITOR_CAPTION_WORD_MAX_SCALARS).contains(&word_len)
                        || w.text.trim().is_empty()
                        || w.text
                            .chars()
                            .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
                    {
                        bail!("invalid editorCaptionSource.cues[{i}].words[{wi}]");
                    }
                    prev_word_end = w.end_sec;
                }
            }
            prev_cue_end = cue.end_sec;
        }
        let encoded = serde_json::to_vec(self)?;
        if encoded.len() > EDITOR_CAPTION_SOURCE_MAX_BYTES {
            bail!("editorCaptionSource exceeds 1 MiB limit");
        }
        Ok(())
    }

    pub fn validate_edits(
        &self,
        edits: &[CaptionCueEdit],
        known_duration: Option<f64>,
    ) -> Result<()> {
        let normalized = CaptionCueEdit::validate_syntax_and_normalize(edits)?;
        if normalized.is_empty() {
            return Ok(());
        }
        let mut by_id: HashMap<&str, &CaptionCueEdit> = HashMap::with_capacity(normalized.len());
        let known_ids: HashSet<&str> = self.cues.iter().map(|c| c.id.as_str()).collect();
        for edit in &normalized {
            if !known_ids.contains(edit.cue_id.as_str()) {
                bail!("unknown captionCueEdits cueId {}", edit.cue_id);
            }
            by_id.insert(edit.cue_id.as_str(), edit);
        }
        let mut prev_active_end: Option<f64> = None;
        for cue in &self.cues {
            let edit = by_id.get(cue.id.as_str()).copied();
            let start = edit.and_then(|e| e.start_sec).unwrap_or(cue.start_sec);
            let end = edit.and_then(|e| e.end_sec).unwrap_or(cue.end_sec);
            if end - start < 1. / 30. - 1e-6
                || !self.covers_interval(start, end)
                || known_duration.is_some_and(|d| end > d + 0.001)
            {
                bail!(
                    "edited caption cue {} violates bounds or source coverage",
                    cue.id
                );
            }
            if edit.and_then(|e| e.hidden) == Some(true) {
                continue;
            }
            if let Some(prev_end) = prev_active_end {
                if start < prev_end - 1e-6 {
                    bail!("edited caption cue {} overlaps previous cue", cue.id);
                }
            }
            prev_active_end = Some(end);
        }
        Ok(())
    }

    pub fn merge(&self, incoming: &Self, known_duration: Option<f64>) -> Self {
        let newly_covered = self.uncovered_ranges(&incoming.covered_ranges);
        let mut combined_ranges = self.covered_ranges.clone();
        combined_ranges.extend(newly_covered.iter().copied());
        let mut merged_ranges = Self::merge_ranges(&combined_ranges, known_duration);
        if merged_ranges.len() > EDITOR_CAPTION_SOURCE_MAX_RANGES {
            merged_ranges.truncate(EDITOR_CAPTION_SOURCE_MAX_RANGES);
        }
        let mut cues = self.cues.clone();
        let mut seen_ids: HashSet<String> = cues.iter().map(|c| c.id.clone()).collect();
        for inc in &incoming.cues {
            let in_new = newly_covered
                .iter()
                .any(|r| inc.start_sec >= r.start_sec - 1e-3 && inc.end_sec <= r.end_sec + 1e-3);
            if !in_new {
                continue;
            }
            let overlaps = cues.iter().any(|existing| {
                inc.start_sec < existing.end_sec - 1e-6 && inc.end_sec > existing.start_sec + 1e-6
            });
            if overlaps {
                continue;
            }
            let mut id = inc.id.clone();
            let mut suffix = 2_usize;
            while !seen_ids.insert(id.clone()) {
                let tag = format!("_{suffix}");
                let base_len = 64_usize.saturating_sub(tag.len()).min(inc.id.len());
                id = format!("{}{tag}", &inc.id[..base_len]);
                suffix += 1;
            }
            cues.push(EditorSourceCaptionCue { id, ..inc.clone() });
        }
        cues.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec));
        let mut cutoff: Option<f64> = None;
        let mut kept = Vec::with_capacity(cues.len().min(EDITOR_CAPTION_SOURCE_MAX_CUES));
        let mut words = 0_usize;
        for cue in cues {
            let w_count = cue.words.as_ref().map_or(0, Vec::len);
            if kept.len() >= EDITOR_CAPTION_SOURCE_MAX_CUES
                || words + w_count > EDITOR_CAPTION_SOURCE_MAX_WORDS
            {
                cutoff = Some(cue.start_sec);
                break;
            }
            words += w_count;
            kept.push(cue);
        }
        if let Some(cut_at) = cutoff {
            merged_ranges = Self::merge_ranges(&merged_ranges, Some(cut_at));
        }
        let mut out = Self {
            version: EDITOR_CAPTION_SOURCE_VERSION,
            covered_ranges: merged_ranges,
            cues: kept,
        };
        while serde_json::to_vec(&out).is_ok_and(|b| b.len() > EDITOR_CAPTION_SOURCE_MAX_BYTES)
            && !out.cues.is_empty()
        {
            if let Some(removed) = out.cues.pop() {
                out.covered_ranges =
                    Self::merge_ranges(&out.covered_ranges, Some(removed.start_sec));
            }
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditorCaptionPrepJob {
    pub ranges: Vec<MediaCutSegment>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EditorCompositionAnalysis {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub facecam_box: Option<(u32, u32, u32, u32)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub two_speaker_centers: Option<(f64, f64)>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub speaker_segments: Vec<(f64, f64, f64)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub split_timeline: Option<Vec<SplitScreenSegment>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditorCompositionPrepJob {
    pub out_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_timeline_offset: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_segment_map: Option<Vec<EditorSourceSegmentMap>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorCompositionJobResult {
    pub file: String,
    pub frame_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub analysis: Option<EditorCompositionAnalysis>,
}

impl SplitScreenSegment {
    pub fn valid_manual_timeline(cuts: &[Self]) -> bool {
        (1..=30).contains(&cuts.len())
            && cuts.iter().enumerate().all(|(i, cut)| {
                let start = cut.source_start_sec.unwrap_or(0.);
                !cut.clip_id.is_empty()
                    && cut.at_start.is_finite()
                    && cut.at_end.is_finite()
                    && cut.at_start >= 0.
                    && cut.at_end - cut.at_start >= 0.2 - 1e-9
                    && (i == 0 || cut.at_start >= cuts[i - 1].at_end - 0.001)
                    && start.is_finite()
                    && start >= 0.
                    && cut
                        .source_end_sec
                        .is_none_or(|end| end.is_finite() && end > start + 0.05)
            })
    }
}

/// Zoom (1..3) and pan (-1..1 of the overflow on each axis) of a banner image
/// on top of its fit mode. Positive pan moves the image right / down.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PanelFrame {
    pub zoom: f64,
    pub pan_x: f64,
    pub pan_y: f64,
}

impl Default for PanelFrame {
    fn default() -> Self {
        Self {
            zoom: 1.,
            pan_x: 0.,
            pan_y: 0.,
        }
    }
}

impl PanelFrame {
    pub fn new(zoom: Option<f64>, pan_x: Option<f64>, pan_y: Option<f64>) -> Self {
        let clamp = |v: Option<f64>, min: f64, max: f64, fallback: f64| {
            v.filter(|v| v.is_finite())
                .map_or(fallback, |v| v.clamp(min, max))
        };
        Self {
            zoom: clamp(zoom, 1., 3., 1.),
            pan_x: clamp(pan_x, -100., 100., 0.) / 100.,
            pan_y: clamp(pan_y, -100., 100., 0.) / 100.,
        }
    }

    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SplitScreenConfig {
    pub layout: Option<String>,
    pub enabled: bool,
    pub ratio: SplitScreenRatio,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_pct: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bottom_pct: Option<u8>,
    pub swap: bool,
    pub primary_fit: SplitPanelFit,
    pub secondary_fit: SplitPanelFit,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_fit: Option<SplitPanelFit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bottom_fit: Option<SplitPanelFit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_zoom: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_pan_x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_pan_y: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bottom_zoom: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bottom_pan_x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bottom_pan_y: Option<f64>,
    pub secondary_volume: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sync_offset_sec: Option<f64>,
    #[serde(
        default,
        rename = "loopSecondary",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub loop_secondary: bool,
    pub match_mode: SplitMatchMode,
    pub clips: Vec<SplitScreenClipSource>,
}

impl SplitScreenConfig {
    pub fn is_active(&self) -> bool {
        self.enabled && (self.three_panel() || !self.clips.is_empty())
    }

    pub fn three_panel(&self) -> bool {
        self.layout.as_deref() == Some("three_panel")
    }

    pub fn loop_secondary_active(&self) -> bool {
        !self.three_panel() && self.loop_secondary
    }

    pub fn sync_offset(&self) -> f64 {
        if self.three_panel() {
            return 0.;
        }
        self.sync_offset_sec
            .filter(|v| v.is_finite())
            .unwrap_or(0.)
            .clamp(-300., 300.)
    }

    pub fn three_panel_fits(&self) -> (SplitPanelFit, SplitPanelFit, SplitPanelFit) {
        (
            self.top_fit.unwrap_or(SplitPanelFit::Cover),
            self.primary_fit,
            self.bottom_fit.unwrap_or(SplitPanelFit::Cover),
        )
    }

    pub fn three_panel_frames(&self) -> (PanelFrame, PanelFrame) {
        (
            PanelFrame::new(self.top_zoom, self.top_pan_x, self.top_pan_y),
            PanelFrame::new(self.bottom_zoom, self.bottom_pan_x, self.bottom_pan_y),
        )
    }

    pub fn three_panel_default_ids(&self) -> (Option<&str>, Option<&str>) {
        if !self.three_panel() {
            return (None, None);
        }
        if self.clips.len() == 2 {
            let top = self
                .clips
                .iter()
                .find(|c| c.id == "panel-top")
                .unwrap_or(&self.clips[0]);
            let bottom = self
                .clips
                .iter()
                .find(|c| c.id == "panel-bottom")
                .unwrap_or(&self.clips[1]);
            return (Some(top.id.as_str()), Some(bottom.id.as_str()));
        }
        let top = self
            .clips
            .iter()
            .find(|c| c.id == "panel-top")
            .map(|c| c.id.as_str());
        let bottom = self
            .clips
            .iter()
            .find(|c| c.id == "panel-bottom")
            .map(|c| c.id.as_str());
        (top, bottom)
    }

    pub fn auto_match(&self) -> bool {
        !self.three_panel()
            && self.is_active()
            && self.match_mode == SplitMatchMode::Auto
            && self.clips.len() >= 2
    }
}

pub const WATERMARK_MAX_PER_JOB: usize = 10;
pub const CUSTOM_HASHTAGS_MAX: usize = 15;
pub const CUSTOM_HASHTAG_MAX_LENGTH: usize = 50;
pub const CAPTION_FONT_SIZE_MIN: u32 = 44;
pub const CAPTION_FONT_SIZE_MAX: u32 = 120;
pub const DEFAULT_CAPTION_FONT_SIZE: u32 = 80;
pub const WATERMARK_CHROMA_SIMILARITY_MIN: f64 = 0.01;
pub const WATERMARK_CHROMA_SIMILARITY_MAX: f64 = 0.5;
pub const WATERMARK_CHROMA_BLEND_MIN: f64 = 0.0;
pub const WATERMARK_CHROMA_BLEND_MAX: f64 = 0.5;
pub const SOURCE_WATERMARK_PREFIX_MAX: usize = 24;
pub const SOURCE_WATERMARK_TEXT_MAX: usize = 120;
pub const SOURCE_WATERMARK_FONT_SIZE_MIN: u32 = 18;
pub const SOURCE_WATERMARK_FONT_SIZE_MAX: u32 = 56;
pub const DEFAULT_SOURCE_WATERMARK_FONT_SIZE: u32 = 28;
pub const SOURCE_WATERMARK_OPACITY_MIN: f64 = 0.2;
pub const SOURCE_WATERMARK_OPACITY_MAX: f64 = 1.0;
pub const DEFAULT_SOURCE_WATERMARK_OPACITY: f64 = 0.85;
pub const CLIP_TRANSCRIPT_MAX: usize = 2000;
pub const CLIP_MERGE_MIN: usize = 2;
pub const CLIP_MERGE_MAX: usize = 10;
pub const CLIP_MERGE_TITLE_MAX: usize = 120;
pub const CLIP_MERGE_HOOK_TEXT_MAX: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum AspectRatio {
    #[default]
    #[serde(rename = "9:16")]
    Portrait,
    #[serde(rename = "1:1")]
    Square,
    #[serde(rename = "16:9")]
    Landscape,
}
impl AspectRatio {
    pub fn output_size(self) -> (u32, u32) {
        match self {
            Self::Portrait => (1080, 1920),
            Self::Square => (1080, 1080),
            Self::Landscape => (1920, 1080),
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReframeMode {
    #[default]
    CenterCrop,
    FaceTracking,
    BlackBars,
    BlurredFill,
    FreeCrop,
}

pub const FREE_CROP_MAX_LAYERS: usize = 4;
pub const FREE_CROP_BOUNDARY_EPSILON: f64 = 1e-6;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyFreeCrop {
    pub center_x: f64,
    pub center_y: f64,
    pub scale: f64,
}

impl Default for LegacyFreeCrop {
    fn default() -> Self {
        Self {
            center_x: 0.5,
            center_y: 0.5,
            scale: 1.,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeCropLayer {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub out_x: f64,
    pub out_y: f64,
    pub out_width: f64,
    pub out_height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FreeCrop {
    Layered { layers: Vec<FreeCropLayer> },
    Legacy(LegacyFreeCrop),
}

impl Default for FreeCrop {
    fn default() -> Self {
        Self::Legacy(LegacyFreeCrop::default())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EvenPixelRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FreeCropLayerPlacement {
    pub source: EvenPixelRect,
    pub slot: EvenPixelRect,
    pub draw: EvenPixelRect,
}

fn clean_zero(n: f64) -> f64 {
    if n == 0.0 {
        0.0
    } else {
        n
    }
}

fn normalize_unit_range(origin: f64, extent: f64) -> Option<(f64, f64)> {
    if !origin.is_finite() || !extent.is_finite() {
        return None;
    }
    if !(0.0..1.0).contains(&origin) || !(extent > 0.0 && extent <= 1.0) {
        return None;
    }
    let sum = origin + extent;
    if sum > 1.0 + FREE_CROP_BOUNDARY_EPSILON {
        return None;
    }
    let clamped_extent = if sum > 1.0 { 1.0 - origin } else { extent };
    if !(clamped_extent > 0.0 && clamped_extent <= 1.0) {
        return None;
    }
    Some((clean_zero(origin), clean_zero(clamped_extent)))
}

impl FreeCropLayer {
    pub fn from_value(value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        let num = |k: &str| obj.get(k)?.as_f64().filter(|n| n.is_finite());
        let (x, width) = normalize_unit_range(num("x")?, num("width")?)?;
        let (y, height) = normalize_unit_range(num("y")?, num("height")?)?;
        let (out_x, out_width) = normalize_unit_range(num("outX")?, num("outWidth")?)?;
        let (out_y, out_height) = normalize_unit_range(num("outY")?, num("outHeight")?)?;
        Some(Self {
            x,
            y,
            width,
            height,
            out_x,
            out_y,
            out_width,
            out_height,
        })
    }
}

impl FreeCrop {
    pub fn is_layered_input(value: &Value) -> bool {
        value
            .as_object()
            .is_some_and(|obj| obj.contains_key("layers"))
    }

    pub fn from_value(value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        if obj.contains_key("layers") {
            let items = obj.get("layers")?.as_array()?;
            if items.is_empty() || items.len() > FREE_CROP_MAX_LAYERS {
                return None;
            }
            let layers = items
                .iter()
                .map(FreeCropLayer::from_value)
                .collect::<Option<Vec<_>>>()?;
            return Some(Self::Layered { layers });
        }
        let num = |k: &str| obj.get(k)?.as_f64().filter(|n| n.is_finite());
        let center_x = num("centerX")?;
        let center_y = num("centerY")?;
        let scale = num("scale")?;
        ((0. ..=1.).contains(&center_x)
            && (0. ..=1.).contains(&center_y)
            && (1. ..=8.).contains(&scale))
        .then_some(Self::Legacy(LegacyFreeCrop {
            center_x: clean_zero(center_x),
            center_y: clean_zero(center_y),
            scale: clean_zero(scale),
        }))
    }

    pub fn layers(&self) -> Option<&[FreeCropLayer]> {
        match self {
            Self::Layered { layers } => Some(layers.as_slice()),
            Self::Legacy(_) => None,
        }
    }

    pub fn legacy(&self) -> Option<LegacyFreeCrop> {
        match self {
            Self::Legacy(crop) => Some(*crop),
            Self::Layered { .. } => None,
        }
    }
}

pub fn round_even_px(t: f64) -> u32 {
    if !t.is_finite() || t <= 0.0 {
        return 0;
    }
    (2.0 * (t / 2.0 + 0.5).floor()) as u32
}

pub fn floor_even_px(t: f64) -> u32 {
    if !t.is_finite() || t <= 0.0 {
        return 0;
    }
    (2.0 * (t / 2.0).floor()) as u32
}

pub fn normalize_even_dimension(size: u32) -> u32 {
    ((size / 2) * 2).max(2)
}

pub fn snap_normalized_axis_even(origin: f64, extent: f64, total_even_px: u32) -> (u32, u32) {
    let dim = normalize_even_dimension(total_even_px);
    let d = dim as f64;
    let a = round_even_px(origin * d).min(dim - 2);
    let b = round_even_px((origin + extent) * d).clamp(a + 2, dim);
    (a, b - a)
}

pub fn compute_free_crop_layer_placement(
    layer: &FreeCropLayer,
    source_width: u32,
    source_height: u32,
    target_width: u32,
    target_height: u32,
) -> FreeCropLayerPlacement {
    let src_w = normalize_even_dimension(source_width);
    let src_h = normalize_even_dimension(source_height);
    let dst_w = normalize_even_dimension(target_width);
    let dst_h = normalize_even_dimension(target_height);

    let (sx, sw) = snap_normalized_axis_even(layer.x, layer.width, src_w);
    let (sy, sh) = snap_normalized_axis_even(layer.y, layer.height, src_h);
    let (ax, slot_w) = snap_normalized_axis_even(layer.out_x, layer.out_width, dst_w);
    let (ay, slot_h) = snap_normalized_axis_even(layer.out_y, layer.out_height, dst_h);

    let k = (slot_w as f64 / sw as f64).min(slot_h as f64 / sh as f64);
    let draw_w = round_even_px(sw as f64 * k).clamp(2, slot_w);
    let draw_h = round_even_px(sh as f64 * k).clamp(2, slot_h);
    let dx = ax + floor_even_px((slot_w - draw_w) as f64 / 2.0);
    let dy = ay + floor_even_px((slot_h - draw_h) as f64 / 2.0);

    FreeCropLayerPlacement {
        source: EvenPixelRect {
            x: sx,
            y: sy,
            width: sw,
            height: sh,
        },
        slot: EvenPixelRect {
            x: ax,
            y: ay,
            width: slot_w,
            height: slot_h,
        },
        draw: EvenPixelRect {
            x: dx,
            y: dy,
            width: draw_w,
            height: draw_h,
        },
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobMode {
    #[default]
    Auto,
    Manual,
}

pub(crate) fn first<'a>(v: &'a Value, keys: &[&str]) -> &'a Value {
    keys.iter()
        .map(|k| &v[k])
        .find(|v| !v.is_null())
        .unwrap_or(&Value::Null)
}
fn primary_source(v: &Value) -> Option<PrimaryMediaSource> {
    serde_json::from_value(first(v, &["primarySource", "primary_source"]).clone()).ok()
}

fn payload_url(v: &Value, http_only: bool) -> Option<String> {
    let primary = primary_source(v);
    if primary
        .as_ref()
        .is_some_and(|s| s.kind != MediaSourceKind::Url)
    {
        return Some(v["url"].as_str().unwrap_or_default().to_owned());
    }
    primary
        .as_ref()
        .and_then(|s| s.url.as_deref())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| v["url"].as_str())
        .filter(|s| {
            !s.trim().is_empty()
                && (!http_only || s.starts_with("http://") || s.starts_with("https://"))
        })
        .map(str::to_owned)
}

pub(crate) fn number(v: &Value) -> Option<f64> {
    match v {
        Value::Bool(b) => Some(u8::from(*b).into()),
        Value::String(s) => s.trim().parse().ok(),
        _ => v.as_f64(),
    }
    .filter(|n| n.is_finite())
}
pub(crate) fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}
pub(crate) fn text(v: &Value, n: usize) -> Option<String> {
    v.as_str()
        .map(|s| cut(s.trim(), n))
        .filter(|s| !s.is_empty())
}
fn boolean(v: &Value, default: bool) -> bool {
    match v {
        Value::Null => default,
        Value::Bool(b) => *b,
        Value::String(s) => !matches!(
            s.trim().to_lowercase().as_str(),
            "0" | "false" | "no" | "off"
        ),
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}
fn color(v: &Value) -> Option<String> {
    v.as_str()
        .filter(|s| {
            s.len() == 7
                && s.starts_with('#')
                && s.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
        })
        .map(str::to_ascii_uppercase)
}
pub fn to_caption_language(v: &Value) -> String {
    match v
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_lowercase()
        .as_str()
    {
        "id" => "id",
        "en" => "en",
        _ => "auto",
    }
    .into()
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClipGoal {
    #[default]
    Reach,
    DebateComment,
    ShareSave,
    FollowSeries,
}

impl ClipGoal {
    pub fn from_value(value: &Value) -> Option<Self> {
        match value.as_str()? {
            "reach" => Some(Self::Reach),
            "debate_comment" => Some(Self::DebateComment),
            "share_save" => Some(Self::ShareSave),
            "follow_series" => Some(Self::FollowSeries),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngagementScores {
    pub hook_strength: u32,
    pub debate_potential: u32,
    pub share_save_potential: u32,
    pub follow_worthiness: u32,
}

impl EngagementScores {
    pub(crate) fn from_value(value: &Value) -> Option<Self> {
        let axis = |camel, snake| score_from_value(first(value, &[camel, snake]));
        Some(Self {
            hook_strength: axis("hookStrength", "hook_strength")?,
            debate_potential: axis("debatePotential", "debate_potential")?,
            share_save_potential: axis("shareSavePotential", "share_save_potential")?,
            follow_worthiness: axis("followWorthiness", "follow_worthiness")?,
        })
    }
}

pub(crate) fn score_from_value(value: &Value) -> Option<u32> {
    number(value)
        .filter(|_| !value.is_boolean())
        .map(|score| score.clamp(0., 100.) as u32)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookArchetype {
    HotTake,
    Breakdown,
    Relate,
    Series,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookVariant {
    pub archetype: HookArchetype,
    pub text: String,
}

impl HookVariant {
    pub(crate) fn list_from_value(value: &Value) -> Vec<Self> {
        let mut variants: Vec<Self> = Vec::new();
        let mut texts = HashSet::new();
        for item in value.as_array().into_iter().flatten() {
            let Ok(archetype) = serde_json::from_value(item["archetype"].clone()) else {
                continue;
            };
            let Some(text) = single_line(&item["text"], 55) else {
                continue;
            };
            let slot = |a| match a {
                HookArchetype::HotTake => 0,
                HookArchetype::Breakdown => 1,
                HookArchetype::Relate | HookArchetype::Series => 2,
            };
            if variants
                .iter()
                .all(|v| slot(v.archetype) != slot(archetype))
                && texts.insert(text.to_lowercase())
            {
                variants.push(Self { archetype, text });
            }
        }
        variants
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShareSaveAction {
    Share,
    Save,
}

impl ShareSaveAction {
    pub fn from_value(value: &Value) -> Option<Self> {
        match value.as_str()? {
            "share" => Some(Self::Share),
            "save" => Some(Self::Save),
            _ => None,
        }
    }
}

pub(crate) fn single_line(value: &Value, limit: usize) -> Option<String> {
    let value = value
        .as_str()?
        .replace(|c: char| c.is_control() || c == '\u{feff}', " ");
    let value = cut(
        &value.split_whitespace().collect::<Vec<_>>().join(" "),
        limit,
    );
    (!value.is_empty()).then(|| value.trim_end().to_owned())
}

fn youtube_category(value: &Value) -> Option<String> {
    let category = value.as_str()?.trim();
    (!category.is_empty() && category.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| category.to_owned())
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCaptionContext {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub niche: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_handle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brand_voice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_clip_goal: Option<ClipGoal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption_credit_template: Option<String>,
    #[serde(rename = "microPrompt", skip_serializing_if = "Option::is_none")]
    pub micro_prompt_badge: Option<MicroPromptBadge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub youtube_category_id: Option<String>,
}

impl WorkspaceCaptionContext {
    pub fn from_value(value: &Value) -> Option<Self> {
        let context = Self {
            niche: single_line(&value["niche"], 100),
            channel_handle: single_line(&value["channelHandle"], 100),
            brand_voice: single_line(&value["brandVoice"], 300),
            default_clip_goal: ClipGoal::from_value(&value["defaultClipGoal"]),
            caption_credit_template: single_line(&value["captionCreditTemplate"], 200),
            micro_prompt_badge: MicroPromptBadge::from_payload(value),
            youtube_category_id: youtube_category(&value["youtubeCategoryId"]),
        };
        (context != Self::default()).then_some(context)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptionOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_goal: Option<ClipGoal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub share_save_action: Option<ShareSaveAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_context: Option<WorkspaceCaptionContext>,
}

impl CaptionOptions {
    pub fn from_value(value: &Value) -> Self {
        let mut workspace_context =
            WorkspaceCaptionContext::from_value(&value["workspaceContext"]).unwrap_or_default();
        workspace_context.niche = single_line(&value["niche"], 100).or(workspace_context.niche);
        workspace_context.brand_voice =
            single_line(&value["brandVoice"], 300).or(workspace_context.brand_voice);
        workspace_context.channel_handle =
            single_line(&value["channelHandle"], 100).or(workspace_context.channel_handle);
        Self {
            clip_goal: ClipGoal::from_value(&value["clipGoal"]),
            share_save_action: ShareSaveAction::from_value(&value["shareSaveAction"]),
            workspace_context: (workspace_context != WorkspaceCaptionContext::default())
                .then_some(workspace_context),
        }
    }

    pub(crate) fn goal(&self) -> ClipGoal {
        self.clip_goal
            .or_else(|| self.workspace_context.as_ref()?.default_clip_goal)
            .unwrap_or_default()
    }
}
pub fn to_custom_hashtags(v: &Value) -> Vec<String> {
    let items = if let Some(s) = v.as_str() {
        vec![s]
    } else {
        v.as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect()
    };
    let mut seen = HashSet::new();
    items
        .into_iter()
        .flat_map(|s| s.split(|c: char| c.is_whitespace() || c == ',' || c == '#'))
        .map(|s| {
            s.chars()
                .filter(|c| c.is_alphanumeric() || *c == '_')
                .take(CUSTOM_HASHTAG_MAX_LENGTH)
                .collect::<String>()
        })
        .filter(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
        .take(CUSTOM_HASHTAGS_MAX)
        .collect()
}
fn max_source(v: &Value) -> Option<u32> {
    number(v)
        .map(f64::trunc)
        .filter(|n| (60. ..=36000.).contains(n))
        .map(|n| n as u32)
}
fn empty(s: &str) -> bool {
    s.is_empty()
}
fn rounded<const N: usize, S: Serializer>(v: &f64, s: S) -> Result<S::Ok, S::Error> {
    // Formatting uses nearest-even, including binary floating-point ties.
    s.serialize_f64(format!("{v:.N$}").parse().unwrap_or(*v))
}
fn percent<S: Serializer>(v: &f64, s: S) -> Result<S::Ok, S::Error> {
    rounded::<1, _>(&v.clamp(0., 100.), s)
}
fn transcript<S: Serializer>(v: &Option<String>, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(
        &cut(v.as_deref().unwrap_or("").trim(), CLIP_TRANSCRIPT_MAX)
            .trim()
            .to_owned(),
    )
}
fn empty_option(v: &Option<String>) -> bool {
    v.as_deref().is_none_or(str::is_empty)
}
fn no_transcript(v: &Option<String>) -> bool {
    v.as_deref().unwrap_or("").trim().is_empty()
}

macro_rules! tolerant {
    ($ty:ty, $parse:expr) => {
        impl<'de> Deserialize<'de> for $ty {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let raw = Value::deserialize(d)?;
                ($parse)(&raw)
                    .ok_or_else(|| serde::de::Error::custom(concat!("invalid ", stringify!($ty))))
            }
        }
    };
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptionStyle {
    pub preset: String,
    pub font_family: String,
    pub font_size: u32,
    pub primary_color: String,
    pub highlight_color: String,
    pub outline_color: String,
    pub effect: String,
    pub uppercase: bool,
    pub position: String,
    pub italic: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position_y: Option<f64>,
    pub animate: bool,
}
impl Default for CaptionStyle {
    fn default() -> Self {
        Self::from_preset("hook")
    }
}
pub const NAMED_CAPTION_PRESETS: &[&str] = &[
    "hook",
    "beast",
    "boxed",
    "neon",
    "cinema",
    "comic",
    "hyper",
    "volt",
    "coral",
    "arcade",
    "cyber",
    "boss",
    "hud",
    "paper",
    "slate",
    "warm_mic",
    "clean_talk",
    "breaking",
    "chronicle",
    "noir",
    "headline",
    "sunset",
    "mint_cream",
    "royal_gold",
    "whisper",
];

impl CaptionStyle {
    pub fn from_preset(preset: &str) -> Self {
        let (
            preset,
            font,
            size,
            primary,
            highlight,
            outline,
            effect,
            uppercase,
            italic,
            animate,
            position,
        ) = match preset {
            "beast" => (
                "beast",
                "Montserrat",
                84,
                "#FFFFFF",
                "#22C55E",
                "#000000",
                "outline",
                true,
                false,
                true,
                "bottom",
            ),
            "boxed" => (
                "boxed",
                "Plus Jakarta Sans",
                68,
                "#FFFFFF",
                "#FACC15",
                "#000000",
                "box",
                false,
                false,
                false,
                "bottom",
            ),
            "neon" => (
                "neon",
                "Bebas Neue",
                92,
                "#FFFFFF",
                "#5CE1C4",
                "#09090B",
                "shadow",
                true,
                false,
                false,
                "bottom",
            ),
            "cinema" => (
                "cinema", "Oswald", 68, "#FEF08A", "#FFFFFF", "#000000", "shadow", false, false,
                false, "bottom",
            ),
            "comic" => (
                "comic", "Bangers", 96, "#FFFFFF", "#FACC15", "#000000", "outline", true, false,
                true, "bottom",
            ),
            "hyper" => (
                "hyper", "Anton", 88, "#FFFFFF", "#FF3B30", "#000000", "outline", true, true, true,
                "center",
            ),
            "volt" => (
                "volt",
                "Montserrat",
                82,
                "#F8FAFC",
                "#A3E635",
                "#14532D",
                "outline",
                true,
                false,
                true,
                "bottom",
            ),
            "coral" => (
                "coral",
                "Montserrat",
                80,
                "#FFF7ED",
                "#FB7185",
                "#18181B",
                "outline",
                false,
                false,
                true,
                "bottom",
            ),
            "arcade" => (
                "arcade", "Bangers", 92, "#FEF08A", "#38BDF8", "#0F172A", "outline", true, false,
                true, "bottom",
            ),
            "cyber" => (
                "cyber",
                "Bebas Neue",
                94,
                "#E0F2FE",
                "#E879F9",
                "#1E1B4B",
                "shadow",
                true,
                true,
                true,
                "bottom",
            ),
            "boss" => (
                "boss", "Anton", 84, "#FDE68A", "#F97316", "#1C1917", "outline", true, false, true,
                "bottom",
            ),
            "hud" => (
                "hud", "Oswald", 66, "#E2E8F0", "#34D399", "#0F172A", "box", true, false, true,
                "bottom",
            ),
            "paper" => (
                "paper",
                "Plus Jakarta Sans",
                64,
                "#111827",
                "#DC2626",
                "#FFFFFF",
                "box",
                false,
                false,
                false,
                "bottom",
            ),
            "slate" => (
                "slate",
                "Plus Jakarta Sans",
                66,
                "#F1F5F9",
                "#38BDF8",
                "#1E293B",
                "box",
                false,
                false,
                false,
                "bottom",
            ),
            "warm_mic" => (
                "warm_mic",
                "Montserrat",
                68,
                "#FEF3C7",
                "#F59E0B",
                "#292524",
                "box",
                false,
                false,
                true,
                "bottom",
            ),
            "clean_talk" => (
                "clean_talk",
                "Plus Jakarta Sans",
                66,
                "#FFFFFF",
                "#FDE047",
                "#000000",
                "shadow",
                false,
                false,
                false,
                "bottom",
            ),
            "breaking" => (
                "breaking", "Oswald", 74, "#FFFFFF", "#FEF08A", "#991B1B", "box", true, false,
                false, "bottom",
            ),
            "chronicle" => (
                "chronicle",
                "Oswald",
                70,
                "#E7E5E4",
                "#F59E0B",
                "#0C0A09",
                "shadow",
                false,
                true,
                false,
                "bottom",
            ),
            "noir" => (
                "noir",
                "Plus Jakarta Sans",
                62,
                "#D4D4D8",
                "#FFFFFF",
                "#000000",
                "none",
                false,
                false,
                false,
                "bottom",
            ),
            "headline" => (
                "headline",
                "Bebas Neue",
                90,
                "#F4F4F5",
                "#F97316",
                "#18181B",
                "outline",
                true,
                false,
                false,
                "bottom",
            ),
            "sunset" => (
                "sunset",
                "Montserrat",
                76,
                "#FFEDD5",
                "#FB923C",
                "#431407",
                "shadow",
                false,
                true,
                true,
                "center",
            ),
            "mint_cream" => (
                "mint_cream",
                "Plus Jakarta Sans",
                64,
                "#0F172A",
                "#047857",
                "#ECFDF5",
                "box",
                false,
                false,
                true,
                "bottom",
            ),
            "royal_gold" => (
                "royal_gold",
                "Bebas Neue",
                86,
                "#FEF9C3",
                "#FACC15",
                "#1E1B4B",
                "box",
                true,
                false,
                false,
                "bottom",
            ),
            "whisper" => (
                "whisper",
                "Montserrat",
                64,
                "#E4E4E7",
                "#67E8F9",
                "#09090B",
                "none",
                false,
                true,
                false,
                "center",
            ),
            _ => (
                "hook", "Anton", 80, "#FFFFFF", "#FFFF00", "#000000", "outline", true, false, true,
                "bottom",
            ),
        };
        Self {
            preset: preset.into(),
            font_family: font.into(),
            font_size: size,
            primary_color: primary.into(),
            highlight_color: highlight.into(),
            outline_color: outline.into(),
            effect: effect.into(),
            uppercase,
            position: position.into(),
            italic,
            position_y: None,
            animate,
        }
    }
    pub fn from_value(v: &Value) -> Option<Self> {
        v.as_object()?;
        let mut s = Self::from_preset(v["preset"].as_str().unwrap_or("hook"));
        if let Some(font) = first(v, &["fontFamily", "font_family", "font"])
            .as_str()
            .filter(|f| {
                [
                    "Anton",
                    "Bebas Neue",
                    "Montserrat",
                    "Plus Jakarta Sans",
                    "Oswald",
                    "Bangers",
                ]
                .contains(f)
            })
        {
            s.font_family = font.into();
        }
        if let Some(n) = first(v, &["fontSize", "font_size"]).as_f64() {
            s.font_size =
                (n.round_ties_even() as u32).clamp(CAPTION_FONT_SIZE_MIN, CAPTION_FONT_SIZE_MAX);
        }
        for (keys, target) in [
            (["primaryColor", "primary_color"], &mut s.primary_color),
            (
                ["highlightColor", "highlight_color"],
                &mut s.highlight_color,
            ),
            (["outlineColor", "outline_color"], &mut s.outline_color),
        ] {
            if let Some(c) = color(first(v, &keys)) {
                *target = c;
            }
        }
        if let Some(e) = v["effect"]
            .as_str()
            .filter(|e| ["outline", "shadow", "box", "none"].contains(e))
        {
            s.effect = e.into();
        }
        if let Some(p) = v["position"]
            .as_str()
            .filter(|p| ["bottom", "center", "top"].contains(p))
        {
            s.position = p.into();
        }
        for (key, target) in [
            ("uppercase", &mut s.uppercase),
            ("italic", &mut s.italic),
            ("animate", &mut s.animate),
        ] {
            if let Some(b) = v[key].as_bool() {
                *target = b;
            }
        }
        s.position_y = first(v, &["positionY", "position_y"]).as_f64().map(|p| {
            format!("{:.4}", p.clamp(0.05, 0.95))
                .parse()
                .expect("formatted finite number")
        });
        for &p in NAMED_CAPTION_PRESETS {
            s.preset = p.into();
            if s == Self::from_preset(p) {
                return Some(s);
            }
        }
        s.preset = "custom".into();
        Some(s)
    }
}
tolerant!(CaptionStyle, CaptionStyle::from_value);

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WatermarkChromaKey {
    pub enabled: bool,
    pub color: String,
    pub similarity: f64,
    pub blend: f64,
}
impl Default for WatermarkChromaKey {
    fn default() -> Self {
        Self {
            enabled: false,
            color: "#00FF00".into(),
            similarity: 0.18,
            blend: 0.08,
        }
    }
}
impl WatermarkChromaKey {
    pub fn from_value(v: &Value) -> Option<Self> {
        v.as_object()?;
        let d = Self::default();
        Some(Self {
            enabled: v["enabled"].as_bool().unwrap_or_default(),
            color: color(&v["color"]).unwrap_or(d.color),
            similarity: number(&v["similarity"]).unwrap_or(d.similarity).clamp(
                WATERMARK_CHROMA_SIMILARITY_MIN,
                WATERMARK_CHROMA_SIMILARITY_MAX,
            ),
            blend: number(&v["blend"])
                .unwrap_or(d.blend)
                .clamp(WATERMARK_CHROMA_BLEND_MIN, WATERMARK_CHROMA_BLEND_MAX),
        })
    }
}
tolerant!(WatermarkChromaKey, WatermarkChromaKey::from_value);
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Watermark {
    pub file_path: String,
    pub x: f64,
    pub y: f64,
    pub scale: f64,
    pub opacity: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chroma_key: Option<WatermarkChromaKey>,
    #[serde(flatten)]
    pub window: OverlayWindow,
}
impl Default for Watermark {
    fn default() -> Self {
        Self {
            file_path: String::new(),
            x: 0.5,
            y: 0.5,
            scale: 0.25,
            opacity: 1.,
            mime_type: None,
            chroma_key: None,
            window: OverlayWindow::default(),
        }
    }
}
impl Watermark {
    pub fn is_video(&self) -> bool {
        self.mime_type
            .as_deref()
            .unwrap_or("")
            .to_ascii_lowercase()
            .starts_with("video/")
            || [".mp4", ".webm", ".mov"]
                .iter()
                .any(|e| self.file_path.to_ascii_lowercase().ends_with(e))
    }
    pub fn from_value(v: &Value) -> Option<Self> {
        let f = |k: &str, d: f64| number(&v[k]).unwrap_or(d).clamp(0., 1.);
        Some(Self {
            file_path: text(first(v, &["filePath", "file_path", "path"]), 512)?,
            x: f("x", 0.5),
            y: f("y", 0.5),
            scale: f("scale", 0.25),
            opacity: f("opacity", 1.),
            mime_type: text(first(v, &["mimeType", "mime_type"]), 512),
            chroma_key: WatermarkChromaKey::from_value(first(v, &["chromaKey", "chroma_key"])),
            window: OverlayWindow::from_value(v),
        })
    }
}
tolerant!(Watermark, Watermark::from_value);

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayWindow {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_offset_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_end_sec: Option<f64>,
}

impl OverlayWindow {
    pub(crate) fn from_value(value: &Value) -> Self {
        let seconds = |keys: &[&str]| first(value, keys).as_f64().filter(|n| *n >= 0.);
        Self {
            start_offset_sec: seconds(&["startOffsetSec", "start_offset_sec"]),
            from_end_sec: seconds(&["fromEndSec", "from_end_sec"]),
        }
    }

    pub(crate) fn start(self, duration: f64) -> Option<f64> {
        if self == Self::default() {
            return None;
        }
        Some(
            self.start_offset_sec
                .unwrap_or(0.)
                .max(self.from_end_sec.map_or(0., |seconds| duration - seconds)),
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceWatermarkFormat {
    #[default]
    ChannelName,
    ChannelUrl,
    Custom,
}

impl SourceWatermarkFormat {
    pub fn from_value(v: &Value) -> Self {
        match v
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "channel_url" => Self::ChannelUrl,
            "custom" => Self::Custom,
            _ => Self::ChannelName,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceWatermarkPlatform {
    Youtube,
    Tiktok,
    Instagram,
    Twitch,
    Kick,
    X,
    Facebook,
}

impl SourceWatermarkPlatform {
    pub fn from_str_opt(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "youtube" => Some(Self::Youtube),
            "tiktok" => Some(Self::Tiktok),
            "instagram" => Some(Self::Instagram),
            "twitch" => Some(Self::Twitch),
            "kick" => Some(Self::Kick),
            "x" | "twitter" => Some(Self::X),
            "facebook" => Some(Self::Facebook),
            _ => None,
        }
    }

    pub fn from_value(v: &Value) -> Option<Self> {
        v.as_str().and_then(Self::from_str_opt)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceWatermarkIcon {
    #[default]
    Auto,
    None,
    Youtube,
    Tiktok,
    Instagram,
    Twitch,
    Kick,
    X,
    Facebook,
}

impl SourceWatermarkIcon {
    pub fn from_value(v: &Value) -> Self {
        match v
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "none" => Self::None,
            "youtube" => Self::Youtube,
            "tiktok" => Self::Tiktok,
            "instagram" => Self::Instagram,
            "twitch" => Self::Twitch,
            "kick" => Self::Kick,
            "x" | "twitter" => Self::X,
            "facebook" => Self::Facebook,
            _ => Self::Auto,
        }
    }

    pub fn explicit_platform(self) -> Option<SourceWatermarkPlatform> {
        match self {
            Self::Auto | Self::None => None,
            Self::Youtube => Some(SourceWatermarkPlatform::Youtube),
            Self::Tiktok => Some(SourceWatermarkPlatform::Tiktok),
            Self::Instagram => Some(SourceWatermarkPlatform::Instagram),
            Self::Twitch => Some(SourceWatermarkPlatform::Twitch),
            Self::Kick => Some(SourceWatermarkPlatform::Kick),
            Self::X => Some(SourceWatermarkPlatform::X),
            Self::Facebook => Some(SourceWatermarkPlatform::Facebook),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceWatermarkStyle {
    #[default]
    PillDark,
    PillLight,
    TextShadow,
}

impl SourceWatermarkStyle {
    pub fn from_value(v: &Value) -> Self {
        match v
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "pill_light" => Self::PillLight,
            "text_shadow" => Self::TextShadow,
            _ => Self::PillDark,
        }
    }
}

fn clean_inline_text(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    let mut prev_ws = false;
    for ch in raw.chars() {
        let c = if ch.is_control() { ' ' } else { ch };
        if c.is_whitespace() {
            if !out.is_empty() && !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(c);
            prev_ws = false;
        }
        if out.chars().count() >= max_len {
            break;
        }
    }
    out.trim().to_owned()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceWatermark {
    pub prefix: String,
    pub format: SourceWatermarkFormat,
    pub icon: SourceWatermarkIcon,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_platform: Option<SourceWatermarkPlatform>,
    pub x: f64,
    pub y: f64,
    pub font_size: u32,
    pub opacity: f64,
    pub style: SourceWatermarkStyle,
}

impl Default for SourceWatermark {
    fn default() -> Self {
        Self {
            prefix: String::new(),
            format: SourceWatermarkFormat::ChannelName,
            icon: SourceWatermarkIcon::Auto,
            text: None,
            resolved_text: None,
            resolved_platform: None,
            x: 0.5,
            y: 0.16,
            font_size: DEFAULT_SOURCE_WATERMARK_FONT_SIZE,
            opacity: DEFAULT_SOURCE_WATERMARK_OPACITY,
            style: SourceWatermarkStyle::PillDark,
        }
    }
}

impl SourceWatermark {
    pub fn from_value(v: &Value) -> Option<Self> {
        v.as_object()?;
        let d = Self::default();
        let format = SourceWatermarkFormat::from_value(&v["format"]);
        let icon = SourceWatermarkIcon::from_value(&v["icon"]);
        let style = SourceWatermarkStyle::from_value(&v["style"]);
        let prefix = match v["prefix"].as_str() {
            Some(s) => clean_inline_text(s, SOURCE_WATERMARK_PREFIX_MAX),
            None => d.prefix,
        };
        let text = if format == SourceWatermarkFormat::Custom {
            v["text"]
                .as_str()
                .map(|s| clean_inline_text(s, SOURCE_WATERMARK_TEXT_MAX))
                .filter(|s| !s.is_empty())
        } else {
            None
        };
        let resolved_text = first(v, &["resolvedText", "resolved_text"])
            .as_str()
            .map(|s| clean_inline_text(s, SOURCE_WATERMARK_TEXT_MAX))
            .filter(|s| !s.is_empty());
        let resolved_platform = SourceWatermarkPlatform::from_value(first(
            v,
            &["resolvedPlatform", "resolved_platform"],
        ));
        let x = number(&v["x"]).unwrap_or(d.x).clamp(0., 1.);
        let y = number(&v["y"]).unwrap_or(d.y).clamp(0., 1.);
        let font_size = (number(first(v, &["fontSize", "font_size"]))
            .unwrap_or(d.font_size as f64)
            .round_ties_even() as u32)
            .clamp(
                SOURCE_WATERMARK_FONT_SIZE_MIN,
                SOURCE_WATERMARK_FONT_SIZE_MAX,
            );
        let opacity = number(&v["opacity"])
            .unwrap_or(d.opacity)
            .clamp(SOURCE_WATERMARK_OPACITY_MIN, SOURCE_WATERMARK_OPACITY_MAX);
        Some(Self {
            prefix,
            format,
            icon,
            text,
            resolved_text,
            resolved_platform,
            x,
            y,
            font_size,
            opacity,
            style,
        })
    }
}
tolerant!(SourceWatermark, SourceWatermark::from_value);

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outro {
    pub file_path: String,
    pub duration_sec: Option<f64>,
}
impl Outro {
    pub fn from_value(v: &Value) -> Option<Self> {
        Some(Self {
            file_path: text(first(v, &["filePath", "file_path", "path"]), 512)?,
            duration_sec: number(first(v, &["durationSec", "duration_sec"])).filter(|n| *n > 0.),
        })
    }
}
tolerant!(Outro, Outro::from_value);
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ThreePanelImageSource {
    pub kind: MediaSourceKind,
    pub media_type: MediaType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ThreePanelImages {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top: Option<ThreePanelImageSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bottom: Option<ThreePanelImageSource>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SplitPart {
    #[serde(rename_all = "camelCase")]
    Broll {
        primary_cut_indices: Vec<usize>,
        split_timeline: Vec<SplitScreenSegment>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sync_offset_sec: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        loop_secondary: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Empty { primary_cut_indices: Vec<usize> },
    #[serde(rename_all = "camelCase")]
    Banners {
        primary_cut_indices: Vec<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        panel_images: Option<ThreePanelImages>,
    },
}

impl SplitPart {
    pub fn primary_cut_indices(&self) -> &[usize] {
        match self {
            Self::Broll {
                primary_cut_indices,
                ..
            }
            | Self::Empty {
                primary_cut_indices,
            }
            | Self::Banners {
                primary_cut_indices,
                ..
            } => primary_cut_indices,
        }
    }

    pub fn validate_and_normalize(
        parts: &[Self],
        primary_cuts: &[MediaCutSegment],
        split_screen: Option<&SplitScreenConfig>,
        reject_client_file_paths: bool,
    ) -> Result<Vec<Self>> {
        let Some(split) = split_screen.filter(|s| s.enabled) else {
            bail!("splitParts requires splitScreen to be enabled");
        };
        let cut_count = primary_cuts.len();
        if !(1..=30).contains(&cut_count) {
            bail!("primary cuts count must be between 1 and 30");
        }
        if !(1..=30).contains(&parts.len()) {
            bail!("splitParts must contain between 1 and 30 entries");
        }

        let mut seen = vec![false; cut_count];
        let mut prev_first: Option<usize> = None;
        for (i, part) in parts.iter().enumerate() {
            let indices = part.primary_cut_indices();
            if indices.is_empty() || indices.len() > 30 {
                bail!("splitParts[{i}]: primaryCutIndices must contain between 1 and 30 entries");
            }
            if let Some(prev) = prev_first {
                if indices[0] <= prev {
                    bail!("splitParts entries must be sorted by their first primaryCutIndex");
                }
            }
            prev_first = Some(indices[0]);
            for (j, &idx) in indices.iter().enumerate() {
                if idx >= cut_count {
                    bail!("splitParts[{i}]: primaryCutIndex {idx} is out of range");
                }
                if j > 0 && idx <= indices[j - 1] {
                    bail!("splitParts[{i}]: primaryCutIndices must be strictly ascending");
                }
                if seen[idx] {
                    bail!("splitParts: primaryCutIndex {idx} is duplicated");
                }
                seen[idx] = true;
            }
        }
        if seen.iter().any(|&v| !v) {
            bail!("splitParts must partition all primary cuts exactly once");
        }

        let is_three_panel = split.three_panel();
        let clip_ids: std::collections::HashSet<&str> =
            split.clips.iter().map(|c| c.id.as_str()).collect();
        let mut out = Vec::with_capacity(parts.len());

        for (i, part) in parts.iter().enumerate() {
            match part {
                Self::Banners {
                    primary_cut_indices,
                    panel_images,
                } => {
                    if !is_three_panel {
                        bail!("splitParts[{i}]: banners entries are only valid for three-panel layout");
                    }
                    if reject_client_file_paths {
                        if let Some(imgs) = panel_images {
                            for side in [&imgs.top, &imgs.bottom].into_iter().flatten() {
                                if side.file_path.as_deref().is_some_and(|p| !p.is_empty()) {
                                    bail!(
                                        "splitParts[{i}]: client-supplied filePath is not allowed"
                                    );
                                }
                                if side.kind != MediaSourceKind::Upload
                                    || side.media_type != MediaType::Image
                                    || side
                                        .media_id
                                        .as_deref()
                                        .map(str::trim)
                                        .unwrap_or("")
                                        .is_empty()
                                {
                                    bail!("splitParts[{i}]: invalid three-panel image source");
                                }
                            }
                        }
                    }
                    let cleaned = panel_images.as_ref().and_then(|imgs| {
                        if imgs.top.is_none() && imgs.bottom.is_none() {
                            None
                        } else {
                            Some(imgs.clone())
                        }
                    });
                    out.push(Self::Banners {
                        primary_cut_indices: primary_cut_indices.clone(),
                        panel_images: cleaned,
                    });
                }
                Self::Empty {
                    primary_cut_indices,
                } => {
                    if is_three_panel {
                        bail!("splitParts[{i}]: three-panel layout permits only banners entries");
                    }
                    out.push(Self::Empty {
                        primary_cut_indices: primary_cut_indices.clone(),
                    });
                }
                Self::Broll {
                    primary_cut_indices,
                    split_timeline,
                    sync_offset_sec,
                    loop_secondary,
                } => {
                    if is_three_panel {
                        bail!("splitParts[{i}]: three-panel layout permits only banners entries");
                    }
                    if !(1..=30).contains(&split_timeline.len()) {
                        bail!(
                            "splitParts[{i}]: splitTimeline must contain between 1 and 30 segments"
                        );
                    }
                    let norm_offset = match *sync_offset_sec {
                        Some(v) => {
                            if !v.is_finite() || !(-300.0..=300.0).contains(&v) {
                                bail!(
                                    "splitParts[{i}]: syncOffsetSec must be between -300 and 300"
                                );
                            }
                            let rounded = (v * 100.).round() / 100.;
                            (rounded.abs() >= 1e-4).then_some(rounded)
                        }
                        None => None,
                    };
                    let loop_flag = loop_secondary.unwrap_or(false);
                    let part_frames: u64 = primary_cut_indices
                        .iter()
                        .map(|&idx| {
                            MediaCutSegment::frames(
                                primary_cuts[idx].start_sec,
                                primary_cuts[idx].end_sec,
                            )
                        })
                        .sum();
                    let part_dur = part_frames as f64 / 30.;
                    let mut norm_timeline = Vec::with_capacity(split_timeline.len());
                    for (seg_idx, seg) in split_timeline.iter().enumerate() {
                        if seg.clip_id.is_empty() || !clip_ids.contains(seg.clip_id.as_str()) {
                            bail!("splitParts[{i}].splitTimeline[{seg_idx}]: unknown secondary clipId");
                        }
                        if !seg.at_start.is_finite()
                            || !seg.at_end.is_finite()
                            || seg.at_start < 0.
                            || seg.at_end < 0.
                            || seg.at_end - seg.at_start < 0.2 - 1e-9
                        {
                            bail!(
                                "splitParts[{i}].splitTimeline[{seg_idx}]: invalid segment bounds"
                            );
                        }
                        if seg_idx > 0 && seg.at_start < split_timeline[seg_idx - 1].at_end - 0.001
                        {
                            bail!("splitParts[{i}].splitTimeline[{seg_idx}]: segments must be sorted and non-overlapping");
                        }
                        if let Some(s) = seg.source_start_sec {
                            if !s.is_finite() || s < 0. {
                                bail!("splitParts[{i}].splitTimeline[{seg_idx}]: invalid sourceStartSec");
                            }
                        }
                        if let Some(e) = seg.source_end_sec {
                            let s = seg.source_start_sec.unwrap_or(0.);
                            if !e.is_finite() || e <= s + 0.05 {
                                bail!("splitParts[{i}].splitTimeline[{seg_idx}]: sourceEndSec must be > sourceStartSec + 0.05");
                            }
                        }
                        let mut at_end = seg.at_end;
                        if !loop_flag {
                            if seg.at_start >= part_dur - 1e-6 {
                                bail!("splitParts[{i}].splitTimeline[{seg_idx}]: atStart exceeds part duration");
                            }
                            if at_end > part_dur {
                                at_end = (part_dur * 1000.).round() / 1000.;
                            }
                            if at_end - seg.at_start < 0.2 - 1e-9 {
                                bail!("splitParts[{i}].splitTimeline[{seg_idx}]: segment shorter than 0.2s after clamping to part duration");
                            }
                        }
                        norm_timeline.push(SplitScreenSegment {
                            at_start: seg.at_start,
                            at_end,
                            clip_id: seg.clip_id.clone(),
                            source_start_sec: seg.source_start_sec,
                            source_end_sec: seg.source_end_sec,
                            reason: seg.reason.clone(),
                        });
                    }
                    out.push(Self::Broll {
                        primary_cut_indices: primary_cut_indices.clone(),
                        split_timeline: norm_timeline,
                        sync_offset_sec: norm_offset,
                        loop_secondary: loop_flag.then_some(true),
                    });
                }
            }
        }
        Ok(out)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualRange {
    pub start: f64,
    pub end: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_segments: Option<Vec<MediaCutSegment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub viral_score: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scores: Option<EngagementScores>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_goal_fit: Option<ClipGoal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection_reason: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub hook_variants: Vec<HookVariant>,
    #[serde(rename = "microPrompt", skip_serializing_if = "Option::is_none")]
    pub micro_prompt_badge: Option<MicroPromptBadge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub split_timeline: Option<Vec<SplitScreenSegment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_split_timeline: Option<Vec<SplitScreenSegment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub panel_images: Option<ThreePanelImages>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub split_parts: Option<Vec<SplitPart>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caption_cue_edits: Option<Vec<CaptionCueEdit>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub motion_segments: Option<Vec<MotionSegment>>,
}
impl ManualRange {
    fn from_value_checked(v: &Value) -> Result<Self> {
        if !v.is_object() {
            bail!("manual range must be an object");
        }
        let primary = first(v, &["primarySegments", "primary_segments"]);
        let (start, end, primary_segments) = if primary.is_null() {
            (
                number(&v["start"]).unwrap_or_default(),
                number(&v["end"]).unwrap_or_default(),
                None,
            )
        } else {
            let cuts: Vec<MediaCutSegment> =
                serde_json::from_value(primary.clone()).context("invalid primarySegments")?;
            let Some(cuts) = MediaCutSegment::canonicalize_list(&cuts, None) else {
                bail!("invalid primarySegments");
            };
            (
                cuts[0].start_sec,
                cuts[cuts.len() - 1].end_sec,
                (cuts.len() > 1).then_some(cuts),
            )
        };
        let raw_edits = first(v, &["captionCueEdits", "caption_cue_edits"]);
        let caption_cue_edits = if raw_edits.is_null() {
            None
        } else {
            let edits: Vec<CaptionCueEdit> =
                serde_json::from_value(raw_edits.clone()).context("invalid captionCueEdits")?;
            let normalized = CaptionCueEdit::validate_syntax_and_normalize(&edits)?;
            (!normalized.is_empty()).then_some(normalized)
        };
        let raw_motion = first(v, &["motionSegments", "motion_segments"]);
        let motion_segments = if raw_motion.is_null() {
            None
        } else {
            let segments: Vec<MotionSegment> =
                serde_json::from_value(raw_motion.clone()).context("invalid motionSegments")?;
            let total_frames =
                MediaCutSegment::total_frames(start, end, primary_segments.as_deref());
            MotionSegment::validate_list(&segments, total_frames)?;
            (!segments.is_empty()).then_some(segments)
        };
        let split_timeline: Option<Vec<SplitScreenSegment>> =
            serde_json::from_value(first(v, &["splitTimeline", "split_timeline"]).clone()).ok();
        let resolved_split_timeline: Option<Vec<SplitScreenSegment>> = serde_json::from_value(
            first(v, &["resolvedSplitTimeline", "resolved_split_timeline"]).clone(),
        )
        .ok();
        let panel_images: Option<ThreePanelImages> =
            serde_json::from_value(first(v, &["panelImages", "panel_images"]).clone()).ok();
        let raw_split_parts = first(v, &["splitParts", "split_parts"]);
        let split_parts = if raw_split_parts.is_null() {
            None
        } else {
            let parts: Vec<SplitPart> =
                serde_json::from_value(raw_split_parts.clone()).context("invalid splitParts")?;
            if parts.is_empty() || parts.len() > 30 {
                bail!("splitParts must contain between 1 and 30 entries");
            }
            if split_timeline.as_ref().is_some_and(|t| !t.is_empty())
                || panel_images
                    .as_ref()
                    .is_some_and(|p| p.top.is_some() || p.bottom.is_some())
            {
                bail!("splitParts is mutually exclusive with splitTimeline and panelImages");
            }
            Some(parts)
        };
        Ok(Self {
            start,
            end,
            primary_segments,
            title: text(&v["title"], 70),
            reason: text(&v["reason"], 200),
            hook_text: text(first(v, &["hookText", "hook_text"]), 80).map(|s| s.trim_end().into()),
            viral_score: score_from_value(first(v, &["viralScore", "viral_score"])),
            scores: EngagementScores::from_value(&v["scores"]),
            primary_goal_fit: ClipGoal::from_value(first(
                v,
                &["primaryGoalFit", "primary_goal_fit"],
            )),
            selection_reason: single_line(first(v, &["selectionReason", "selection_reason"]), 200),
            hook_variants: HookVariant::list_from_value(first(
                v,
                &["hookVariants", "hook_variants"],
            )),
            micro_prompt_badge: MicroPromptBadge::from_payload(v),
            split_timeline,
            resolved_split_timeline,
            panel_images,
            split_parts,
            caption_cue_edits,
            motion_segments,
        })
    }

    fn from_value(v: &Value) -> Option<Self> {
        Self::from_value_checked(v).ok()
    }
}
tolerant!(ManualRange, ManualRange::from_value);

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct NormalizedCrop {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl NormalizedCrop {
    fn is_valid(self) -> bool {
        [self.x, self.y, self.w, self.h]
            .into_iter()
            .all(|v| (0.0..=1.0).contains(&v))
            && self.w > 0.
            && self.h > 0.
            && self.x + self.w <= 1. + 1e-9
            && self.y + self.h <= 1. + 1e-9
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct FacecamLayout {
    pub facecam: NormalizedCrop,
    pub content: NormalizedCrop,
    pub ratio: f64,
    #[serde(default)]
    pub swap: bool,
}

impl FacecamLayout {
    pub fn is_valid(self) -> bool {
        self.facecam.is_valid() && self.content.is_valid() && self.ratio > 0. && self.ratio < 1.
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobParams {
    pub clip_count: usize,
    pub target_duration_sec: f64,
}
impl Default for JobParams {
    fn default() -> Self {
        Self {
            clip_count: 3,
            target_duration_sec: 45.,
        }
    }
}
impl JobParams {
    fn from_value(v: &Value) -> Self {
        Self {
            clip_count: (number(first(v, &["clipCount", "clip_count"])).unwrap_or(3.) as usize)
                .max(1),
            target_duration_sec: number(first(v, &["targetDurationSec", "target_duration_sec"]))
                .map(|duration| if duration > 0. { duration } else { 1. })
                .unwrap_or(45.),
        }
    }
}
tolerant!(JobParams, |v| Some(JobParams::from_value(v)));

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptSource {
    #[default]
    Youtube,
    Auto,
    LiveChatStt,
}

impl TranscriptSource {
    fn from_value(value: &Value) -> Self {
        match value
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "auto" => Self::Auto,
            "live_chat_stt" => Self::LiveChatStt,
            _ => Self::Youtube,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct SourceWindow {
    pub start: f64,
    pub end: f64,
}
impl SourceWindow {
    pub fn overlaps(self, start: f64, end: f64) -> bool {
        self.start < end && start < self.end
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobData {
    pub job_id: String,
    pub url: String,
    #[serde(skip)]
    pub editor_source_cache_scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editor_timeline_version: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editor_caption_source: Option<EditorCaptionSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editor_caption_prep: Option<EditorCaptionPrepJob>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editor_composition_prep: Option<EditorCompositionPrepJob>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editor_composition_analysis: Option<EditorCompositionAnalysis>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live_stream_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_source: Option<PrimaryMediaSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub split_screen: Option<SplitScreenConfig>,
    pub mode: JobMode,
    pub reframe: ReframeMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_crop: Option<FreeCrop>,
    pub captions: bool,
    pub two_speakers: bool,
    pub facecam: bool,
    pub aspect_ratio: AspectRatio,
    pub caption_language: String,
    #[serde(flatten)]
    pub caption_options: CaptionOptions,
    pub transcript_source: TranscriptSource,
    pub custom_hashtags: Vec<String>,
    pub max_source_sec: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub render_deadline_ms: Option<u64>,
    /// Render budget in milliseconds; worker stamps `render_deadline_ms` at job pickup.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub render_budget_ms: Option<u64>,
    pub description: Option<String>,
    pub params: JobParams,
    pub ranges: Vec<ManualRange>,
    pub caption_style: Option<CaptionStyle>,
    pub watermark: Option<Watermark>,
    pub watermarks: Vec<Watermark>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_watermark: Option<SourceWatermark>,
    pub outro: Option<Outro>,
    pub hook_banner: bool,
    pub hook_template: HookTemplate,
    pub hook_motion: HookMotion,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_display_mode: Option<HookDisplayMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_overlay_duration: Option<HookOverlayDuration>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_overlay_position: Option<HookOverlayPosition>,
    #[serde(rename = "microPrompt", skip_serializing_if = "Option::is_none")]
    pub micro_prompt_badge: Option<MicroPromptBadge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub youtube_category_id: Option<String>,
    /// Explicit manual hook text; an empty string suppresses title fallback.
    #[serde(rename = "hookText", skip_serializing_if = "Option::is_none")]
    pub hook_text_override: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub facecam_layout: Option<FacecamLayout>,
    pub normalize_audio: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_file_prefix: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub manual_range_slots: Vec<usize>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub excluded_moments: Vec<SourceWindow>,
}
impl Default for JobData {
    fn default() -> Self {
        Self {
            job_id: String::new(),
            url: String::new(),
            editor_source_cache_scope: None,
            editor_timeline_version: None,
            editor_caption_source: None,
            editor_caption_prep: None,
            editor_composition_prep: None,
            editor_composition_analysis: None,
            live_stream_id: None,
            primary_source: None,
            split_screen: None,
            mode: JobMode::Auto,
            reframe: ReframeMode::default(),
            free_crop: None,
            captions: true,
            two_speakers: false,
            facecam: false,
            aspect_ratio: AspectRatio::Portrait,
            caption_language: "auto".into(),
            caption_options: CaptionOptions::default(),
            transcript_source: TranscriptSource::default(),
            custom_hashtags: vec![],
            max_source_sec: None,
            render_deadline_ms: None,
            render_budget_ms: None,
            description: None,
            params: JobParams::default(),
            ranges: vec![],
            caption_style: None,
            watermark: None,
            watermarks: vec![],
            source_watermark: None,
            outro: None,
            hook_banner: false,
            hook_template: HookTemplate::default(),
            hook_motion: HookMotion::default(),
            hook_display_mode: Some(HookDisplayMode::LiveOverlay),
            hook_overlay_duration: None,
            hook_overlay_position: None,
            micro_prompt_badge: None,
            youtube_category_id: None,
            hook_text_override: None,
            facecam_layout: None,
            normalize_audio: true,
            clip_file_prefix: None,
            manual_range_slots: vec![],
            excluded_moments: vec![],
        }
    }
}
impl JobData {
    pub fn from_json(v: Value) -> Result<Self> {
        if !v.is_object() {
            bail!("data job harus object");
        }
        let get = |k: &[&str]| first(&v, k);
        let required = |keys: &[&str]| {
            get(keys)
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| anyhow!("{} wajib diisi", keys[0]))
        };
        let parse_enum = |key: &str, d: &str| {
            let raw = &v[key];
            if raw.is_null() {
                d.to_owned()
            } else {
                raw.as_str()
                    .map(|s| s.trim().to_lowercase())
                    .unwrap_or_else(|| raw.to_string())
            }
        };
        let mode = match parse_enum("mode", "auto").as_str() {
            "auto" => JobMode::Auto,
            "manual" => JobMode::Manual,
            s => bail!("mode tidak dikenal: {s:?} (pakai auto/manual)"),
        };
        let reframe = match parse_enum("reframe", "center_crop").as_str() {
            "center_crop" => ReframeMode::CenterCrop,
            "face_tracking" => ReframeMode::FaceTracking,
            "black_bars" => ReframeMode::BlackBars,
            "blurred_fill" => ReframeMode::BlurredFill,
            "free_crop" => ReframeMode::FreeCrop,
            s => bail!(
                "reframe tidak dikenal: {s:?} (center_crop/face_tracking/black_bars/blurred_fill/free_crop)"
            ),
        };
        let list = |v: &Value| {
            v.as_array()
                .into_iter()
                .flatten()
                .filter_map(Watermark::from_value)
                .take(WATERMARK_MAX_PER_JOB)
                .collect::<Vec<_>>()
        };
        let mut watermarks = list(&v["watermarks"]);
        if watermarks.is_empty() {
            watermarks = list(&v["watermark"]);
            if watermarks.is_empty() {
                watermarks.extend(Watermark::from_value(&v["watermark"]));
            }
        }
        let hook_text = get(&["hookText", "hook_text"]);
        let hook_text_override = if hook_text.is_null() {
            None
        } else {
            Some(
                cut(
                    hook_text
                        .as_str()
                        .context("hookText must be a string")?
                        .trim(),
                    80,
                )
                .trim_end()
                .to_owned(),
            )
        };
        let facecam_layout: Option<FacecamLayout> =
            serde_json::from_value(get(&["facecamLayout", "facecam_layout"]).clone())
                .context("invalid facecamLayout")?;
        let editor_timeline_version =
            match get(&["editorTimelineVersion", "editor_timeline_version"]) {
                Value::Null => None,
                val => match val.as_u64() {
                    Some(1) => Some(1_u8),
                    _ => bail!("unsupported editorTimelineVersion"),
                },
            };
        let parsed_primary_source = primary_source(&v);
        let known_source_duration = parsed_primary_source
            .as_ref()
            .and_then(|s| s.duration_sec)
            .filter(|d| d.is_finite() && *d > 0.);
        let editor_caption_source: Option<EditorCaptionSource> =
            match get(&["editorCaptionSource", "editor_caption_source"]) {
                Value::Null => None,
                val => {
                    let parsed: EditorCaptionSource = serde_json::from_value(val.clone())
                        .context("invalid editorCaptionSource")?;
                    parsed.validate(known_source_duration)?;
                    Some(parsed)
                }
            };
        let editor_caption_prep: Option<EditorCaptionPrepJob> =
            match get(&["editorCaptionPrep", "editor_caption_prep"]) {
                Value::Null => None,
                val => {
                    let prep: EditorCaptionPrepJob =
                        serde_json::from_value(val.clone()).context("invalid editorCaptionPrep")?;
                    if prep.ranges.is_empty() || prep.ranges.len() > 30 {
                        bail!("editorCaptionPrep.ranges must contain 1 to 30 ranges");
                    }
                    let mut total_sec = 0_f64;
                    for (i, r) in prep.ranges.iter().enumerate() {
                        if !r.start_sec.is_finite()
                            || !r.end_sec.is_finite()
                            || r.start_sec < 0.
                            || r.end_sec <= r.start_sec
                            || (i > 0 && r.start_sec < prep.ranges[i - 1].end_sec - 0.001)
                            || known_source_duration.is_some_and(|d| r.end_sec > d + 0.05)
                        {
                            bail!("invalid editorCaptionPrep.ranges[{i}]");
                        }
                        total_sec += r.end_sec - r.start_sec;
                    }
                    if total_sec > 1800. + 1e-6 {
                        bail!("editorCaptionPrep total span exceeds 1800 seconds");
                    }
                    Some(prep)
                }
            };
        let editor_composition_prep: Option<EditorCompositionPrepJob> =
            match get(&["editorCompositionPrep", "editor_composition_prep"]) {
                Value::Null => None,
                val => Some(
                    serde_json::from_value(val.clone()).context("invalid editorCompositionPrep")?,
                ),
            };
        if editor_caption_prep.is_some() && editor_composition_prep.is_some() {
            bail!("editorCaptionPrep and editorCompositionPrep are mutually exclusive");
        }
        let editor_composition_analysis: Option<EditorCompositionAnalysis> =
            match get(&["editorCompositionAnalysis", "editor_composition_analysis"]) {
                Value::Null => None,
                val => Some(
                    serde_json::from_value(val.clone())
                        .context("invalid editorCompositionAnalysis")?,
                ),
            };
        let captions_enabled = boolean(&v["captions"], true);
        let mut ranges = Vec::new();
        for item in v["ranges"].as_array().into_iter().flatten() {
            let strict_timeline = editor_timeline_version.is_some()
                || editor_composition_prep.is_some()
                || !first(item, &["motionSegments", "motion_segments"]).is_null()
                || !first(item, &["captionCueEdits", "caption_cue_edits"]).is_null()
                || (mode == JobMode::Manual
                    && !first(item, &["primarySegments", "primary_segments"]).is_null());
            match ManualRange::from_value_checked(item) {
                Ok(range) => {
                    if editor_timeline_version == Some(1) && range.primary_segments.is_none() {
                        if !range.start.is_finite()
                            || !range.end.is_finite()
                            || range.start < 0.
                            || range.end - range.start < 0.2 - 1e-9
                            || MediaCutSegment::frames(range.start, range.end) < 6
                        {
                            bail!("editor range must be at least 0.2 seconds and 6 frames");
                        }
                    }
                    if let Some(edits) = range.caption_cue_edits.as_deref() {
                        if let Some(source) = &editor_caption_source {
                            source.validate_edits(edits, known_source_duration)?;
                            let edl = MediaCutSegment::effective_cuts(
                                range.start,
                                range.end,
                                range.primary_segments.as_deref(),
                            );
                            if captions_enabled && !source.covers_edl(&edl) {
                                bail!("caption_source_incomplete");
                            }
                        } else if captions_enabled {
                            bail!("caption_source_incomplete");
                        } else {
                            bail!("captionCueEdits requires editorCaptionSource");
                        }
                    }
                    ranges.push(range);
                }
                Err(err) if strict_timeline => return Err(err),
                Err(_) => {}
            }
        }
        if (hook_text_override.is_some()
            || facecam_layout.is_some()
            || editor_timeline_version.is_some()
            || editor_composition_prep.is_some())
            && (mode != JobMode::Manual || ranges.len() != 1)
        {
            bail!("editor options require a single manual range");
        }
        if facecam_layout.is_some_and(|layout| !layout.is_valid()) {
            bail!("invalid normalized facecamLayout");
        }
        let raw_free_crop = &v["freeCrop"];
        let parsed_free_crop = FreeCrop::from_value(raw_free_crop);
        if FreeCrop::is_layered_input(raw_free_crop) && parsed_free_crop.is_none() {
            bail!("freeCrop layers tidak valid (harus 1-4 layer dalam rentang 0..=1)");
        }
        Ok(Self {
            job_id: required(&["jobId", "job_id"])?,
            url: payload_url(&v, false).ok_or_else(|| anyhow!("url wajib diisi"))?,
            live_stream_id: match v.get("liveStreamId").filter(|id| !id.is_null()) {
                Some(id) => Some(
                    id.as_str()
                        .filter(|id| crate::live::valid_broadcast(id))
                        .ok_or_else(|| anyhow!("Invalid YouTube DVR stream ID"))?
                        .to_owned(),
                ),
                None => None,
            },
            editor_source_cache_scope: v["editorSourceCacheScope"]
                .as_str()
                .filter(|scope| scope.starts_with("workspace:") && scope.len() > "workspace:".len())
                .map(str::to_owned),
            editor_timeline_version,
            editor_caption_source,
            editor_caption_prep,
            editor_composition_prep,
            editor_composition_analysis,
            primary_source: parsed_primary_source,
            split_screen: serde_json::from_value(get(&["splitScreen", "split_screen"]).clone())?,
            mode,
            reframe,
            free_crop: if reframe == ReframeMode::FreeCrop {
                parsed_free_crop
            } else {
                None
            },
            captions: boolean(&v["captions"], true),
            two_speakers: boolean(get(&["twoSpeakers", "two_speakers"]), false),
            facecam: boolean(&v["facecam"], false),
            aspect_ratio: serde_json::from_value(Value::String(
                get(&["aspectRatio", "aspect_ratio"])
                    .as_str()
                    .unwrap_or("")
                    .trim()
                    .into(),
            ))
            .unwrap_or_default(),
            caption_language: to_caption_language(get(&["captionLanguage", "caption_language"])),
            caption_options: CaptionOptions::from_value(&v),
            transcript_source: TranscriptSource::from_value(get(&[
                "transcriptSource",
                "transcript_source",
            ])),
            custom_hashtags: to_custom_hashtags(get(&["customHashtags", "custom_hashtags"])),
            max_source_sec: max_source(get(&["maxSourceSec", "max_source_sec"])),
            render_deadline_ms: number(get(&["renderDeadlineMs", "render_deadline_ms"]))
                .filter(|n| *n > 0.)
                .map(|n| n as u64),
            render_budget_ms: number(get(&["renderBudgetMs", "render_budget_ms"]))
                .filter(|n| *n > 0.)
                .map(|n| n as u64),
            description: text(&v["description"], 500),
            params: JobParams::from_value(&v["params"]),
            ranges,
            caption_style: CaptionStyle::from_value(get(&["captionStyle", "caption_style"])),
            watermark: watermarks.first().cloned(),
            watermarks,
            source_watermark: SourceWatermark::from_value(get(&[
                "sourceWatermark",
                "source_watermark",
            ])),
            outro: Outro::from_value(&v["outro"]),
            hook_banner: boolean(get(&["hookBanner", "hook_banner"]), false),
            hook_template: HookTemplate::from_value(get(&["hookTemplate", "hook_template"])),
            hook_motion: HookMotion::from_value(get(&["hookMotion", "hook_motion"])),
            hook_display_mode: HookDisplayMode::from_value(get(&[
                "hookDisplayMode",
                "hook_display_mode",
            ])),
            hook_overlay_duration: HookOverlayDuration::from_value(get(&[
                "hookOverlayDuration",
                "hook_overlay_duration",
            ])),
            hook_overlay_position: serde_json::from_value(
                get(&["hookOverlayPosition", "hook_overlay_position"]).clone(),
            )
            .context("invalid hookOverlayPosition")?,
            micro_prompt_badge: MicroPromptBadge::from_payload(&v),
            youtube_category_id: youtube_category(get(&[
                "youtubeCategoryId",
                "youtube_category_id",
            ])),
            hook_text_override,
            facecam_layout,
            normalize_audio: boolean(get(&["normalizeAudio", "normalize_audio"]), true),
            clip_file_prefix: get(&["clipFilePrefix", "clip_file_prefix"])
                .as_str()
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && s.len() <= 24
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                })
                .map(str::to_owned),
            manual_range_slots: serde_json::from_value(v["manualRangeSlots"].clone())
                .unwrap_or_default(),
            excluded_moments: serde_json::from_value::<Vec<SourceWindow>>(
                v["excludedMoments"].clone(),
            )
            .unwrap_or_default()
            .into_iter()
            .filter(|window| window.start >= 0. && window.end > window.start)
            .collect(),
        })
    }

    /// Absolute render deadline for worker budgeting. Editor cloud jobs send a budget duration
    /// so the clock starts when the worker picks the job up, not when it was enqueued.
    pub fn render_deadline_at_pickup(&self) -> Option<u64> {
        if let Some(budget_ms) = self.render_budget_ms {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .ok()?
                .as_millis()
                .min(u128::from(u64::MAX)) as u64;
            return Some(now.saturating_add(budget_ms));
        }
        self.render_deadline_ms
    }
}
impl<'de> Deserialize<'de> for JobData {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Self::from_json(Value::deserialize(d)?).map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct WordTiming {
    pub start: f64,
    pub end: f64,
    pub text: String,
}
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TranscriptCue {
    pub start: f64,
    pub end: f64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub words: Vec<WordTiming>,
}
impl TranscriptCue {
    pub fn duration(&self) -> f64 {
        (self.end - self.start).max(0.)
    }
}
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Moment {
    pub start: f64,
    pub end: f64,
    pub title: String,
    #[serde(default)]
    pub reason: String,
    #[serde(alias = "viral_score", skip_serializing_if = "Option::is_none")]
    pub viral_score: Option<u32>,
    #[serde(alias = "hook_text", skip_serializing_if = "Option::is_none")]
    pub hook_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scores: Option<EngagementScores>,
    #[serde(alias = "primary_goal_fit", skip_serializing_if = "Option::is_none")]
    pub primary_goal_fit: Option<ClipGoal>,
    #[serde(alias = "selection_reason", skip_serializing_if = "Option::is_none")]
    pub selection_reason: Option<String>,
    #[serde(
        default,
        alias = "hook_variants",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub hook_variants: Vec<HookVariant>,
}
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PlatformCaption {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub caption: String,
    pub hashtags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cta_line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_comment: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cta_goal: Option<ClipGoal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
}
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PlatformCaptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub youtube: Option<PlatformCaption>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tiktok: Option<PlatformCaption>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instagram: Option<PlatformCaption>,
}
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipResult {
    pub title: String,
    #[serde(serialize_with = "rounded::<2,_>")]
    pub start: f64,
    #[serde(serialize_with = "rounded::<2,_>")]
    pub end: f64,
    pub file: String,
    #[serde(skip_serializing_if = "empty_option")]
    pub caption: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hashtags: Vec<String>,
    #[serde(serialize_with = "transcript", skip_serializing_if = "no_transcript")]
    pub transcript: Option<String>,
    #[serde(alias = "viral_score", skip_serializing_if = "Option::is_none")]
    pub viral_score: Option<u32>,
    #[serde(alias = "hook_text", skip_serializing_if = "Option::is_none")]
    pub hook_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scores: Option<EngagementScores>,
    #[serde(alias = "primary_goal_fit", skip_serializing_if = "Option::is_none")]
    pub primary_goal_fit: Option<ClipGoal>,
    #[serde(alias = "selection_reason", skip_serializing_if = "Option::is_none")]
    pub selection_reason: Option<String>,
    #[serde(
        default,
        alias = "hook_variants",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub hook_variants: Vec<HookVariant>,
    #[serde(
        rename = "microPrompt",
        alias = "microPromptBadge",
        skip_serializing_if = "Option::is_none"
    )]
    pub micro_prompt_badge: Option<MicroPromptBadge>,
    #[serde(alias = "platform_captions", skip_serializing_if = "Option::is_none")]
    pub platform_captions: Option<PlatformCaptions>,
    #[serde(
        default,
        alias = "manual_range_index",
        skip_serializing_if = "Option::is_none"
    )]
    pub manual_range_index: Option<usize>,
    #[serde(
        default,
        alias = "editor_caption_source",
        skip_serializing_if = "Option::is_none"
    )]
    pub editor_caption_source: Option<EditorCaptionSource>,
    #[serde(
        default,
        alias = "resolved_split_timeline",
        skip_serializing_if = "Option::is_none"
    )]
    pub resolved_split_timeline: Option<Vec<SplitScreenSegment>>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobProgress {
    pub stage: String,
    #[serde(serialize_with = "percent")]
    pub percent: f64,
    #[serde(default, skip_serializing_if = "empty")]
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip: Option<ClipResult>,
}
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobResult {
    pub clips: Vec<ClipResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor_caption_source: Option<EditorCaptionSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor_composition: Option<EditorCompositionJobResult>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameRequest {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live_stream_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_source: Option<PrimaryMediaSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub split_screen: Option<SplitScreenConfig>,
    pub at_sec: f64,
    pub out_path: String,
    pub source_preview: bool,
    pub aspect_ratio: AspectRatio,
    pub reframe: ReframeMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_crop: Option<FreeCrop>,
    pub two_speakers: bool,
    pub facecam: bool,
    pub captions: bool,
    pub caption_sample: String,
    pub hook_banner: bool,
    pub caption_style: Option<CaptionStyle>,
}
fn truthy(v: &Value) -> bool {
    match v {
        Value::String(s) => !s.is_empty(),
        _ => boolean(v, false),
    }
}
tolerant!(FrameRequest, |v: &Value| {
    let get = |keys: &[&str]| first(v, keys);
    let at_sec = number(get(&["atSec", "at_sec"])).filter(|n| *n >= 0.)?;
    let url = payload_url(v, true)?;
    let out_path = get(&["outPath", "out_path"])
        .as_str()
        .filter(|s| !s.is_empty())?
        .into();
    let aspect_ratio =
        serde_json::from_value(get(&["aspectRatio", "aspect_ratio"]).clone()).ok()?;
    let live_stream_id = match &v["liveStreamId"] {
        Value::Null => None,
        id => Some(
            id.as_str()
                .filter(|id| crate::live::valid_broadcast(id))?
                .to_owned(),
        ),
    };
    let raw_free_crop = &v["freeCrop"];
    let free_crop = FreeCrop::from_value(raw_free_crop);
    if FreeCrop::is_layered_input(raw_free_crop) && free_crop.is_none() {
        return None;
    }
    Some(Self {
        url,
        live_stream_id,
        primary_source: primary_source(v),
        split_screen: serde_json::from_value(get(&["splitScreen", "split_screen"]).clone()).ok()?,
        at_sec,
        out_path,
        source_preview: boolean(&v["sourcePreview"], false),
        aspect_ratio,
        free_crop,
        reframe: serde_json::from_value(v["reframe"].clone()).unwrap_or_default(),
        two_speakers: truthy(get(&["twoSpeakers", "two_speakers"])),
        facecam: truthy(&v["facecam"]),
        captions: truthy(&v["captions"]),
        caption_sample: get(&["captionSample", "caption_sample"])
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("Sample caption")
            .into(),
        hook_banner: boolean(get(&["hookBanner", "hook_banner"]), false),
        caption_style: CaptionStyle::from_value(get(&["captionStyle", "caption_style"])),
    })
});
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameResult {
    pub file: String,
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_height: Option<u32>,
    #[serde(alias = "at_sec")]
    pub at_sec: f64,
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRequest {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_source: Option<PrimaryMediaSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub split_screen: Option<SplitScreenConfig>,
    #[serde(flatten)]
    pub params: JobParams,
    pub description: Option<String>,
    pub max_source_sec: Option<u32>,
    pub transcript_source: TranscriptSource,
    pub caption_language: String,
    #[serde(flatten)]
    pub caption_options: CaptionOptions,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_display_mode: Option<HookDisplayMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_overlay_duration: Option<HookOverlayDuration>,
    #[serde(rename = "microPrompt", skip_serializing_if = "Option::is_none")]
    pub micro_prompt_badge: Option<MicroPromptBadge>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub youtube_category_id: Option<String>,
}
tolerant!(PreviewRequest, |v: &Value| Some(Self {
    url: payload_url(v, false)?,
    primary_source: primary_source(v),
    split_screen: serde_json::from_value(first(v, &["splitScreen", "split_screen"]).clone())
        .ok()?,
    params: JobParams::from_value(v),
    description: text(&v["description"], 500),
    max_source_sec: max_source(first(v, &["maxSourceSec", "max_source_sec"])),
    transcript_source: TranscriptSource::from_value(first(
        v,
        &["transcriptSource", "transcript_source"]
    )),
    caption_language: to_caption_language(first(v, &["captionLanguage", "caption_language"])),
    caption_options: CaptionOptions::from_value(v),
    hook_display_mode: HookDisplayMode::from_value(first(
        v,
        &["hookDisplayMode", "hook_display_mode"]
    )),
    hook_overlay_duration: HookOverlayDuration::from_value(first(
        v,
        &["hookOverlayDuration", "hook_overlay_duration"]
    )),
    micro_prompt_badge: MicroPromptBadge::from_payload(v),
    youtube_category_id: youtube_category(first(v, &["youtubeCategoryId", "youtube_category_id"])),
}));
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewResult {
    pub candidates: Vec<PreviewCandidate>,
    pub cues: Vec<TranscriptCue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broll_summaries: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PreviewCandidate {
    #[serde(flatten)]
    pub moment: Moment,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub split_timeline: Option<Vec<SplitScreenSegment>>,
}

pub type PreviewJobData = PreviewRequest;
pub type FrameJobData = FrameRequest;
pub type PreviewJobResult = PreviewResult;
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptionRequest {
    pub title: String,
    pub transcript: Option<String>,
    pub current_caption: Option<String>,
    pub description: Option<String>,
    pub language: String,
    pub custom_hashtags: Vec<String>,
    #[serde(flatten)]
    pub caption_options: CaptionOptions,
}
impl Default for CaptionRequest {
    fn default() -> Self {
        Self::from_value(&Value::Null)
    }
}
impl CaptionRequest {
    pub fn from_value(v: &Value) -> Self {
        let clean = |keys: &[&str], n| text(first(v, keys), n).map(|s| s.trim().to_owned());
        Self {
            title: clean(&["title"], 200).unwrap_or_default(),
            transcript: clean(&["transcript"], CLIP_TRANSCRIPT_MAX),
            current_caption: clean(&["currentCaption", "current_caption"], 2200),
            description: clean(&["description"], 500),
            language: to_caption_language(&v["language"]),
            custom_hashtags: to_custom_hashtags(first(v, &["customHashtags", "custom_hashtags"])),
            caption_options: CaptionOptions::from_value(v),
        }
    }
}
tolerant!(CaptionRequest, |v| Some(CaptionRequest::from_value(v)));
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptionResult {
    pub caption: String,
    #[serde(default)]
    pub hashtags: Vec<String>,
    #[serde(alias = "platform_captions", skip_serializing_if = "Option::is_none")]
    pub platform_captions: Option<PlatformCaptions>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateImageRequest {
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect_ratio: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_model: Option<String>,
    pub out_path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateImageResult {
    pub file: String,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindMomentRequest {
    #[serde(default)]
    pub kind: MediaSourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_duration_sec: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindMomentResult {
    pub start_sec: f64,
    pub end_sec: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureFrameRequest {
    #[serde(default)]
    pub kind: MediaSourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    pub at_sec: f64,
    pub out_path: String,
}

/// Source footage for the clip editor monitor, so crops are drawn on the original source frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorSourceRequest {
    pub url: String,
    pub start_sec: f64,
    pub end_sec: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segments: Option<Vec<MediaCutSegment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor_source_cache_scope: Option<String>,
    pub out_path: String,
}

impl EditorSourceRequest {
    pub fn expected_duration_sec(&self) -> f64 {
        if let Some(segs) = self.segments.as_deref().filter(|s| !s.is_empty()) {
            segs.iter()
                .map(|s| {
                    if s.start_sec.is_finite() && s.end_sec.is_finite() && s.end_sec > s.start_sec {
                        s.end_sec - s.start_sec
                    } else {
                        0.
                    }
                })
                .sum()
        } else if self.start_sec.is_finite()
            && self.end_sec.is_finite()
            && self.end_sec > self.start_sec
        {
            self.end_sec - self.start_sec
        } else {
            0.
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorSourceResult {
    pub file: String,
    pub duration_sec: f64,
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_display_width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_display_height: Option<u32>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub source_display_pre_encode: bool,
    #[serde(default)]
    pub reached_eof: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_segments: Option<Vec<EditorSourceSegmentMap>>,
}

pub fn editor_source_attempt_budget(span_sec: f64) -> std::time::Duration {
    let span = if span_sec.is_finite() && span_sec > 0.0 {
        span_sec
    } else {
        0.0
    };
    let secs = (60.0 + span * 0.7).ceil() as u64;
    std::time::Duration::from_secs(secs.clamp(180, 1320))
}

pub fn editor_source_work_budget(span_sec: f64) -> std::time::Duration {
    let attempt = editor_source_attempt_budget(span_sec).as_secs();
    std::time::Duration::from_secs(attempt * 2 + 90)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EditorSourceErrorKind {
    Timeout,
    Truncated,
    LiveUnsupported,
    InvalidRange,
    DownloadFailed,
    Cancelled,
}

impl EditorSourceErrorKind {
    pub const fn as_code(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Truncated => "truncated",
            Self::LiveUnsupported => "live_unsupported",
            Self::InvalidRange => "invalid_range",
            Self::DownloadFailed => "download_failed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EditorSourceStage {
    Validate,
    Direct,
    Fallback,
    Outer,
}

impl EditorSourceStage {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Validate => "validate",
            Self::Direct => "direct",
            Self::Fallback => "fallback",
            Self::Outer => "outer",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct EditorSourceError {
    pub kind: EditorSourceErrorKind,
    pub stage: EditorSourceStage,
    pub requested_sec: f64,
    pub actual_sec: Option<f64>,
    pub source_duration_sec: Option<f64>,
    pub elapsed_sec: f64,
    pub note: Option<&'static str>,
}

impl std::fmt::Display for EditorSourceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "editor_source_error:kind={} stage={} requested={:.3} actual={} source={} elapsed={:.2}s",
            self.kind.as_code(),
            self.stage.as_str(),
            self.requested_sec,
            self.actual_sec
                .map(|v| format!("{v:.3}"))
                .unwrap_or_else(|| "none".to_owned()),
            self.source_duration_sec
                .map(|v| format!("{v:.3}"))
                .unwrap_or_else(|| "none".to_owned()),
            self.elapsed_sec,
        )?;
        if let Some(note) = self.note {
            write!(f, " note={note}")?;
        }
        Ok(())
    }
}

impl std::error::Error for EditorSourceError {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureFrameResult {
    pub file: String,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn split_screen_payloads_match_shared_wire_contract() {
        let raw = json!({"jobId":"j","primarySource":{"kind":"upload","mediaId":"m","filePath":"media/example.mp4","durationSec":null},"splitScreen":{"enabled":true,"ratio":"40:60","swap":true,"primaryFit":"contain_blur","clips":[{"id":"b1","kind":"clip","clipId":"c1","label":"Crowd","description":null}]},"atSec":1,"outPath":".frames/test.jpg","aspectRatio":"9:16","ranges":[{"start":0,"end":4,"splitTimeline":[{"atStart":0,"atEnd":4,"clipId":"b1"}]}]});
        let job = JobData::from_json(raw.clone()).unwrap();
        let preview: PreviewJobData = serde_json::from_value(raw.clone()).unwrap();
        let frame: FrameJobData = serde_json::from_value(raw).unwrap();
        assert_eq!(preview.primary_source, job.primary_source);
        assert_eq!(frame.split_screen, job.split_screen);
        let wire = serde_json::to_value(job).unwrap();
        assert_eq!(wire["primarySource"]["filePath"], "media/example.mp4");
        assert_eq!(wire["splitScreen"]["ratio"], "40:60");
        assert_eq!(wire["splitScreen"]["primaryFit"], "contain_blur");
        assert_eq!(wire["splitScreen"]["matchMode"], "auto");
        assert_eq!(wire["ranges"][0]["splitTimeline"][0]["clipId"], "b1");
        let result = json!({"candidates":[{"start":0.,"end":4.,"title":"example","reason":"example","splitTimeline":[{"atStart":0.,"atEnd":4.,"clipId":"b1"}]}],"cues":[],"brollSummaries":{"b1":"The crowd cheers."}});
        let decoded: PreviewJobResult = serde_json::from_value(result.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), result);
        let old: PreviewJobResult =
            serde_json::from_value(json!({"candidates":[],"cues":[]})).unwrap();
        assert!(old.broll_summaries.is_none());
    }

    #[test]
    fn job_params_preserve_fractional_editor_duration() {
        let params: JobParams = serde_json::from_value(json!({
            "clipCount": 1, "targetDurationSec": 0.65,
        }))
        .unwrap();
        assert_eq!(params.target_duration_sec, 0.65);
    }

    #[test]
    fn job_tolerates_aliases_and_canonicalizes_watermarks() {
        let j:JobData=serde_json::from_value(json!({"job_id":"test","url":"local","mode":" MANUAL ","reframe":"black_bars","aspectRatio":"unknown","normalize_audio":"off","twoSpeakers":"no","params":{"clip_count":"0","targetDurationSec":0},"max_source_sec":"60.9","watermark":[null,{"file_path":" Test.MOV ","x":2,"opacity":"nan","chroma_key":{"similarity":0,"blend":4}}],"customHashtags":" #Bola, BOla #a-b café"})).unwrap();
        assert_eq!(j.mode, JobMode::Manual);
        assert_eq!(j.aspect_ratio.output_size(), (1080, 1920));
        assert!(!j.normalize_audio && !j.two_speakers && j.captions);
        assert_eq!(j.max_source_sec, Some(60));
        assert_eq!(j.params.clip_count, 1);
        assert_eq!(j.params.target_duration_sec, 1.);
        assert_eq!(j.custom_hashtags, ["Bola", "ab", "café"]);
        let wm = j.watermark.as_ref().unwrap();
        assert_eq!(j.watermarks[0], *wm);
        assert!(wm.is_video());
        assert_eq!((wm.x, wm.opacity), (1., 1.));
        assert_eq!(wm.chroma_key.as_ref().unwrap().similarity, 0.01);
        assert_eq!(wm.chroma_key.as_ref().unwrap().blend, 0.5);

        let raw = json!({"filePath": "text.png", "x": 0.2, "text": {"content": "Hello"}});
        let overlay = Watermark::from_value(&raw).unwrap();
        assert_eq!(overlay.file_path, "text.png");
        assert_eq!(overlay.x, 0.2);
        assert!(serde_json::to_value(overlay).unwrap().get("text").is_none());
    }
    #[test]
    fn editor_fields_require_single_manual_range_and_valid_layout() {
        let mut raw = json!({
            "jobId": "edit", "url": "https://example.com", "mode": "manual",
            "ranges": [{"start": 1, "end": 2}], "hookText": "  ",
            "facecamLayout": {
                "facecam": {"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.6},
                "content": {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0},
                "ratio": 0.4, "swap": true,
            },
        });
        let job = JobData::from_json(raw.clone()).unwrap();
        assert_eq!(job.hook_text_override.as_deref(), Some(""));
        assert_eq!(
            serde_json::to_value(job).unwrap()["facecamLayout"],
            raw["facecamLayout"]
        );
        raw["mode"] = json!("auto");
        assert!(JobData::from_json(raw.clone()).is_err());
        raw["mode"] = json!("manual");
        raw["facecamLayout"]["facecam"]["x"] = json!(0.8);
        assert!(JobData::from_json(raw.clone()).is_err());
        raw["facecamLayout"] = Value::Null;
        raw["ranges"] = json!([{"start": 1, "end": 2}, {"start": 3, "end": 4}]);
        assert!(JobData::from_json(raw).is_err());
        let multi = json!({
            "jobId": "hooks", "url": "https://example.com", "mode": "manual",
            "ranges": [
                {"start": 1, "end": 2, "hookText": "  Keep me  "},
                {"start": 3, "end": 4, "hookText": "   "},
                {"start": 5, "end": 6}
            ],
        });
        let job = JobData::from_json(multi).unwrap();
        assert_eq!(job.hook_text_override, None);
        assert_eq!(job.ranges[0].hook_text.as_deref(), Some("Keep me"));
        assert_eq!(job.ranges[1].hook_text, None);
        assert_eq!(job.ranges[2].hook_text, None);
    }

    #[test]
    fn job_reframe_defaults_to_center_crop_and_accepts_all_modes() {
        let mut raw = json!({"jobId":"test","url":"local"});
        assert_eq!(JobData::default().reframe, ReframeMode::CenterCrop);
        assert_eq!(
            JobData::from_json(raw.clone()).unwrap().reframe,
            ReframeMode::CenterCrop
        );
        for (value, mode) in [
            ("center_crop", ReframeMode::CenterCrop),
            ("face_tracking", ReframeMode::FaceTracking),
            ("black_bars", ReframeMode::BlackBars),
            ("blurred_fill", ReframeMode::BlurredFill),
            ("free_crop", ReframeMode::FreeCrop),
        ] {
            raw["reframe"] = json!(value);
            let job = JobData::from_json(raw.clone()).unwrap();
            assert_eq!(job.reframe, mode);
            assert_eq!(serde_json::to_value(job).unwrap()["reframe"], value);
        }
        raw["reframe"] = json!("free_crop");
        raw["freeCrop"] = json!({"centerX": 0.8, "centerY": 0.2, "scale": 3});
        let job = JobData::from_json(raw.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(job).unwrap()["freeCrop"],
            json!({"centerX": 0.8, "centerY": 0.2, "scale": 3.0})
        );
        raw["freeCrop"] = json!({"centerX": 0.8, "scale": 3});
        assert_eq!(JobData::from_json(raw).unwrap().free_crop, None);
    }

    #[test]
    fn layered_free_crop_validation_and_snapping_math() {
        let l1 = json!({"x": 0.0, "y": 0.1, "width": 1.0, "height": 0.8, "outX": 0.0, "outY": 0.0, "outWidth": 1.0, "outHeight": 1.0});
        let l2 = json!({"x": 0.07, "y": 0.12, "width": 0.28, "height": 0.28, "outX": 0.67, "outY": 0.05, "outWidth": 0.28, "outHeight": 0.24});
        let l3 = json!({"x": 0.5, "y": 0.5, "width": 0.5000004, "height": 0.5, "outX": 0.0, "outY": 0.5, "outWidth": 0.5, "outHeight": 0.5});
        let l4 = json!({"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2, "outX": 0.5, "outY": 0.5, "outWidth": 0.5, "outHeight": 0.5});

        // 1 layer & 4 layers valid, epsilon clamped cleanly
        let parsed = FreeCrop::from_value(&json!({"layers": [l1, l2, l3, l4]})).unwrap();
        let layers = parsed.layers().unwrap();
        assert_eq!(layers.len(), 4);
        assert_eq!(layers[2].x + layers[2].width, 1.0);
        assert_eq!(
            serde_json::to_value(&parsed).unwrap()["layers"]
                .as_array()
                .unwrap()
                .len(),
            4
        );

        // Malformed layered rejected (0, 5, out-of-bounds, sum > 1 + eps, mixed with legacy)
        for bad in [
            json!({"layers": []}),
            json!({"layers": [l1, l2, l3, l4, l1]}),
            json!({"layers": [{"x": 0.6, "y": 0, "width": 0.5, "height": 0.5, "outX": 0, "outY": 0, "outWidth": 1, "outHeight": 1}]}),
            json!({"layers": [{"x": 0, "y": 0, "width": 0, "height": 0.5, "outX": 0, "outY": 0, "outWidth": 1, "outHeight": 1}]}),
            json!({"layers": [{"x": 1.0, "y": 0, "width": 1e-17, "height": 0.5, "outX": 0, "outY": 0, "outWidth": 1, "outHeight": 1}]}),
            json!({"layers": [], "centerX": 0.5, "centerY": 0.5, "scale": 1.0}),
        ] {
            assert_eq!(FreeCrop::from_value(&bad), None);
            assert!(JobData::from_json(
                json!({"jobId": "bad", "url": "local", "reframe": "free_crop", "freeCrop": bad})
            )
            .is_err());
            let frame_res: Result<FrameRequest, _> = serde_json::from_value(json!({
                "url": "https://example.com/v.mp4",
                "atSec": 1.0,
                "outPath": ".frames/a.jpg",
                "aspectRatio": "9:16",
                "reframe": "free_crop",
                "freeCrop": bad,
            }));
            assert!(frame_res.is_err());
        }

        // Exact even-pixel snapping math: shared edge & aspect-preserving contain
        let left = compute_free_crop_layer_placement(
            &FreeCropLayer {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
                out_x: 0.0,
                out_y: 0.0,
                out_width: 0.33,
                out_height: 1.0,
            },
            1920,
            1080,
            1080,
            1920,
        );
        let right = compute_free_crop_layer_placement(
            &FreeCropLayer {
                x: 0.0,
                y: 0.0,
                width: 1.0,
                height: 1.0,
                out_x: 0.33,
                out_y: 0.0,
                out_width: 0.67,
                out_height: 1.0,
            },
            1920,
            1080,
            1080,
            1920,
        );
        assert_eq!(left.slot.x + left.slot.width, right.slot.x);
        assert_eq!(right.slot.x + right.slot.width, 1080);
        assert_eq!(left.draw.width % 2, 0);
        assert_eq!(left.draw.height % 2, 0);
        assert_eq!(left.draw.x % 2, 0);
        assert_eq!(left.draw.y % 2, 0);
    }
    #[test]
    fn caption_preset_is_recomputed() {
        let s: CaptionStyle = serde_json::from_value(
            json!({"preset":"neon","font_size":200,"position_y":0,"primaryColor":"#aaccee"}),
        )
        .unwrap();
        assert_eq!(s.font_size, 120);
        assert_eq!(s.position_y, Some(0.05));
        assert_eq!(s.primary_color, "#AACCEE");
        assert_eq!(s.preset, "custom");
        assert_eq!(NAMED_CAPTION_PRESETS.len(), 25);
        for &p in NAMED_CAPTION_PRESETS {
            let s = CaptionStyle::from_preset(p);
            assert_eq!(s.preset, p);
            assert_eq!(s.position_y, None);
            assert_eq!(
                serde_json::from_value::<CaptionStyle>(json!({"preset": p})).unwrap(),
                s
            );
            let mut stripped = serde_json::to_value(&s).unwrap();
            stripped.as_object_mut().unwrap().remove("preset");
            assert_eq!(
                serde_json::from_value::<CaptionStyle>(stripped).unwrap(),
                s
            );
        }
    }
    #[test]
    fn progress_and_clip_wire_shape() {
        let p = JobProgress {
            stage: "render".into(),
            percent: 150.,
            message: String::new(),
            clip: Some(ClipResult {
                title: "Title".into(),
                start: 1.236,
                end: 3.242,
                file: "clip-01.mp4".into(),
                transcript: Some("  words  ".into()),
                ..Default::default()
            }),
        };
        assert_eq!(
            serde_json::to_value(p).unwrap(),
            json!({"stage":"render","percent":100.,"clip":{"title":"Title","start":1.24,"end":3.24,"file":"clip-01.mp4","transcript":"words"}})
        );
    }
}

#[cfg(test)]
mod transcript_source_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn payloads_accept_both_keys_default_and_serialize_camel_case() {
        for (key, value, expected) in [
            ("transcriptSource", "auto", TranscriptSource::Auto),
            (
                "transcript_source",
                " LIVE_CHAT_STT ",
                TranscriptSource::LiveChatStt,
            ),
            (
                "transcript_source",
                "unsupported",
                TranscriptSource::Youtube,
            ),
            ("irrelevant", "auto", TranscriptSource::Youtube),
        ] {
            let raw = serde_json::json!({"jobId":"a", "url":"https://example.com", (key):value, "caption_language":"id"});
            let job = JobData::from_json(raw.clone()).unwrap();
            let preview: PreviewRequest = serde_json::from_value(raw).unwrap();
            assert_eq!(job.transcript_source, expected);
            assert_eq!(preview.transcript_source, expected);
            assert_eq!(preview.caption_language, "id");
            let serialized = serde_json::to_value(expected).unwrap();
            assert_eq!(
                serde_json::to_value(job).unwrap()["transcriptSource"],
                serialized
            );
            assert_eq!(
                serde_json::to_value(preview).unwrap()["transcriptSource"],
                serialized
            );
        }
        assert_eq!(TranscriptSource::default(), TranscriptSource::Youtube);
        assert_eq!(
            serde_json::to_value(TranscriptSource::LiveChatStt).unwrap(),
            "live_chat_stt"
        );
    }

    #[test]
    fn engagement_settings_round_trip_and_resolve_legacy_defaults() {
        let raw = json!({"jobId": "job", "url": "https://example.com"});
        let legacy = JobData::from_json(raw.clone()).unwrap();
        assert_eq!(
            legacy.hook_display_mode.unwrap_or_default(),
            HookDisplayMode::IntroCard
        );
        assert_eq!(
            legacy.hook_overlay_duration.unwrap_or_default(),
            HookOverlayDuration::Seconds(3.2)
        );
        assert_eq!(
            JobData::default().hook_display_mode,
            Some(HookDisplayMode::LiveOverlay)
        );
        for duration in [json!(2.5), json!(3.2), json!(4.0), json!("full_clip")] {
            let mut payload = raw.clone();
            payload["hookOverlayDuration"] = duration.clone();
            payload["hookDisplayMode"] = json!("live_overlay");
            let wire = json!(JobData::from_json(payload).unwrap());
            assert_eq!(wire["hookOverlayDuration"], duration);
            assert_eq!(wire["hookDisplayMode"], "live_overlay");
        }
        let context = WorkspaceCaptionContext::from_value(&json!({
            "niche": "futsal", "channelHandle": "@taktik", "youtubeCategoryId": "17",
            "microPromptBadge": {"presetId": "follow", "enabled": true, "text": "{{niche}} tips from {{handle}}"}
        })).unwrap();
        let badge = context.micro_prompt_badge.as_ref().unwrap();
        assert_eq!(
            badge.resolve_text("en", Some(&context)),
            "futsal tips from @taktik"
        );
        assert_eq!(badge.resolve_text("en", None), "tips from");
        assert_eq!(badge.resolve_text("id", None), "tips from");
        assert_eq!(json!(context)["microPrompt"]["presetId"], "follow");
        assert_eq!(json!(context)["youtubeCategoryId"], "17");
    }

    #[test]
    fn hook_template_and_image_broll_payloads_round_trip() {
        let raw = json!({
            "jobId": "h1",
            "url": "https://example.com",
            "hookBanner": true,
            "hookTemplate": "neon_pulse",
            "splitScreen": {
                "enabled": true,
                "clips": [
                    {"id": "img1", "kind": "upload", "mediaType": "image", "filePath": "media/photo.png", "label": "Diagram"},
                    {"id": "vid1", "kind": "url", "url": "https://example.com/v", "label": "Demo", "momentPrompt": "goal celebration"}
                ]
            }
        });
        let job = JobData::from_json(raw).unwrap();
        assert_eq!(job.hook_template, HookTemplate::NeonPulse);
        assert!(job.hook_motion.is_none());
        let moved = JobData::from_json(json!({
            "jobId": "h1",
            "url": "https://example.com",
            "hookMotion": {"entrance": "ZOOM", "exit": "nope"}
        }))
        .unwrap();
        assert_eq!(moved.hook_motion.entrance, HookMotionPreset::Zoom);
        assert_eq!(moved.hook_motion.exit, HookMotionPreset::None);
        let moved_wire = serde_json::to_value(&moved).unwrap();
        assert_eq!(moved_wire["hookMotion"]["entrance"], "zoom");
        assert_eq!(moved_wire["hookMotion"]["exit"], "none");
        let split = job.split_screen.as_ref().unwrap();
        assert!(split.clips[0].is_image());
        assert!(!split.clips[1].is_image());
        assert_eq!(
            split.clips[1].moment_prompt.as_deref(),
            Some("goal celebration")
        );
        let wire = serde_json::to_value(&job).unwrap();
        assert_eq!(wire["hookTemplate"], "neon_pulse");
        assert_eq!(wire["splitScreen"]["clips"][0]["mediaType"], "image");
        assert_eq!(
            wire["splitScreen"]["clips"][1]["momentPrompt"],
            "goal celebration"
        );
        assert_eq!(
            HookTemplate::from_value(&json!("unknown")),
            HookTemplate::Editorial
        );
        let expected = [
            ("editorial", HookTemplate::Editorial),
            ("bold_box", HookTemplate::BoldBox),
            ("paper_cut", HookTemplate::PaperCut),
            ("neon_pulse", HookTemplate::NeonPulse),
            ("breaking", HookTemplate::Breaking),
            ("comic_pop", HookTemplate::ComicPop),
            ("gold_luxe", HookTemplate::GoldLuxe),
            ("tape_slam", HookTemplate::TapeSlam),
            ("signal_glitch", HookTemplate::SignalGlitch),
            ("marker_swipe", HookTemplate::MarkerSwipe),
            ("note_card", HookTemplate::NoteCard),
            ("stagger_block", HookTemplate::StaggerBlock),
            ("poster_stamp", HookTemplate::PosterStamp),
            ("sticky_pad", HookTemplate::StickyPad),
            ("reply_bubble", HookTemplate::ReplyBubble),
            ("retro_popup", HookTemplate::RetroPopup),
            ("receipt_ticket", HookTemplate::ReceiptTicket),
            ("hazard_tag", HookTemplate::HazardTag),
            ("headline_press", HookTemplate::HeadlinePress),
            ("price_tag", HookTemplate::PriceTag),
            ("social_post", HookTemplate::SocialPost),
            ("ticket_stub", HookTemplate::TicketStub),
            ("dossier_tab", HookTemplate::DossierTab),
            ("search_bar", HookTemplate::SearchBar),
            ("dm_stack", HookTemplate::DmStack),
            ("parcel_label", HookTemplate::ParcelLabel),
            ("redacted_doc", HookTemplate::RedactedDoc),
            ("cassette_label", HookTemplate::CassetteLabel),
            ("drop_sticker", HookTemplate::DropSticker),
        ];
        assert_eq!(expected.map(|(_, tpl)| tpl), HookTemplate::ALL);
        for (key, template) in expected {
            assert_eq!(
                HookTemplate::from_value(&json!(format!("  {}  ", key.to_ascii_uppercase()))),
                template
            );
            let job = JobData::from_json(json!({
                "jobId": "hook-test", "url": "https://example.com", "hook_template": key,
            }))
            .unwrap();
            assert_eq!(job.hook_template, template);
            assert_eq!(serde_json::to_value(job).unwrap()["hookTemplate"], key);
        }
    }

    #[test]
    fn render_budget_deadline_starts_at_pickup() {
        let job = JobData::from_json(serde_json::json!({
            "jobId": "clip-editor-test",
            "url": "https://example.com/v",
            "mode": "manual",
            "ranges": [{"start": 0, "end": 10}],
            "params": {"clipCount": 1, "targetDurationSec": 10},
            "renderBudgetMs": 600_000,
        }))
        .unwrap();
        assert_eq!(job.render_budget_ms, Some(600_000));
        assert!(job.render_deadline_at_pickup().is_some());
        let legacy = JobData::from_json(serde_json::json!({
            "jobId": "legacy",
            "url": "https://example.com/v",
            "mode": "manual",
            "ranges": [{"start": 0, "end": 10}],
            "params": {"clipCount": 1, "targetDurationSec": 10},
            "renderDeadlineMs": 1_900_000_000_000_u64,
        }))
        .unwrap();
        assert_eq!(legacy.render_deadline_at_pickup(), Some(1_900_000_000_000));
    }
}
