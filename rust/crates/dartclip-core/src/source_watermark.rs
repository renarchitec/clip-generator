use crate::models::{
    SourceWatermark, SourceWatermarkFormat, SourceWatermarkIcon, SourceWatermarkPlatform,
    SourceWatermarkStyle, SOURCE_WATERMARK_TEXT_MAX,
};
use ab_glyph::{point, Font, FontRef, Glyph, PxScale, PxScaleFont, ScaleFont};
use anyhow::{anyhow, Result};
use image::{imageops::FilterType, Rgba, RgbaImage};
use serde_json::Value;
use std::path::Path;

const FONT_JAKARTA: &[u8] = include_bytes!("../assets/PlusJakartaSans-Bold.ttf");
const ICON_YOUTUBE: &[u8] = include_bytes!("../assets/icons/youtube.png");
const ICON_TIKTOK_LIGHT: &[u8] = include_bytes!("../assets/icons/tiktok-light.png");
const ICON_TIKTOK_DARK: &[u8] = include_bytes!("../assets/icons/tiktok-dark.png");
const ICON_INSTAGRAM: &[u8] = include_bytes!("../assets/icons/instagram.png");
const ICON_TWITCH: &[u8] = include_bytes!("../assets/icons/twitch.png");
const ICON_KICK: &[u8] = include_bytes!("../assets/icons/kick.png");
const ICON_X_LIGHT: &[u8] = include_bytes!("../assets/icons/x-light.png");
const ICON_X_DARK: &[u8] = include_bytes!("../assets/icons/x-dark.png");
const ICON_FACEBOOK: &[u8] = include_bytes!("../assets/icons/facebook.png");

fn icon_png_bytes(platform: SourceWatermarkPlatform, style: SourceWatermarkStyle) -> &'static [u8] {
    let dark_fg = style == SourceWatermarkStyle::PillLight;
    match platform {
        SourceWatermarkPlatform::Youtube => ICON_YOUTUBE,
        SourceWatermarkPlatform::Tiktok => {
            if dark_fg {
                ICON_TIKTOK_DARK
            } else {
                ICON_TIKTOK_LIGHT
            }
        }
        SourceWatermarkPlatform::Instagram => ICON_INSTAGRAM,
        SourceWatermarkPlatform::Twitch => ICON_TWITCH,
        SourceWatermarkPlatform::Kick => ICON_KICK,
        SourceWatermarkPlatform::X => {
            if dark_fg {
                ICON_X_DARK
            } else {
                ICON_X_LIGHT
            }
        }
        SourceWatermarkPlatform::Facebook => ICON_FACEBOOK,
    }
}

/// Detect a supported platform purely from an HTTP(S) URL hostname.
pub fn detect_platform_from_url(raw_url: &str) -> Option<SourceWatermarkPlatform> {
    let trimmed = raw_url.trim();
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))?;
    let before_query = without_scheme
        .split(['?', '#'])
        .next()
        .unwrap_or(without_scheme);
    let host_raw = before_query.split('/').next()?.trim().to_ascii_lowercase();
    let host = host_raw
        .strip_prefix("www.")
        .or_else(|| host_raw.strip_prefix("m."))
        .or_else(|| host_raw.strip_prefix("mobile."))
        .unwrap_or(&host_raw);

    if matches!(
        host,
        "youtube.com" | "youtu.be" | "music.youtube.com" | "youtube-nocookie.com"
    ) {
        Some(SourceWatermarkPlatform::Youtube)
    } else if host == "tiktok.com" || host.ends_with(".tiktok.com") {
        Some(SourceWatermarkPlatform::Tiktok)
    } else if host == "instagram.com" {
        Some(SourceWatermarkPlatform::Instagram)
    } else if host == "twitch.tv" || host.ends_with(".twitch.tv") {
        Some(SourceWatermarkPlatform::Twitch)
    } else if host == "kick.com" {
        Some(SourceWatermarkPlatform::Kick)
    } else if host == "x.com" || host == "twitter.com" {
        Some(SourceWatermarkPlatform::X)
    } else if host == "facebook.com" || host == "fb.watch" {
        Some(SourceWatermarkPlatform::Facebook)
    } else {
        None
    }
}

