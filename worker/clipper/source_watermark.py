"""Render badge source watermark (channel/URL) ke PNG RGBA untuk worker Python."""

from __future__ import annotations

import json
import logging
import os
import re
import subprocess
from typing import Any, Optional, Tuple
from urllib.parse import urlparse

from PIL import Image, ImageDraw, ImageFilter, ImageFont

from .models import SOURCE_WATERMARK_TEXT_MAX, SourceWatermark

log = logging.getLogger(__name__)

_FONT_PATH = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "fonts", "PlusJakartaSans-Bold.ttf")
)
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]+")


def _clean_text(raw: Any, max_len: int = SOURCE_WATERMARK_TEXT_MAX) -> Optional[str]:
    if not isinstance(raw, str):
        return None
    cleaned = " ".join(_CTRL_RE.sub(" ", raw).split())[:max_len].strip()
    return cleaned or None


def format_clean_channel_url(raw: Optional[str]) -> Optional[str]:
    if not raw or not isinstance(raw, str):
        return None
    try:
        parsed = urlparse(raw.strip())
    except Exception:
        return None
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return None
    host = parsed.hostname.lower()
    for prefix in ("www.", "m."):
        if host.startswith(prefix):
            host = host[len(prefix) :]
            break
    path = parsed.path.rstrip("/")
    combined = f"{host}{path}" if path and path != "/" else host
    return _clean_text(combined, SOURCE_WATERMARK_TEXT_MAX)


def parse_url_fallback(raw_url: str) -> Tuple[Optional[str], Optional[str]]:
    try:
        parsed = urlparse(raw_url.strip())
    except Exception:
        return (None, None)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return (None, None)
    host = parsed.hostname.lower()
    for prefix in ("www.", "m."):
        if host.startswith(prefix):
            host = host[len(prefix) :]
            break
    segments = [s for s in parsed.path.split("/") if s]

    if host in ("youtube.com", "youtu.be", "music.youtube.com", "youtube-nocookie.com"):
        if segments and segments[0].startswith("@"):
            handle = segments[0]
            return (format_clean_channel_url(f"https://www.youtube.com/{handle}"), _clean_text(handle))
        if len(segments) >= 2 and segments[0] in ("channel", "c", "user"):
            url = f"https://www.youtube.com/{segments[0]}/{segments[1]}"
            name = None if segments[0] == "channel" else _clean_text(segments[1])
            return (format_clean_channel_url(url), name)
        return (None, None)

    if host in ("tiktok.com", "vm.tiktok.com", "vt.tiktok.com"):
        if segments and segments[0].startswith("@"):
            handle = segments[0]
            return (format_clean_channel_url(f"https://www.tiktok.com/{handle}"), _clean_text(handle))
        return (None, None)

    if host == "instagram.com" and segments and segments[0].lower() not in {
        "p", "reel", "reels", "tv", "stories", "explore", "accounts", "share"
    }:
        return (format_clean_channel_url(f"https://www.instagram.com/{segments[0]}"), _clean_text(f"@{segments[0]}"))

    if host == "twitch.tv" and segments and segments[0].lower() not in {
        "videos", "directory", "downloads", "settings", "clip", "clips"
    }:
        return (format_clean_channel_url(f"https://www.twitch.tv/{segments[0]}"), _clean_text(segments[0]))

    if host == "kick.com" and segments and segments[0].lower() not in {"video", "categories", "browse"}:
        return (format_clean_channel_url(f"https://kick.com/{segments[0]}"), _clean_text(segments[0]))

    if host in ("x.com", "twitter.com") and segments and segments[0].lower() not in {
        "i", "home", "explore", "search", "share", "intent", "hashtag"
    }:
        return (format_clean_channel_url(f"https://x.com/{segments[0]}"), _clean_text(f"@{segments[0]}"))

    if host == "facebook.com" and segments and segments[0].lower() not in {
        "watch", "reel", "reels", "share", "videos", "video.php", "story.php"
    }:
        return (format_clean_channel_url(f"https://www.facebook.com/{segments[0]}"), _clean_text(segments[0]))

    return (None, None)


def fetch_ytdlp_metadata(url: str, yt_dlp_base: list[str]) -> Optional[dict[str, Any]]:
    try:
        cmd = [*yt_dlp_base, "--dump-single-json", "--no-playlist", "--skip-download", "--no-warnings", "--", url]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=15, check=False)
        if proc.returncode != 0 or not proc.stdout.strip():
            return None
        data = json.loads(proc.stdout)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def resolve_display_text(
    sw: SourceWatermark,
    ytdlp_meta: Optional[dict[str, Any]],
    source_url: str,
) -> Optional[str]:
    body: Optional[str] = None
    if sw.format == "custom":
        body = _clean_text(sw.text)
    elif sw.resolved_text:
        body = _clean_text(sw.resolved_text)
    else:
        yt_name = None
        yt_url = None
        if ytdlp_meta:
            for k in ("channel", "uploader", "creator", "uploader_id"):
                yt_name = _clean_text(ytdlp_meta.get(k))
                if yt_name:
                    break
            for k in ("uploader_url", "channel_url"):
                yt_url = format_clean_channel_url(ytdlp_meta.get(k))
                if yt_url:
                    break
            if not yt_url:
                uid = ytdlp_meta.get("uploader_id")
                ext = str(ytdlp_meta.get("extractor_key") or ytdlp_meta.get("extractor") or "").lower()
                if isinstance(uid, str) and uid.startswith("@"):
                    if "youtube" in ext:
                        yt_url = format_clean_channel_url(f"https://www.youtube.com/{uid}")
                    elif "tiktok" in ext:
                        yt_url = format_clean_channel_url(f"https://www.tiktok.com/{uid}")
        fb_url, fb_name = parse_url_fallback(source_url)
        display_url = yt_url or fb_url
        channel_name = yt_name or fb_name
        body = (channel_name or display_url) if sw.format == "channel_name" else (display_url or channel_name)

    if not body:
        return None
    prefix = (sw.prefix or "").strip()
    return f"{prefix} {body}" if prefix else body


def _load_font(size_px: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    try:
        if os.path.isfile(_FONT_PATH):
            return ImageFont.truetype(_FONT_PATH, size=size_px)
    except Exception:
        pass
    return ImageFont.load_default()


def render_source_watermark_png(
    sw: SourceWatermark,
    label: str,
    out_w: int,
    out_h: int,
    out_path: str,
) -> Tuple[int, int]:
    scale = max(0.25, min(out_w, out_h) / 1080.0)
    max_badge_w = max(120, int(out_w * 0.90))
    is_pill = sw.style != "text_shadow"
    font_px = max(12.0, sw.font_size * scale)
    min_font_px = max(11.0, 16.0 * scale)

    dummy = ImageDraw.Draw(Image.new("RGBA", (4, 4)))
    fitted_text = label.strip()

    while True:
        font = _load_font(int(round(font_px)))
        pad_x = int(round(font_px * (0.65 if is_pill else 0.25)))
        pad_y = int(round(font_px * (0.36 if is_pill else 0.22)))
        bbox = dummy.textbbox((0, 0), fitted_text, font=font)
        text_w = bbox[2] - bbox[0]
        if text_w + pad_x * 2 <= max_badge_w or font_px <= min_font_px:
            if text_w + pad_x * 2 > max_badge_w:
                max_tw = max(40, max_badge_w - pad_x * 2)
                while len(fitted_text) > 2:
                    candidate = fitted_text[:-1] + "…"
                    cb = dummy.textbbox((0, 0), candidate, font=font)
                    if cb[2] - cb[0] <= max_tw:
                        fitted_text = candidate
                        break
                    fitted_text = fitted_text[:-1]
            break
        font_px = max(min_font_px, font_px * 0.90)

    bbox = dummy.textbbox((0, 0), fitted_text, font=font)
    text_w = max(1, bbox[2] - bbox[0])
    text_h = max(int(round(font_px * 0.75)), bbox[3] - bbox[1])
    margin = 2 if is_pill else max(4, int(round(font_px * 0.18)))

    img_w = text_w + pad_x * 2 + margin * 2
    img_h = text_h + pad_y * 2 + margin * 2
    if img_w % 2 == 1:
        img_w += 1
    if img_h % 2 == 1:
        img_h += 1

    img = Image.new("RGBA", (img_w, img_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    if is_pill:
        if sw.style == "pill_light":
            fill = (255, 255, 255, int(round(255 * 0.90)))
            outline = (9, 9, 11, int(round(255 * 0.12)))
            text_color = (9, 9, 11, 255)
        else:
            fill = (9, 9, 11, int(round(255 * 0.74)))
            outline = (255, 255, 255, int(round(255 * 0.16)))
            text_color = (255, 255, 255, 255)
        radius = min(img_w, img_h) // 2
        draw.rounded_rectangle(
            [1, 1, img_w - 2, img_h - 2],
            radius=radius,
            fill=fill,
            outline=outline,
            width=max(1, int(round(scale))),
        )
    else:
        text_color = (255, 255, 255, 255)

    tx = (img_w - text_w) // 2 - bbox[0]
    ty = (img_h - text_h) // 2 - bbox[1]

    if not is_pill:
        shadow_layer = Image.new("RGBA", (img_w, img_h), (0, 0, 0, 0))
        sdraw = ImageDraw.Draw(shadow_layer)
        off = max(2, int(round(font_px * 0.07)))
        sdraw.text((tx + off, ty + off), fitted_text, font=font, fill=(0, 0, 0, 220))
        shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=max(1.2, font_px * 0.07)))
        img = Image.alpha_composite(img, shadow_layer)
        draw = ImageDraw.Draw(img)

    draw.text((tx, ty), fitted_text, font=font, fill=text_color)

    opacity = max(0.2, min(1.0, float(sw.opacity)))
    if opacity < 0.999:
        r, g, b, a = img.split()
        a = a.point(lambda v: int(round(v * opacity)))
        img = Image.merge("RGBA", (r, g, b, a))

    img.save(out_path, format="PNG")
    return (img_w, img_h)