/// Detect a supported platform from `yt-dlp --dump-single-json` metadata.
pub fn detect_platform_from_ytdlp(meta: &Value) -> Option<SourceWatermarkPlatform> {
    let extractor = meta["extractor_key"]
        .as_str()
        .or_else(|| meta["extractor"].as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if extractor.contains("youtube") {
        return Some(SourceWatermarkPlatform::Youtube);
    }
    if extractor.contains("tiktok") {
        return Some(SourceWatermarkPlatform::Tiktok);
    }
    if extractor.contains("instagram") {
        return Some(SourceWatermarkPlatform::Instagram);
    }
    if extractor.contains("twitch") {
        return Some(SourceWatermarkPlatform::Twitch);
    }
    if extractor.contains("kick") {
        return Some(SourceWatermarkPlatform::Kick);
    }
    if extractor.contains("twitter") || extractor == "x" {
        return Some(SourceWatermarkPlatform::X);
    }
    if extractor.contains("facebook") {
        return Some(SourceWatermarkPlatform::Facebook);
    }
    ["uploader_url", "channel_url", "webpage_url"]
        .into_iter()
        .find_map(|k| meta[k].as_str().and_then(detect_platform_from_url))
}

/// Resolve the platform icon to paint alongside the source watermark label.
pub fn resolve_platform(
    sw: &SourceWatermark,
    ytdlp_meta: Option<&Value>,
    source_url: &str,
) -> Option<SourceWatermarkPlatform> {
    match sw.icon {
        SourceWatermarkIcon::None => None,
        SourceWatermarkIcon::Auto => sw
            .resolved_platform
            .or_else(|| ytdlp_meta.and_then(detect_platform_from_ytdlp))
            .or_else(|| detect_platform_from_url(source_url)),
        explicit => explicit.explicit_platform(),
    }
}

fn clean_text(raw: &str, max_len: usize) -> Option<String> {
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
    let trimmed = out.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

/// Format an HTTP(S) channel URL into a compact readable string (`youtube.com/@handle`).
pub fn format_clean_channel_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))?;
    let before_query = without_scheme
        .split(['?', '#'])
        .next()
        .unwrap_or(without_scheme);
    let mut parts = before_query.splitn(2, '/');
    let host_raw = parts.next()?.trim().to_ascii_lowercase();
    if host_raw.is_empty() {
        return None;
    }
    let host = host_raw
        .strip_prefix("www.")
        .or_else(|| host_raw.strip_prefix("m."))
        .unwrap_or(&host_raw);
    let path = parts.next().unwrap_or("").trim_end_matches('/');
    let combined = if path.is_empty() {
        host.to_owned()
    } else {
        format!("{host}/{path}")
    };
    clean_text(&combined, SOURCE_WATERMARK_TEXT_MAX)
}

/// Pure URL path fallback when neither API oEmbed nor yt-dlp metadata is available.
/// Returns `(display_url, channel_name)`.
pub fn parse_url_fallback(raw_url: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw_url.trim();
    let Some(without_scheme) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
    else {
        return (None, None);
    };
    let before_query = without_scheme
        .split(['?', '#'])
        .next()
        .unwrap_or(without_scheme);
    let mut parts = before_query.splitn(2, '/');
    let Some(host_raw) = parts.next().map(|s| s.trim().to_ascii_lowercase()) else {
        return (None, None);
    };
    let host = host_raw
        .strip_prefix("www.")
        .or_else(|| host_raw.strip_prefix("m."))
        .unwrap_or(&host_raw);
    let segments: Vec<&str> = parts
        .next()
        .unwrap_or("")
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();

    if matches!(
        host,
        "youtube.com" | "youtu.be" | "music.youtube.com" | "youtube-nocookie.com"
    ) {
        if let Some(first) = segments.first().filter(|s| s.starts_with('@')) {
            let url = format!("https://www.youtube.com/{first}");
            return (
                format_clean_channel_url(&url),
                clean_text(first, SOURCE_WATERMARK_TEXT_MAX),
            );
        }
        if let (Some(kind), Some(id)) = (segments.first(), segments.get(1)) {
            if matches!(*kind, "channel" | "c" | "user") {
                let url = format!("https://www.youtube.com/{kind}/{id}");
                let name = if *kind == "channel" {
                    None
                } else {
                    clean_text(id, SOURCE_WATERMARK_TEXT_MAX)
                };
                return (format_clean_channel_url(&url), name);
            }
        }
        return (None, None);
    }

    if matches!(host, "tiktok.com" | "vm.tiktok.com" | "vt.tiktok.com") {
        if let Some(handle) = segments.first().filter(|s| s.starts_with('@')) {
            let url = format!("https://www.tiktok.com/{handle}");
            return (
                format_clean_channel_url(&url),
                clean_text(handle, SOURCE_WATERMARK_TEXT_MAX),
            );
        }
        return (None, None);
    }

    if host == "instagram.com" {
        const RESERVED: &[&str] = &[
            "p", "reel", "reels", "tv", "stories", "explore", "accounts", "share",
        ];
        if let Some(first) = segments
            .first()
            .filter(|s| !RESERVED.contains(&s.to_ascii_lowercase().as_str()))
        {
            let url = format!("https://www.instagram.com/{first}");
            return (
                format_clean_channel_url(&url),
                clean_text(&format!("@{first}"), SOURCE_WATERMARK_TEXT_MAX),
            );
        }
        return (None, None);
    }

    if host == "twitch.tv" {
        const RESERVED: &[&str] = &[
            "videos",
            "directory",
            "downloads",
            "settings",
            "clip",
            "clips",
        ];
        if let Some(first) = segments
            .first()
            .filter(|s| !RESERVED.contains(&s.to_ascii_lowercase().as_str()))
        {
            let url = format!("https://www.twitch.tv/{first}");
            return (
                format_clean_channel_url(&url),
                clean_text(first, SOURCE_WATERMARK_TEXT_MAX),
            );
        }
        return (None, None);
    }

    if host == "kick.com" {
        const RESERVED: &[&str] = &["video", "categories", "browse"];
        if let Some(first) = segments
            .first()
            .filter(|s| !RESERVED.contains(&s.to_ascii_lowercase().as_str()))
        {
            let url = format!("https://kick.com/{first}");
            return (
                format_clean_channel_url(&url),
                clean_text(first, SOURCE_WATERMARK_TEXT_MAX),
            );
        }
        return (None, None);
    }

    if host == "x.com" || host == "twitter.com" {
        const RESERVED: &[&str] = &[
            "i", "home", "explore", "search", "share", "intent", "hashtag",
        ];
        if let Some(first) = segments
            .first()
            .filter(|s| !RESERVED.contains(&s.to_ascii_lowercase().as_str()))
        {
            let url = format!("https://x.com/{first}");
            return (
                format_clean_channel_url(&url),
                clean_text(&format!("@{first}"), SOURCE_WATERMARK_TEXT_MAX),
            );
        }
        return (None, None);
    }

    if host == "facebook.com" {
        const RESERVED: &[&str] = &[
            "watch",
            "reel",
            "reels",
            "share",
            "videos",
            "video.php",
            "story.php",
        ];
        if let Some(first) = segments
            .first()
            .filter(|s| !RESERVED.contains(&s.to_ascii_lowercase().as_str()))
        {
            let url = format!("https://www.facebook.com/{first}");
            return (
                format_clean_channel_url(&url),
                clean_text(first, SOURCE_WATERMARK_TEXT_MAX),
            );
        }
        return (None, None);
    }

    (None, None)
}

/// Extract `(display_url, channel_name)` from `yt-dlp --dump-single-json` output.
pub fn extract_from_ytdlp_json(meta: &Value) -> (Option<String>, Option<String>) {
    let channel_name = ["channel", "uploader", "creator", "uploader_id"]
        .into_iter()
        .find_map(|k| {
            meta[k]
                .as_str()
                .and_then(|s| clean_text(s, SOURCE_WATERMARK_TEXT_MAX))
        });

    let mut display_url = ["uploader_url", "channel_url"]
        .into_iter()
        .find_map(|k| meta[k].as_str().and_then(format_clean_channel_url));

    if display_url.is_none() {
        if let Some(handle) = meta["uploader_id"].as_str().filter(|s| s.starts_with('@')) {
            let extractor = meta["extractor_key"]
                .as_str()
                .or_else(|| meta["extractor"].as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if extractor.contains("youtube") {
                display_url =
                    format_clean_channel_url(&format!("https://www.youtube.com/{handle}"));
            } else if extractor.contains("tiktok") {
                display_url = format_clean_channel_url(&format!("https://www.tiktok.com/{handle}"));
            }
        }
    }

    (display_url, channel_name)
}

/// Resolve the final text to paint on the source watermark, or `None` if nothing can be shown.
pub fn resolve_display_text(
    sw: &SourceWatermark,
    ytdlp_meta: Option<&Value>,
    source_url: &str,
) -> Option<String> {
    let body = match sw.format {
        SourceWatermarkFormat::Custom => sw
            .text
            .as_deref()
            .and_then(|s| clean_text(s, SOURCE_WATERMARK_TEXT_MAX)),
        SourceWatermarkFormat::ChannelUrl | SourceWatermarkFormat::ChannelName => {
            if let Some(resolved) = sw
                .resolved_text
                .as_deref()
                .and_then(|s| clean_text(s, SOURCE_WATERMARK_TEXT_MAX))
            {
                Some(resolved)
            } else {
                let (yt_url, yt_name) = ytdlp_meta
                    .map(extract_from_ytdlp_json)
                    .unwrap_or((None, None));
                let (url_fb, name_fb) = parse_url_fallback(source_url);
                let display_url = yt_url.or(url_fb);
                let channel_name = yt_name.or(name_fb);
                match sw.format {
                    SourceWatermarkFormat::ChannelName => channel_name.or(display_url),
                    SourceWatermarkFormat::ChannelUrl => display_url.or(channel_name),
                    SourceWatermarkFormat::Custom => unreachable!(),
                }
            }
        }
    }?;

    let prefix = sw.prefix.trim();
    if prefix.is_empty() {
        Some(body)
    } else {
        Some(format!("{prefix} {body}"))
    }
}

fn layout_glyphs(font: &PxScaleFont<&FontRef<'_>>, text: &str) -> (Vec<Glyph>, f32, f32, f32, f32) {
    let mut prev = None;
    let mut x = 0.0f32;
    let mut glyphs = Vec::new();
    let mut min_x = 0.0f32;
    let mut max_x = 0.0f32;
    let mut min_y = f32::INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for ch in text.chars() {
        let id = font.glyph_id(ch);
        if let Some(p) = prev {
            x += font.kern(p, id);
        }
        let g = id.with_scale_and_position(font.scale, point(x, 0.0));
        if let Some(outline) = font.outline_glyph(g.clone()) {
            let b = outline.px_bounds();
            min_x = min_x.min(b.min.x);
            max_x = max_x.max(b.max.x);
            min_y = min_y.min(b.min.y);
            max_y = max_y.max(b.max.y);
        }
        glyphs.push(g);
        x += font.h_advance(id);
        max_x = max_x.max(x);
        prev = Some(id);
    }
    if !min_y.is_finite() {
        min_y = -font.ascent();
        max_y = -font.descent();
    }
    (glyphs, min_x, max_x, min_y, max_y)
}

fn truncate_to_fit(font: &PxScaleFont<&FontRef<'_>>, text: &str, max_width: f32) -> String {
    let (_, min_x, max_x, _, _) = layout_glyphs(font, text);
    if (max_x - min_x) <= max_width {
        return text.to_owned();
    }
    let chars: Vec<char> = text.chars().collect();
    let mut lo = 1usize;
    let mut hi = chars.len();
    let mut best = String::from("…");
    while lo <= hi {
        let mid = (lo + hi) / 2;
        let mut candidate: String = chars[..mid].iter().collect();
        candidate.push('…');
        let (_, cmin, cmax, _, _) = layout_glyphs(font, &candidate);
        if (cmax - cmin) <= max_width {
            best = candidate;
            lo = mid + 1;
        } else if mid == 1 {
            break;
        } else {
            hi = mid - 1;
        }
    }
    best
}

/// Standard Porter-Duff source-over alpha blend onto an RGBA pixel.
fn blend_over(dst: &mut Rgba<u8>, src_rgb: [u8; 3], src_a: f32) {
    let sa = src_a.clamp(0.0, 1.0);
    if sa <= 0.0 {
        return;
    }
    let da = dst[3] as f32 / 255.0;
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 0.0 {
        return;
    }
    for c in 0..3 {
        let sc = src_rgb[c] as f32;
        let dc = dst[c] as f32;
        let out_c = (sc * sa + dc * da * (1.0 - sa)) / out_a;
        dst[c] = out_c.round().clamp(0.0, 255.0) as u8;
    }
    dst[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
}

/// Signed distance to a rounded rectangle centered at `(cx, cy)` with half-extents `(hx, hy)` and corner radius `r`.
fn rounded_rect_sdf(px: f32, py: f32, cx: f32, cy: f32, hx: f32, hy: f32, r: f32) -> f32 {
    let qx = (px - cx).abs() - (hx - r);
    let qy = (py - cy).abs() - (hy - r);
    let outside = qx.max(0.0).hypot(qy.max(0.0));
    let inside = qx.max(qy).min(0.0);
    outside + inside - r
}

/// Render the source watermark badge (optional platform icon + text) into a transparent RGBA PNG
/// with final opacity baked in.
pub fn render_source_watermark_png(
    sw: &SourceWatermark,
    label: &str,
    platform: Option<SourceWatermarkPlatform>,
    out_w: u32,
    out_h: u32,
    out_path: &Path,
) -> Result<(u32, u32)> {
    let label = label.trim();
    if label.is_empty() {
        return Err(anyhow!("source watermark label is empty"));
    }

    let font_ref =
        FontRef::try_from_slice(FONT_JAKARTA).map_err(|_| anyhow!("invalid embedded font"))?;
    let scale_ratio = (out_w.min(out_h) as f32 / 1080.0).max(0.25);
    let max_badge_w = (out_w as f32 * 0.90).max(120.0);

    let icon_src = match platform {
        Some(p) => Some(
            image::load_from_memory_with_format(
                icon_png_bytes(p, sw.style),
                image::ImageFormat::Png,
            )
            .map_err(|e| anyhow!("invalid embedded platform icon: {e}"))?
            .to_rgba8(),
        ),
        None => None,
    };
    let has_icon = icon_src.is_some();

    // Choose font pixel height; shrink gracefully if icon + text is long so it stays on one line.
    let mut font_px = (sw.font_size as f32 * scale_ratio).max(12.0);
    let min_font_px = (16.0 * scale_ratio).max(11.0);
    let is_pill = sw.style != SourceWatermarkStyle::TextShadow;

    let (fitted_text, scaled_font, pad_left, pad_right, pad_y, icon_size, icon_gap) = loop {
        let sf = font_ref.as_scaled(PxScale::from(font_px));
        let pad_x = if is_pill {
            (font_px * 0.65).round()
        } else {
            (font_px * 0.25).round()
        };
        let pad_left = if is_pill && has_icon {
            (pad_x * 0.78).round().max(4.0)
        } else {
            pad_x
        };
        let pad_right = pad_x;
        let pad_y = if is_pill {
            (font_px * 0.36).round()
        } else {
            (font_px * 0.22).round()
        };
        let icon_size = if has_icon {
            (font_px * 1.15).round().max(12.0)
        } else {
            0.0
        };
        let icon_gap = if has_icon {
            (font_px * 0.36).round().max(4.0)
        } else {
            0.0
        };
        let icon_span = icon_size + icon_gap;
        let (_, min_x, max_x, _, _) = layout_glyphs(&sf, label);
        let total_w = icon_span + (max_x - min_x) + pad_left + pad_right;
        if total_w <= max_badge_w || font_px <= min_font_px {
            let max_text_w = (max_badge_w - pad_left - pad_right - icon_span).max(40.0);
            let final_text = truncate_to_fit(&sf, label, max_text_w);
            break (
                final_text, sf, pad_left, pad_right, pad_y, icon_size, icon_gap,
            );
        }
        font_px = (font_px * 0.90).max(min_font_px);
    };

    let (glyphs, min_x, max_x, min_y, max_y) = layout_glyphs(&scaled_font, &fitted_text);
    let text_w = (max_x - min_x).max(1.0);
    let text_h = (max_y - min_y).max(font_px * 0.75);
    let icon_span = icon_size + icon_gap;
    let content_w = icon_span + text_w;
    let content_h = text_h.max(icon_size);

    let shadow_margin = if is_pill {
        2.0
    } else {
        (font_px * 0.18).ceil().max(4.0)
    };
    let mut img_w = (content_w + pad_left + pad_right + shadow_margin * 2.0).ceil() as u32;
    let mut img_h = (content_h + pad_y * 2.0 + shadow_margin * 2.0).ceil() as u32;
    if img_w % 2 == 1 {
        img_w += 1;
    }
    if img_h % 2 == 1 {
        img_h += 1;
    }
    img_w = img_w.max(4);
    img_h = img_h.max(4);

    let mut img = RgbaImage::from_pixel(img_w, img_h, Rgba([0, 0, 0, 0]));

    if is_pill {
        let (fill_rgb, fill_a, border_rgb, border_a) = match sw.style {
            SourceWatermarkStyle::PillDark => ([9u8, 9, 11], 0.74f32, [255u8, 255, 255], 0.16f32),
            SourceWatermarkStyle::PillLight => ([255u8, 255, 255], 0.90f32, [9u8, 9, 11], 0.12f32),
            SourceWatermarkStyle::TextShadow => unreachable!(),
        };
        let cx = img_w as f32 / 2.0;
        let cy = img_h as f32 / 2.0;
        let hx = (img_w as f32 - 2.0) / 2.0;
        let hy = (img_h as f32 - 2.0) / 2.0;
        let radius = hy.min(hx);
        let border_w = (1.25 * scale_ratio).clamp(1.0, 2.0);

        for (x, y, px) in img.enumerate_pixels_mut() {
            let d = rounded_rect_sdf(x as f32 + 0.5, y as f32 + 0.5, cx, cy, hx, hy, radius);
            let fill_cov = (0.5 - d).clamp(0.0, 1.0);
            if fill_cov > 0.0 {
                blend_over(px, fill_rgb, fill_a * fill_cov);
                let inner_cov = (0.5 - (d + border_w)).clamp(0.0, 1.0);
                let ring_cov = (fill_cov - inner_cov).clamp(0.0, 1.0);
                if ring_cov > 0.0 {
                    blend_over(px, border_rgb, border_a * ring_cov);
                }
            }
        }
    }

    let extra_w = (img_w as f32 - (content_w + pad_left + pad_right)).max(0.0);
    let content_x0 = pad_left + extra_w / 2.0;
    let origin_x = content_x0 + icon_span - min_x;
    let origin_y = (img_h as f32 - text_h) / 2.0 - min_y;

    let resized_icon = icon_src.map(|src| {
        let dim = (icon_size.round() as u32).max(12);
        image::imageops::resize(&src, dim, dim, FilterType::Lanczos3)
    });
    let icon_x0 = content_x0.round() as i32;
    let icon_y0 = ((img_h as f32 - icon_size) / 2.0).round() as i32;

    // Draw shadow first for TextShadow style (both icon and text)
    if sw.style == SourceWatermarkStyle::TextShadow {
        let shadow_off = (font_px * 0.07).clamp(1.5, 4.0);
        let halo_r = (font_px * 0.06).round().clamp(1.0, 3.0) as i32;

        if let Some(icon_img) = resized_icon.as_ref() {
            let off_i = shadow_off.round() as i32;
            for (ix, iy, ipx) in icon_img.enumerate_pixels() {
                let cov = ipx[3] as f32 / 255.0;
                if cov <= 0.02 {
                    continue;
                }
                let base_x = icon_x0 + ix as i32 + off_i;
                let base_y = icon_y0 + iy as i32 + off_i;
                for oy in -halo_r..=halo_r {
                    for ox in -halo_r..=halo_r {
                        let dist = ((ox * ox + oy * oy) as f32).sqrt();
                        if dist > halo_r as f32 + 0.5 {
                            continue;
                        }
                        let sx = base_x + ox;
                        let sy = base_y + oy;
                        if sx >= 0 && sy >= 0 && (sx as u32) < img_w && (sy as u32) < img_h {
                            let falloff = 1.0 - (dist / (halo_r as f32 + 1.0));
                            let a = cov * falloff * 0.35;
                            blend_over(img.get_pixel_mut(sx as u32, sy as u32), [0, 0, 0], a);
                        }
                    }
                }
            }
        }

        for g in &glyphs {
            if let Some(outline) = scaled_font.outline_glyph(g.clone()) {
                let b = outline.px_bounds();
                let gx0 = (origin_x + b.min.x + shadow_off).round() as i32;
                let gy0 = (origin_y + b.min.y + shadow_off).round() as i32;
                outline.draw(|dx, dy, cov| {
                    if cov <= 0.01 {
                        return;
                    }
                    let base_x = gx0 + dx as i32;
                    let base_y = gy0 + dy as i32;
                    for oy in -halo_r..=halo_r {
                        for ox in -halo_r..=halo_r {
                            let dist = ((ox * ox + oy * oy) as f32).sqrt();
                            if dist > halo_r as f32 + 0.5 {
                                continue;
                            }
                            let sx = base_x + ox;
                            let sy = base_y + oy;
                            if sx >= 0 && sy >= 0 && (sx as u32) < img_w && (sy as u32) < img_h {
                                let falloff = 1.0 - (dist / (halo_r as f32 + 1.0));
                                let a = cov * falloff * 0.45;
                                blend_over(img.get_pixel_mut(sx as u32, sy as u32), [0, 0, 0], a);
                            }
                        }
                    }
                });
            }
        }
    }

    // Draw platform icon on the left
    if let Some(icon_img) = resized_icon.as_ref() {
        for (ix, iy, ipx) in icon_img.enumerate_pixels() {
            if ipx[3] == 0 {
                continue;
            }
            let px = icon_x0 + ix as i32;
            let py = icon_y0 + iy as i32;
            if px >= 0 && py >= 0 && (px as u32) < img_w && (py as u32) < img_h {
                blend_over(
                    img.get_pixel_mut(px as u32, py as u32),
                    [ipx[0], ipx[1], ipx[2]],
                    ipx[3] as f32 / 255.0,
                );
            }
        }
    }

    // Draw crisp foreground text
    let text_rgb = match sw.style {
        SourceWatermarkStyle::PillLight => [9u8, 9, 11],
        SourceWatermarkStyle::PillDark | SourceWatermarkStyle::TextShadow => [255u8, 255, 255],
    };
    for g in &glyphs {
        if let Some(outline) = scaled_font.outline_glyph(g.clone()) {
            let b = outline.px_bounds();
            let gx0 = (origin_x + b.min.x).round() as i32;
            let gy0 = (origin_y + b.min.y).round() as i32;
            outline.draw(|dx, dy, cov| {
                if cov <= 0.005 {
                    return;
                }
                let px = gx0 + dx as i32;
                let py = gy0 + dy as i32;
                if px >= 0 && py >= 0 && (px as u32) < img_w && (py as u32) < img_h {
                    blend_over(img.get_pixel_mut(px as u32, py as u32), text_rgb, cov);
                }
            });
        }
    }

    // Apply overall CSS-equivalent opacity multiplier to the composited RGBA buffer.
    let opacity = sw.opacity.clamp(0.2, 1.0) as f32;
    if opacity < 0.999 {
        for px in img.pixels_mut() {
            px[3] = ((px[3] as f32) * opacity).round().clamp(0.0, 255.0) as u8;
        }
    }

    img.save(out_path)?;
    Ok((img_w, img_h))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn clean_channel_url_and_fallbacks_work() {
        assert_eq!(
            format_clean_channel_url("https://www.youtube.com/@Fireship/?sub=1").as_deref(),
            Some("youtube.com/@Fireship")
        );
        assert_eq!(
            format_clean_channel_url("http://m.tiktok.com/@dartclip/").as_deref(),
            Some("tiktok.com/@dartclip")
        );
        assert_eq!(
            parse_url_fallback("https://www.instagram.com/dartclip.id/reel/xyz/"),
            (
                Some("instagram.com/dartclip.id".into()),
                Some("@dartclip.id".into())
            )
        );
        assert_eq!(
            parse_url_fallback("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            (None, None)
        );
        assert_eq!(
            detect_platform_from_url("https://youtu.be/dQw4w9WgXcQ"),
            Some(SourceWatermarkPlatform::Youtube)
        );
        assert_eq!(
            detect_platform_from_url("https://vm.tiktok.com/ZM8xyz/"),
            Some(SourceWatermarkPlatform::Tiktok)
        );
        assert_eq!(
            detect_platform_from_url("https://kick.com/xqc"),
            Some(SourceWatermarkPlatform::Kick)
        );
    }

    #[test]
    fn ytdlp_json_and_display_text_resolution() {
        let meta = json!({
            "channel": "Veritasium",
            "uploader_url": "https://www.youtube.com/@veritasium",
            "extractor_key": "Youtube"
        });
        // Default format is ChannelName with empty prefix and Auto icon
        let sw = SourceWatermark::default();
        assert_eq!(
            resolve_display_text(&sw, Some(&meta), "https://youtu.be/abc").as_deref(),
            Some("Veritasium")
        );
        assert_eq!(
            resolve_platform(&sw, Some(&meta), "https://youtu.be/abc"),
            Some(SourceWatermarkPlatform::Youtube)
        );

        let url_sw = SourceWatermark {
            format: SourceWatermarkFormat::ChannelUrl,
            prefix: "Source:".into(),
            ..Default::default()
        };
        assert_eq!(
            resolve_display_text(&url_sw, Some(&meta), "https://youtu.be/abc").as_deref(),
            Some("Source: youtube.com/@veritasium")
        );

        let no_icon_sw = SourceWatermark {
            icon: SourceWatermarkIcon::None,
            ..Default::default()
        };
        assert_eq!(
            resolve_platform(&no_icon_sw, Some(&meta), "https://youtu.be/abc"),
            None
        );

        let explicit_sw = SourceWatermark {
            format: SourceWatermarkFormat::Custom,
            icon: SourceWatermarkIcon::Twitch,
            prefix: "".into(),
            text: Some("shroud".into()),
            ..Default::default()
        };
        assert_eq!(
            resolve_display_text(&explicit_sw, None, "media://upload").as_deref(),
            Some("shroud")
        );
        assert_eq!(
            resolve_platform(&explicit_sw, None, "media://upload"),
            Some(SourceWatermarkPlatform::Twitch)
        );

        // Upload without custom text or resolved text yields None
        assert_eq!(
            resolve_display_text(&SourceWatermark::default(), None, "media://upload"),
            None
        );
    }

    #[test]
    fn renders_all_styles_and_platforms_as_valid_rgba_pngs_with_even_dimensions() {
        let dir = tempfile::tempdir().unwrap();
        let platforms = [
            None,
            Some(SourceWatermarkPlatform::Youtube),
            Some(SourceWatermarkPlatform::Tiktok),
            Some(SourceWatermarkPlatform::Instagram),
            Some(SourceWatermarkPlatform::Twitch),
            Some(SourceWatermarkPlatform::Kick),
            Some(SourceWatermarkPlatform::X),
            Some(SourceWatermarkPlatform::Facebook),
        ];
        for (i, style) in [
            SourceWatermarkStyle::PillDark,
            SourceWatermarkStyle::PillLight,
            SourceWatermarkStyle::TextShadow,
        ]
        .into_iter()
        .enumerate()
        {
            for (j, platform) in platforms.iter().copied().enumerate() {
                let sw = SourceWatermark {
                    style,
                    opacity: 0.85,
                    font_size: 28,
                    ..Default::default()
                };
                let out = dir.path().join(format!("sw_{i}_{j}.png"));
                let (w, h) = render_source_watermark_png(
                    &sw,
                    "DartClip Official Channel",
                    platform,
                    1080,
                    1920,
                    &out,
                )
                .unwrap();
                assert_eq!(w % 2, 0);
                assert_eq!(h % 2, 0);
                assert!(w <= 974);
                let loaded = image::open(&out).unwrap().to_rgba8();
                assert_eq!(loaded.dimensions(), (w, h));
                assert!(loaded.pixels().any(|p| p[3] > 50));
            }
        }
    }
}
