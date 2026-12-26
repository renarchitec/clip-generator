use crate::{
    models::{cut, CaptionStyle, HookMotion, HookMotionPreset, HookOverlayPosition, HookTemplate},
    tools,
};
use ab_glyph::{point, Font, FontRef, Glyph, PxScale, PxScaleFont, ScaleFont};
use anyhow::{anyhow, bail, Context, Result};
use image::{
    imageops::{self, FilterType},
    GrayImage, Luma, RgbImage, Rgba, RgbaImage,
};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

/// Sidecar shared with the web worker: `clip.mp4` becomes `clip.mp4.hook.png`.
pub fn poster_path(clip: &Path) -> PathBuf {
    let mut path = clip.as_os_str().to_owned();
    path.push(".hook.png");
    path.into()
}
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

pub const HOOK_INTRO_DURATION_SEC: f64 = 0.9;
const LIVE_HOOK_HEIGHT_FRACTION: f64 = 0.13;
const HOOK_ENTRANCE_SEC: f64 = 0.45;
const HOOK_EXIT_SEC: f64 = 0.26;
const HOOK_SETTLE_BUFFER_MS: u64 = 50;
const FRAME_END_BUFFER_MS: u64 = 100;
/// Text-only motion: zoom starts at 88% size, slide travels 25% of the frame width.
const HOOK_ZOOM_TRAVEL: f64 = 0.12;
const HOOK_SLIDE_TRAVEL: f64 = 0.25;
const GOLD: [u8; 3] = [250, 204, 21];
const WHITE: [u8; 3] = [255, 255, 255];
const STROKE: [u8; 3] = [8, 12, 22];
const LUXE_FILL: [u8; 3] = [22, 18, 12];
const LUXE_GOLD: [u8; 3] = [224, 195, 106];
const LUXE_TEXT: [u8; 3] = [246, 230, 180];
const TAPE_FILL: [u8; 3] = [243, 234, 215];
const TAPE_EDGE: [u8; 3] = [215, 204, 180];
const TAPE_INK: [u8; 3] = [20; 3];
const SIGNAL_FILL: [u8; 3] = [7, 9, 14];
const SIGNAL_TEXT: [u8; 3] = [244, 247, 251];
const SIGNAL_RED: [u8; 3] = [255, 45, 45];
const SIGNAL_CYAN: [u8; 3] = [46, 200, 255];
const FONT_MONTSERRAT: &[u8] = include_bytes!("../assets/Montserrat-Bold.ttf");
const FONT_ANTON: &[u8] = include_bytes!("../assets/Anton-Regular.ttf");
const FONT_JAKARTA: &[u8] = include_bytes!("../assets/PlusJakartaSans-Bold.ttf");
const FONT_BEBAS: &[u8] = include_bytes!("../assets/BebasNeue-Regular.ttf");
const FONT_OSWALD: &[u8] = include_bytes!("../assets/Oswald-Bold.ttf");
const FONT_BANGERS: &[u8] = include_bytes!("../assets/Bangers-Regular.ttf");

pub async fn extract_cover_frame(
    ffmpeg: impl AsRef<Path>,
    video_path: impl AsRef<Path>,
    clip_start: f64,
    clip_duration: f64,
    out_png: impl AsRef<Path>,
) -> Result<()> {
    cover_frame(
        ffmpeg.as_ref(),
        video_path.as_ref(),
        clip_start,
        clip_duration,
        out_png.as_ref(),
        &CancellationToken::new(),
    )
    .await
}
pub(crate) async fn cover_frame(
    ffmpeg: &Path,
    video: &Path,
    start: f64,
    duration: f64,
    out: &Path,
    cancel: &CancellationToken,
) -> Result<()> {
    pick_cover(
        sample_offsets(duration, 0.1),
        |offset| {
            let mut cmd = tools::ffmpeg(ffmpeg);
            cmd.args(["-ss", &format!("{:.3}", start + offset), "-i"])
                .arg(video)
                .args(["-map", "0:v:0"]);
            cmd
        },
        out,
        cancel,
    )
    .await
}

pub(crate) async fn live_cover_frame(
    ffmpeg: &Path,
    clip: &Path,
    duration: f64,
    hook_end: f64,
    motion: &HookMotion,
    cancel: &CancellationToken,
) -> Result<()> {
    let sidecar = poster_path(clip);
    let tmp = tempfile::Builder::new()
        .suffix(".png")
        .tempfile_in(sidecar.parent().unwrap())?;
    let seek = live_cover_timestamp_ms(duration, hook_end, motion) as f64 / 1000.;
    tools::run(
        tools::ffmpeg(ffmpeg)
            .args(["-ss", &format!("{seek:.3}"), "-i"])
            .arg(clip)
            .args(["-map", "0:v:0", "-frames:v", "1", "-update", "1"])
            .arg(tmp.path()),
        Duration::from_secs(20),
        cancel,
    )
    .await?;
    if tmp.as_file().metadata()?.len() == 0 {
        bail!("live hook cover is empty");
    }
    tmp.persist(sidecar)?;
    Ok(())
}

fn live_cover_timestamp_ms(duration: f64, hook_end: f64, motion: &HookMotion) -> u64 {
    if motion.entrance == HookMotionPreset::None {
        return 0;
    }
    let duration_ms = (duration * 1000.).floor() as u64;
    let max_cover_ms = duration_ms.saturating_sub(FRAME_END_BUFFER_MS);
    let end_ms = ((hook_end * 1000.).round() as u64)
        .max(500)
        .min(duration_ms);
    let has_exit = end_ms < duration_ms;
    let exit_len_ms = if has_exit {
        ((HOOK_EXIT_SEC * 1000.) as u64).min(end_ms / 2)
    } else {
        0
    };
    let exit_start_ms = end_ms - exit_len_ms;
    let entrance_ms = ((HOOK_ENTRANCE_SEC * 1000.) as u64).min(exit_start_ms);
    let plateau_cap = if has_exit {
        entrance_ms.max(exit_start_ms.saturating_sub(HOOK_SETTLE_BUFFER_MS))
    } else {
        end_ms
    };
    max_cover_ms.min((entrance_ms + HOOK_SETTLE_BUFFER_MS).min(plateau_cap))
}

pub(crate) async fn cover_frame_filtered(
    ffmpeg: &Path,
    video: &Path,
    (start, duration): (f64, f64),
    filter_args: &[&str],
    time_dependent: bool,
    out: &Path,
    cancel: &CancellationToken,
) -> Result<()> {
    pick_cover(
        sample_offsets(duration, 0.05),
        |offset| {
            let mut cmd = tools::ffmpeg(ffmpeg);
            let seek = if time_dependent {
                start
            } else {
                start + offset
            };
            cmd.args(["-ss", &format!("{seek:.3}"), "-i"])
                .arg(video)
                .args(filter_args);
            if time_dependent {
                // Crop expressions must see time relative to the start of the clip.
                cmd.args(["-ss", &format!("{offset:.3}")]);
            }
            cmd
        },
        out,
        cancel,
    )
    .await
}

fn sample_offsets(duration: f64, end_pad: f64) -> impl Iterator<Item = f64> {
    [0.25, 0.8, 1.6, (duration.max(0.5) * 0.35).min(3.)]
        .into_iter()
        .map(move |offset: f64| offset.clamp(0., (duration - end_pad).max(0.)))
}

async fn pick_cover(
    offsets: impl Iterator<Item = f64>,
    command: impl Fn(f64) -> Command,
    out: &Path,
    cancel: &CancellationToken,
) -> Result<()> {
    let mut seen = Vec::new();
    let mut lit = None;
    let mut brightest = None;
    for offset in offsets {
        if seen.contains(&offset) {
            continue;
        }
        seen.push(offset);
        let Ok(output) = tools::run(
            command(offset).args([
                "-frames:v",
                "1",
                "-an",
                "-c:v",
                "png",
                "-threads",
                "1",
                "-f",
                "image2pipe",
                "pipe:1",
            ]),
            Duration::from_secs(30),
            cancel,
        )
        .await
        else {
            if cancel.is_cancelled() {
                bail!("job cancelled");
            }
            continue;
        };
        let Ok(frame) =
            image::load_from_memory_with_format(&output.stdout, image::ImageFormat::Png)
        else {
            continue;
        };
        let (brightness, sharpness) = frame_stats(&frame.to_rgb8());
        if brightest.as_ref().is_none_or(|(b, _)| brightness > *b) {
            brightest = Some((brightness, output.stdout.clone()));
        }
        if brightness >= 16. && lit.as_ref().is_none_or(|(s, _)| sharpness > *s) {
            lit = Some((sharpness, output.stdout));
        }
    }
    let (_, png) = lit
        .or(brightest)
        .ok_or_else(|| anyhow!("no decodable cover frame"))?;
    std::fs::write(out, png)?;
    Ok(())
}
fn luminance(c: &[u8; 3]) -> f64 {
    (0.299 * c[0] as f64 + 0.587 * c[1] as f64 + 0.114 * c[2] as f64).round()
}
fn frame_stats(image: &RgbImage) -> (f64, f64) {
    let (w, h) = image.dimensions();
    let gray: Vec<_> = image.pixels().map(|c| luminance(&c.0)).collect();
    let n = gray.len() as f64;
    let brightness = gray.iter().sum::<f64>() / n;
    let mut sum = 0.;
    let mut squared = 0.;
    let neighbor = |i: u32, max: u32, d: i64| {
        if max <= 1 {
            return 0;
        }
        let j = i as i64 + d;
        if j < 0 {
            1
        } else if j >= max as i64 {
            max - 2
        } else {
            j as u32
        }
    };
    let at = |x: u32, y: u32| gray[y as usize * w as usize + x as usize];
    for y in 0..h {
        for x in 0..w {
            let l = at(neighbor(x, w, -1), y)
                + at(neighbor(x, w, 1), y)
                + at(x, neighbor(y, h, -1))
                + at(x, neighbor(y, h, 1))
                - 4. * at(x, y);
            sum += l;
            squared += l * l;
        }
    }
    (brightness, (squared / n - (sum / n).powi(2)).max(0.))
}
fn smoothstep(t: f64) -> f64 {
    let t = t.clamp(0., 1.);
    t * t * (3. - 2. * t)
}
fn byte(x: f64) -> u8 {
    x.round_ties_even().clamp(0., 255.) as u8
}
fn background(frame: &RgbImage, w: u32, h: u32, focus: (f32, f32)) -> RgbImage {
    let mut img = if frame.dimensions() == (w, h) {
        frame.clone()
    } else {
        let scale = (w as f64 / frame.width() as f64).max(h as f64 / frame.height() as f64);
        let (sw, sh) = (
            ((frame.width() as f64 * scale).ceil() as u32).max(w),
            ((frame.height() as f64 * scale).ceil() as u32).max(h),
        );
        let resized = imageops::resize(frame, sw, sh, FilterType::Lanczos3);
        let origin = |size: u32, target: u32, focus: f32| {
            (size as f64 * focus as f64 - target as f64 / 2.)
                .round_ties_even()
                .clamp(0., (size - target) as f64) as u32
        };
        imageops::crop_imm(
            &resized,
            origin(sw, w, focus.0),
            origin(sh, h, focus.1),
            w,
            h,
        )
        .to_image()
    };
    let mean = (img.pixels().map(|c| luminance(&c.0)).sum::<f64>() / (w as f64 * h as f64)).round();
    for c in img.pixels_mut() {
        c.0 = c.0.map(|v| byte(mean + (v as f64 - mean) * 1.12));
        let gray = luminance(&c.0);
        c.0 = c.0.map(|v| byte(gray + (v as f64 - gray) * 1.14));
    }
    let smooth = imageops::filter3x3(
        &img,
        &[
            1. / 13.,
            1. / 13.,
            1. / 13.,
            1. / 13.,
            5. / 13.,
            1. / 13.,
            1. / 13.,
            1. / 13.,
            1. / 13.,
        ],
    );
    for (x, y, c) in img.enumerate_pixels_mut() {
        if x > 0 && x + 1 < w && y > 0 && y + 1 < h {
            let blur = smooth.get_pixel(x, y);
            for k in 0..3 {
                c[k] = byte(c[k] as f64 + (c[k] as f64 - blur[k] as f64) * 0.1);
            }
        }
        let nx = 2. * x as f64 / w.saturating_sub(1).max(1) as f64 - 1.;
        let ny = y as f64 / h.saturating_sub(1).max(1) as f64;
        let radius = nx.hypot(2. * ny - 1.);
        let top = 0.24 * (1. - ny / 0.18).clamp(0., 1.);
        let center_dist = ((ny - 0.50).abs() / 0.24).clamp(0., 1.);
        let center = 0.56 * (1. - smoothstep(center_dist));
        let bottom = 0.28 * smoothstep((ny - 0.72) / 0.28);
        let edges = 0.22 * smoothstep((radius - 0.50) / (std::f64::consts::SQRT_2 - 0.50));
        let a = byte(255. * (1. - (1. - top) * (1. - center) * (1. - bottom) * (1. - edges)))
            as f64
            / 255.;
        for (k, b) in [5., 8., 17.].into_iter().enumerate() {
            c[k] = byte(c[k] as f64 * (1. - a) + b * a);
        }
    }
    img
}

#[derive(Clone, Copy)]
struct Bounds {
    l: i32,
    t: i32,
    r: i32,
    b: i32,
}
impl Bounds {
    fn width(self) -> i32 {
        self.r - self.l
    }
    fn height(self) -> i32 {
        self.b - self.t
    }
}
fn glyphs(font: &PxScaleFont<&FontRef<'_>>, s: &str) -> (Vec<Glyph>, f32) {
    tracked_glyphs(font, s, 0.)
}
fn tracked_glyphs(font: &PxScaleFont<&FontRef<'_>>, s: &str, tracking: f32) -> (Vec<Glyph>, f32) {
    let mut prev = None;
    let mut x = 0.;
    let mut glyphs = Vec::new();
    for c in s.chars() {
        let id = font.glyph_id(c);
        if let Some(p) = prev {
            x += font.kern(p, id) + tracking;
        }
        glyphs.push(id.with_scale_and_position(font.scale, point(x, 0.)));
        x += font.h_advance(id);
        prev = Some(id);
    }
    (glyphs, x)
}
fn bounds(font: &PxScaleFont<&FontRef<'_>>, s: &str, stroke: i32, tracking: f32) -> Bounds {
    let (glyphs, advance) = tracked_glyphs(font, s, tracking);
    let mut out = Bounds {
        l: 0,
        t: 0,
        r: advance.ceil() as i32,
        b: 0,
    };
    for glyph in glyphs {
        if let Some(outline) = font.outline_glyph(glyph) {
            let b = outline.px_bounds();
            out.l = out.l.min(b.min.x as i32);
            out.r = out.r.max(b.max.x as i32);
            out.t = out.t.min(b.min.y as i32);
            out.b = out.b.max(b.max.y as i32);
        }
    }
    Bounds {
        l: out.l - stroke,
        r: out.r + stroke,
        t: out.t - stroke,
        b: out.b + stroke,
    }
}
fn balanced_lines(words: &[&str], measure: impl Fn(&str) -> i32, max_width: i32) -> Vec<String> {
    let n = words.len();
    if n == 0 {
        return vec![];
    }
    let mut widths = vec![vec![0; n + 1]; n];
    for i in 0..n {
        for j in i + 1..=n {
            widths[i][j] = measure(&words[i..j].join(" "));
        }
    }
    for count in 1..=3.min(n) {
        let mut best = (f64::INFINITY, Vec::new());
        let mut check = |spans: &[(usize, usize)]| {
            let sizes: Vec<_> = spans.iter().map(|&(a, b)| widths[a][b]).collect();
            if sizes.iter().any(|s| *s > max_width) {
                return;
            }
            let mean = sizes.iter().sum::<i32>() as f64 / count as f64;
            let mut score = sizes
                .iter()
                .map(|s| (*s as f64 - mean).powi(2))
                .sum::<f64>();
            let &(a, b) = spans.last().unwrap();
            if count > 1 && b - a == 1 && (sizes[count - 1] as f64) < mean * 0.65 {
                score += (max_width as f64).powi(2);
            }
            if score < best.0 {
                best = (
                    score,
                    spans.iter().map(|&(a, b)| words[a..b].join(" ")).collect(),
                );
            }
        };
        match count {
            1 => check(&[(0, n)]),
            2 => {
                for a in 1..n {
                    check(&[(0, a), (a, n)]);
                }
            }
            _ => {
                for a in 1..n {
                    for b in a + 1..n {
                        check(&[(0, a), (a, b), (b, n)]);
                    }
                }
            }
        }
        if !best.1.is_empty() {
            return best.1;
        }
    }
    vec![]
}

fn preview_line_width(line: &str, size: f32, scale: f32) -> i32 {
    let units: f32 = line
        .chars()
        .map(|ch| match ch {
            ' ' => 0.30,
            '…' => 0.84,
            _ if "I|!1.,;:'\"’‘·".contains(ch) => 0.36,
            _ if "JLT()[]{}/\\-".contains(ch) => 0.58,
            _ if "MW@".contains(ch) => 0.96,
            _ if "OQGDHNU".contains(ch) => 0.78,
            _ => 0.69,
        })
        .sum();
    let reserve = 2. * (0.05 * size / scale).round().max(2.) * scale;
    ((units * size + reserve) / 0.94).ceil() as i32
}

fn glyph_mask(mask: &mut GrayImage, font: &PxScaleFont<&FontRef<'_>>, text: &str, x: f32, y: i32) {
    draw_glyphs(mask, font, glyphs(font, text).0, x, y);
}
fn draw_glyphs(
    mask: &mut GrayImage,
    font: &PxScaleFont<&FontRef<'_>>,
    glyphs: Vec<Glyph>,
    x: f32,
    y: i32,
) {
    for mut glyph in glyphs {
        glyph.position.x += x;
        glyph.position.y += y as f32;
        if let Some(o) = font.outline_glyph(glyph) {
            let b = o.px_bounds();
            o.draw(|x, y, c| {
                let x = x as i32 + b.min.x as i32;
                let y = y as i32 + b.min.y as i32;
                if x >= 0 && y >= 0 && (x as u32) < mask.width() && (y as u32) < mask.height() {
                    let dest = mask.get_pixel_mut(x as u32, y as u32);
                    dest[0] = dest[0].max(byte(c as f64 * 255.));
                }
            });
        }
    }
}
fn dilate(mask: &GrayImage, r: i32) -> GrayImage {
    let mut out = GrayImage::new(mask.width(), mask.height());
    let offsets: Vec<_> = (-r..=r)
        .flat_map(|y| {
            (-r..=r)
                .filter(move |x| x * x + y * y <= r * r)
                .map(move |x| (x, y))
        })
        .collect();
    for (x, y, p) in mask.enumerate_pixels().filter(|(_, _, p)| p[0] > 0) {
        for &(dx, dy) in &offsets {
            let nx = x as i32 + dx;
            let ny = y as i32 + dy;
            if nx >= 0 && ny >= 0 && (nx as u32) < out.width() && (ny as u32) < out.height() {
                let dst = out.get_pixel_mut(nx as u32, ny as u32);
                dst[0] = dst[0].max(p[0]);
            }
        }
    }
    out
}
fn composite_xy(
    img: &mut RgbImage,
    mask: &GrayImage,
    color: [u8; 3],
    opacity: f64,
    dx: i32,
    dy: i32,
) {
    let (w, h) = (img.width() as i32, img.height() as i32);
    for (x, y, p) in mask.enumerate_pixels().filter(|(_, _, p)| p[0] > 0) {
        let nx = x as i32 + dx;
        let ny = y as i32 + dy;
        if nx < 0 || nx >= w || ny < 0 || ny >= h {
            continue;
        }
        let c = img.get_pixel_mut(nx as u32, ny as u32);
        let a = p[0] as f64 / 255. * opacity;
        blend(c, color, a);
    }
}
fn blend(pixel: &mut image::Rgb<u8>, color: [u8; 3], alpha: f64) {
    for k in 0..3 {
        pixel[k] = byte(pixel[k] as f64 * (1. - alpha) + color[k] as f64 * alpha);
    }
}
fn composite(img: &mut RgbImage, mask: &GrayImage, color: [u8; 3], opacity: f64, dy: i32) {
    composite_xy(img, mask, color, opacity, 0, dy);
}
fn rounded_rect_mask(
    w: u32,
    h: u32,
    left: i32,
    top: i32,
    rw: i32,
    rh: i32,
    radius: f64,
) -> GrayImage {
    let mut mask = GrayImage::new(w, h);
    if rw <= 0 || rh <= 0 {
        return mask;
    }
    let r = radius.clamp(0., (rw.min(rh) as f64) / 2.);
    let x0 = left.max(0);
    let x1 = (left + rw).min(w as i32);
    let y0 = top.max(0);
    let y1 = (top + rh).min(h as i32);
    for y in y0..y1 {
        let cy = (y - top) as f64 + 0.5;
        let dy = cy - cy.clamp(r, rh as f64 - r);
        for x in x0..x1 {
            let cx = (x - left) as f64 + 0.5;
            let dx = cx - cx.clamp(r, rw as f64 - r);
            let dist = dx.hypot(dy);
            if dist <= r + 0.5 {
                let cov = (r + 0.5 - dist).clamp(0., 1.);
                mask.put_pixel(x as u32, y as u32, Luma([byte(cov * 255.)]));
            }
        }
    }
    mask
}
fn rounded_rect_border_mask(
    w: u32,
    h: u32,
    left: i32,
    top: i32,
    rw: i32,
    rh: i32,
    radius: f64,
    thickness: i32,
) -> GrayImage {
    let t = thickness.max(1);
    let outer = rounded_rect_mask(w, h, left, top, rw, rh, radius);
    let inner = rounded_rect_mask(
        w,
        h,
        left + t,
        top + t,
        rw - 2 * t,
        rh - 2 * t,
        (radius - t as f64).max(0.),
    );
    let mut out = GrayImage::new(w, h);
    for (p, (o, i)) in out.pixels_mut().zip(outer.pixels().zip(inner.pixels())) {
        p[0] = o[0].saturating_sub(i[0]);
    }
    out
}
fn pill_mask(w: u32, h: u32, top: i32, pill_h: i32) -> GrayImage {
    let pw = (w as f32 * 0.105).round_ties_even().max(1.) as i32;
    let left = (w as i32 - pw) / 2;
    rounded_rect_mask(w, h, left, top, pw, pill_h, (pill_h.min(pw)) as f64 / 2.)
}
struct CardStyle {
    width: f32,
    font_size: f32,
    padding: [f32; 3],
    border: f32,
    radius: f32,
}

fn card_style(template: HookTemplate) -> Option<CardStyle> {
    let (width, font_size, padding, border, radius) = match template {
        HookTemplate::GoldLuxe => (0.86, 0.92, [0.55, 0.72, 0.55], 0.055, 0.06),
        HookTemplate::TapeSlam => (0.90, 1.04, [0.40, 0.70, 0.34], 0., 0.03),
        HookTemplate::SignalGlitch => (0.88, 1.14, [0.72, 0.50, 0.50], 0., 0.04),
        _ => return None,
    };
    Some(CardStyle {
        width,
        font_size,
        padding,
        border,
        radius,
    })
}

fn paint_tape(img: &mut RgbImage, card: &GrayImage, ink: &GrayImage, size: f32) {
    let (sin, cos) = 2.8_f32.to_radians().sin_cos();
    let (cx, cy) = (
        (img.width() as f32 - 1.) / 2.,
        (img.height() as f32 - 1.) / 2.,
    );
    let (rx, ry) = (
        (card.width() as f32 - 1.) / 2.,
        (card.height() as f32 - 1.) / 2.,
    );
    let extent_x = cos * (rx + size * 0.07) + sin * (ry + size * 0.09) + 2.;
    let extent_y = sin * (rx + size * 0.07) + cos * (ry + size * 0.09) + 2.;
    let sample = |mask, x, y| {
        imageops::interpolate_bilinear(mask, x, y).map_or(0., |p: Luma<u8>| p[0] as f64 / 255.)
    };
    for y in ((cy - extent_y).floor() as u32)..((cy + extent_y).ceil() as u32).min(img.height()) {
        for x in ((cx - extent_x).floor() as u32)..((cx + extent_x).ceil() as u32).min(img.width())
        {
            let (dx, dy) = (x as f32 - cx, y as f32 - cy);
            let u = cos * dx - sin * dy + rx;
            let v = sin * dx + cos * dy + ry;
            let pixel = img.get_pixel_mut(x, y);
            let shadow = sample(card, u - size * 0.07, v - size * 0.09);
            blend(pixel, [26, 20, 12], shadow * 0.4);
            let paper = sample(card, u, v);
            let edge = (v + size * 0.08 - card.height() as f32 + 1.).clamp(0., 1.);
            blend(pixel, TAPE_FILL, paper);
            blend(pixel, TAPE_EDGE, paper * edge as f64);
            blend(pixel, TAPE_INK, sample(ink, u, v));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn paint_card(
    img: &mut RgbImage,
    template: HookTemplate,
    style: CardStyle,
    font: &PxScaleFont<&FontRef<'_>>,
    size: f32,
    lines: &[String],
    boxes: &[Bounds],
    text_width: i32,
) {
    let (w, h) = img.dimensions();
    let em = |value: f32| (size * value).round() as i32;
    let [pad_top, pad_x, pad_bottom] = style.padding.map(em);
    let border = em(style.border);
    let tape = template == HookTemplate::TapeSlam;
    let tape_rule_h = em(0.08).max(1);
    let line_height = size * 1.13;
    let card_w = text_width + 2 * (pad_x + border);
    let card_h = (line_height * lines.len() as f32).round() as i32
        + pad_top
        + pad_bottom
        + 2 * border
        + if tape { em(0.14) + tape_rule_h } else { 0 };
    // The tape uses card-local masks with a transparent pixel for bilinear sampling.
    let (mw, mh, l, t) = if tape {
        ((card_w + 2) as u32, (card_h + 2) as u32, 1, 1)
    } else {
        (w, h, (w as i32 - card_w) / 2, (h as i32 - card_h) / 2)
    };
    let radius = f64::from(size * style.radius);
    let shape = |x, y, w, h, radius: f64| rounded_rect_mask(mw, mh, x, y, w, h, radius.max(0.5));
    let card = shape(l, t, card_w, card_h, radius);
    let mut text = GrayImage::new(mw, mh);
    let first_baseline = (line_height + font.ascent() + font.descent()) / 2.;
    for (i, (line, b)) in lines.iter().zip(boxes).enumerate() {
        let x = l as f32 + (card_w - b.width()) as f32 / 2. - b.l as f32;
        let baseline =
            t + border + pad_top + (first_baseline + i as f32 * line_height).round() as i32;
        draw_glyphs(
            &mut text,
            font,
            tracked_glyphs(font, line, -0.01 * size).0,
            x,
            baseline,
        );
    }
    let rect = |x, y, w, h| shape(x, y, w, h, 0.);
    match template {
        HookTemplate::GoldLuxe => {
            composite(
                img,
                &imageops::blur(&card, size * 0.10),
                [0; 3],
                136. / 255.,
                em(0.12),
            );
            let inset_shape = |inset, r| {
                shape(
                    l + inset,
                    t + inset,
                    card_w - 2 * inset,
                    card_h - 2 * inset,
                    r,
                )
            };
            composite(img, &card, LUXE_GOLD, 1., 0);
            composite(
                img,
                &inset_shape(border, radius - f64::from(border)),
                LUXE_FILL,
                1.,
                0,
            );
            composite(img, &inset_shape(border + em(0.10), 0.), LUXE_GOLD, 1., 0);
            composite(img, &inset_shape(border + em(0.15), 0.), LUXE_FILL, 1., 0);
            composite(img, &text, [110, 84, 32], 1., em(0.045));
            composite(img, &text, LUXE_TEXT, 1., 0);
        }
        HookTemplate::TapeSlam => {
            let rule_w = (0.38 * (card_w - 2 * pad_x) as f32).round() as i32;
            for y in t + card_h - pad_bottom - tape_rule_h..t + card_h - pad_bottom {
                for x in l + (card_w - rule_w) / 2..l + (card_w + rule_w) / 2 {
                    text.put_pixel(x as u32, y as u32, Luma([255]));
                }
            }
            paint_tape(img, &card, &text, size);
        }
        HookTemplate::SignalGlitch => {
            composite_xy(img, &card, SIGNAL_CYAN, 1., -em(0.12), 0);
            composite_xy(img, &card, SIGNAL_RED, 1., em(0.12), 0);
            composite(img, &card, SIGNAL_FILL, 1., 0);
            let period = size * 0.62;
            let stripe_start = size * 0.55;
            let stripe_end = |y: f32| {
                (y / period).floor() * (period - stripe_start) + (y % period - stripe_start).max(0.)
            };
            for dy in 0..card_h {
                let coverage = stripe_end(dy as f32 + 1.) - stripe_end(dy as f32);
                if coverage <= 0. || !(0..h as i32).contains(&(t + dy)) {
                    continue;
                }
                for x in l.max(0)..(l + card_w).min(w as i32) {
                    let y = (t + dy) as u32;
                    let a = f64::from(card.get_pixel(x as u32, y)[0]) / 255.;
                    blend(
                        img.get_pixel_mut(x as u32, y),
                        SIGNAL_TEXT,
                        0.16 * a * f64::from(coverage),
                    );
                }
            }
            let bar = rect(
                l + (card_w as f32 * 0.09).round() as i32,
                t + em(0.20),
                (card_w as f32 * 0.42).round() as i32,
                em(0.09).max(1),
            );
            composite_xy(img, &bar, SIGNAL_CYAN, 1., em(0.62), em(0.16));
            composite(img, &bar, SIGNAL_RED, 1., 0);
            let accent = rect(l, t + card_h - em(0.10) - em(0.12), card_w, em(0.12));
            composite(img, &accent, SIGNAL_TEXT, 1., 0);
            composite_xy(img, &text, SIGNAL_CYAN, 1., -em(0.055), 0);
            composite_xy(img, &text, SIGNAL_RED, 1., em(0.055), 0);
            composite(img, &text, SIGNAL_TEXT, 1., 0);
        }
        _ => unreachable!(),
    }
}

fn is_tactile_template(template: HookTemplate) -> bool {
    matches!(
        template,
        HookTemplate::MarkerSwipe
            | HookTemplate::NoteCard
            | HookTemplate::StaggerBlock
            | HookTemplate::PosterStamp
            | HookTemplate::StickyPad
            | HookTemplate::ReplyBubble
            | HookTemplate::RetroPopup
            | HookTemplate::ReceiptTicket
            | HookTemplate::HazardTag
            | HookTemplate::HeadlinePress
            | HookTemplate::PriceTag
            | HookTemplate::SocialPost
            | HookTemplate::TicketStub
            | HookTemplate::DossierTab
            | HookTemplate::SearchBar
            | HookTemplate::DmStack
            | HookTemplate::ParcelLabel
            | HookTemplate::RedactedDoc
            | HookTemplate::CassetteLabel
            | HookTemplate::DropSticker
    )
}

fn template_font_spec(template: HookTemplate) -> (&'static str, &'static [u8]) {
    match template {
        HookTemplate::Editorial
        | HookTemplate::GoldLuxe
        | HookTemplate::MarkerSwipe
        | HookTemplate::NoteCard
        | HookTemplate::StaggerBlock
        | HookTemplate::PosterStamp
        | HookTemplate::StickyPad
        | HookTemplate::ReplyBubble
        | HookTemplate::RetroPopup
        | HookTemplate::ReceiptTicket
        | HookTemplate::HazardTag
        | HookTemplate::HeadlinePress
        | HookTemplate::PriceTag
        | HookTemplate::SocialPost
        | HookTemplate::TicketStub
        | HookTemplate::DossierTab
        | HookTemplate::SearchBar
        | HookTemplate::DmStack
        | HookTemplate::ParcelLabel
        | HookTemplate::RedactedDoc
        | HookTemplate::CassetteLabel
        | HookTemplate::DropSticker => ("Montserrat-Bold.ttf", FONT_MONTSERRAT),
        HookTemplate::BoldBox | HookTemplate::TapeSlam => ("Anton-Regular.ttf", FONT_ANTON),
        HookTemplate::PaperCut => ("PlusJakartaSans-Bold.ttf", FONT_JAKARTA),
        HookTemplate::NeonPulse | HookTemplate::SignalGlitch => {
            ("BebasNeue-Regular.ttf", FONT_BEBAS)
        }
        HookTemplate::Breaking => ("Oswald-Bold.ttf", FONT_OSWALD),
        HookTemplate::ComicPop => ("Bangers-Regular.ttf", FONT_BANGERS),
    }
}
fn template_background(
    frame: &RgbImage,
    w: u32,
    h: u32,
    focus: (f32, f32),
    template: HookTemplate,
) -> RgbImage {
    let mut img = background(frame, w, h, focus);
    if is_tactile_template(template)
        || matches!(
            template,
            HookTemplate::Editorial
                | HookTemplate::GoldLuxe
                | HookTemplate::TapeSlam
                | HookTemplate::SignalGlitch
        )
    {
        return img;
    }
    let wf = w.saturating_sub(1).max(1) as f64;
    let hf = h.saturating_sub(1).max(1) as f64;
    for (x, y, c) in img.enumerate_pixels_mut() {
        let u = x as f64 / wf;
        let v = y as f64 / hf;
        let nx = 2. * u - 1.;
        let ny = 2. * v - 1.;
        let rad = nx.hypot(ny);
        let (tint, alpha) = match template {
            HookTemplate::BoldBox => {
                let a = 0.20 + 0.24 * smoothstep((rad - 0.35) / 1.05);
                ([14., 11., 18.], a)
            }
            HookTemplate::PaperCut => {
                let a = 0.24 + 0.18 * smoothstep((rad - 0.3) / 1.1);
                ([24., 18., 15.], a)
            }
            HookTemplate::NeonPulse => {
                let magenta = (1. - ((u - 0.15).hypot(v - 0.22) / 0.95).clamp(0., 1.)).powi(2);
                let cyan = (1. - ((u - 0.85).hypot(v - 0.78) / 0.95).clamp(0., 1.)).powi(2);
                let base_a = 0.32;
                let r = 12. * (1. - magenta) + 192. * magenta * 0.55;
                let g = 10. * (1. - cyan) + 182. * cyan * 0.45;
                let b = 34. + 180. * (magenta * 0.45 + cyan * 0.55).min(1.);
                (
                    [r.min(255.), g.min(255.), b.min(255.)],
                    base_a + 0.22 * (magenta + cyan).min(1.),
                )
            }
            HookTemplate::Breaking => {
                let red_band = (1. - ((v - 0.5).abs() / 0.32).clamp(0., 1.)).powi(2);
                let r = 14. + 120. * red_band * 0.4;
                let g = 11.;
                let b = 16.;
                ([r, g, b], 0.24 + 0.20 * smoothstep((rad - 0.4) / 1.0))
            }
            HookTemplate::ComicPop => {
                let spot = (1. - (rad / 0.88).clamp(0., 1.)).powi(2);
                let r = 20. + 215. * spot * 0.28;
                let g = 14. + 60. * spot * 0.25;
                let b = 52. + 160. * spot * 0.35;
                (
                    [r.min(255.), g.min(255.), b.min(255.)],
                    0.28 + 0.20 * (1. - spot),
                )
            }
            _ => unreachable!(),
        };
        let a = alpha.clamp(0., 0.85);
        for k in 0..3 {
            c[k] = byte(c[k] as f64 * (1. - a) + tint[k] * a);
        }
    }
    img
}
#[allow(clippy::too_many_arguments)]
pub fn render_hook_thumbnail(
    cover_png: impl AsRef<Path>,
    hook_text: &str,
    width: u32,
    height: u32,
    face_focus: Option<(f32, f32)>,
    font_dir: impl AsRef<Path>,
    out_png: impl AsRef<Path>,
) -> Result<()> {
    render_hook_thumbnail_with_template(
        cover_png,
        hook_text,
        width,
        height,
        face_focus,
        font_dir,
        HookTemplate::Editorial,
        out_png,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn render_hook_thumbnail_with_template(
    cover_png: impl AsRef<Path>,
    hook_text: &str,
    width: u32,
    height: u32,
    face_focus: Option<(f32, f32)>,
    font_dir: impl AsRef<Path>,
    template: HookTemplate,
    out_png: impl AsRef<Path>,
) -> Result<()> {
    if width == 0 || height == 0 {
        bail!("invalid thumbnail size");
    }
    let frame = image::open(cover_png.as_ref())
        .context("open cover frame")?
        .to_rgb8();
    let focus = face_focus
        .filter(|(x, y)| x.is_finite() && y.is_finite())
        .unwrap_or((0.5, 0.38));
    let mut img = template_background(&frame, width, height, focus, template);
    paint_hook_text(&mut img, hook_text, font_dir.as_ref(), template)?;
    img.save_with_format(out_png, image::ImageFormat::Png)?;
    Ok(())
}

/// Output paths for the two intro layers.
#[derive(Clone, Copy)]
pub struct IntroLayers<'a> {
    pub background: &'a Path,
    pub text: &'a Path,
}

/// Background and text layers for the animated intro, plus the flat poster.
/// The background holds media, scrim, and template artwork; the text layer
/// holds the headline block (glyphs, card, accent rule) with straight alpha.
#[allow(clippy::too_many_arguments)]
pub fn render_hook_layers(
    cover_png: impl AsRef<Path>,
    hook_text: &str,
    width: u32,
    height: u32,
    face_focus: Option<(f32, f32)>,
    font_dir: impl AsRef<Path>,
    template: HookTemplate,
    out_png: impl AsRef<Path>,
    layers: IntroLayers<'_>,
) -> Result<()> {
    if width == 0 || height == 0 {
        bail!("invalid thumbnail size");
    }
    let frame = image::open(cover_png.as_ref())
        .context("open cover frame")?
        .to_rgb8();
    let focus = face_focus
        .filter(|(x, y)| x.is_finite() && y.is_finite())
        .unwrap_or((0.5, 0.38));
    let background = template_background(&frame, width, height, focus, template);
    let mut img = background.clone();
    paint_hook_text(&mut img, hook_text, font_dir.as_ref(), template)?;
    img.save_with_format(out_png, image::ImageFormat::Png)?;
    background.save_with_format(layers.background, image::ImageFormat::Png)?;
    text_layer(width, height, |canvas| {
        paint_hook_text(canvas, hook_text, font_dir.as_ref(), template)
    })?
    .save_with_format(layers.text, image::ImageFormat::Png)?;
    Ok(())
}

pub(crate) fn render_live_banner(
    text: &str,
    width: u32,
    height: u32,
    font_dir: &Path,
    template: HookTemplate,
    out: &Path,
) -> Result<()> {
    let layer = text_layer(width, height, |canvas| {
        paint_hook_text(canvas, text, font_dir, template)
    })?;
    let (mut left, mut top, mut right, mut bottom) = (width, height, 0, 0);
    for (x, y, _) in layer.enumerate_pixels().filter(|(_, _, p)| p[3] > 1) {
        left = left.min(x);
        top = top.min(y);
        right = right.max(x + 1);
        bottom = bottom.max(y + 1);
    }
    if right <= left || bottom <= top {
        bail!("empty live hook text");
    }
    let cropped = imageops::crop_imm(&layer, left, top, right - left, bottom - top).to_image();
    let max_h = (f64::from(height) * LIVE_HOOK_HEIGHT_FRACTION) as u32;
    let scale = (f64::from(max_h - 4) / f64::from(cropped.height()))
        .min(f64::from(width) * 0.86 / f64::from(cropped.width()))
        .min(1.);
    let (w, h) = (
        (f64::from(cropped.width()) * scale).round().max(1.) as u32,
        (f64::from(cropped.height()) * scale).round().max(1.) as u32,
    );
    let mut banner = RgbaImage::new(width, h + 4);
    let resized = imageops::resize(&cropped, w, h, FilterType::Lanczos3);
    imageops::overlay(&mut banner, &resized, i64::from((width - w) / 2), 2);
    banner.save(out)?;
    Ok(())
}

pub(crate) fn render_micro_prompt(text: &str, width: u32, height: u32, out: &Path) -> Result<()> {
    let font =
        FontRef::try_from_slice(FONT_JAKARTA).map_err(|_| anyhow!("invalid bundled badge font"))?;
    let size = height as f32 * 0.023;
    let max_width = width as f32 * 0.72;
    let scaled = (&font).into_scaled(size);
    let measured = bounds(&scaled, text, 0, 0.).width().max(1) as f32;
    let scaled = (&font).into_scaled(size * (max_width / measured).min(1.));
    let ink = bounds(&scaled, text, 0, 0.);
    let pad_x = (size * 0.55).ceil() as i32;
    let pad_y = (size * 0.32).ceil() as i32;
    let (w, h) = (ink.width() + pad_x * 2, ink.height() + pad_y * 2);
    let card = rounded_rect_mask(w as u32, h as u32, 0, 0, w, h, f64::from(pad_y));
    let mut glyphs = GrayImage::new(w as u32, h as u32);
    glyph_mask(
        &mut glyphs,
        &scaled,
        text,
        (pad_x - ink.l) as f32,
        pad_y - ink.t,
    );
    text_layer(w as u32, h as u32, |canvas| {
        composite(canvas, &card, STROKE, 0.94, 0);
        composite(canvas, &glyphs, WHITE, 1., 0);
        Ok(())
    })?
    .save(out)?;
    Ok(())
}

/// Every paint step is `p * (1 - a) + c * a`, so painting over black and over
/// white recovers the layer's straight alpha and color exactly (up to rounding).
fn text_layer(
    width: u32,
    height: u32,
    paint: impl Fn(&mut RgbImage) -> Result<()>,
) -> Result<RgbaImage> {
    let mut black = RgbImage::new(width, height);
    let mut white = RgbImage::from_pixel(width, height, image::Rgb([255; 3]));
    paint(&mut black)?;
    paint(&mut white)?;
    Ok(RgbaImage::from_fn(width, height, |x, y| {
        let (b, w) = (black.get_pixel(x, y).0, white.get_pixel(x, y).0);
        let spread = (0..3).map(|k| w[k] as f64 - b[k] as f64).sum::<f64>() / 3.;
        let alpha = (1. - spread / 255.).clamp(0., 1.);
        if alpha <= 0. {
            return Rgba([0; 4]);
        }
        Rgba([
            byte(b[0] as f64 / alpha),
            byte(b[1] as f64 / alpha),
            byte(b[2] as f64 / alpha),
            byte(alpha * 255.),
        ])
    }))
}

fn paint_hook_text(
    img: &mut RgbImage,
    hook_text: &str,
    font_dir: &Path,
    template: HookTemplate,
) -> Result<()> {
    let (width, height) = img.dimensions();
    let cleaned = hook_text.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = cleaned
        .trim_matches(['"', '\'', '“', '”', '‘', '’', '«', '»'])
        .trim();
    let s = if template == HookTemplate::PaperCut {
        cut(trimmed, 80)
    } else {
        cut(&trimmed.to_uppercase(), 80)
    };
    let words: Vec<_> = s.split_whitespace().collect();
    if !words.is_empty() {
        let (font_file, bundled_font) = template_font_spec(template);
        let primary = std::fs::read(font_dir.join(font_file)).ok();
        let font = primary
            .as_deref()
            .and_then(|b| FontRef::try_from_slice(b).ok())
            .unwrap_or(
                FontRef::try_from_slice(bundled_font)
                    .map_err(|_| anyhow!("invalid bundled font {font_file}"))?,
            );
        if is_tactile_template(template) {
            let label_bytes = std::fs::read(font_dir.join("PlusJakartaSans-Bold.ttf")).ok();
            let label_font = label_bytes
                .as_deref()
                .and_then(|b| FontRef::try_from_slice(b).ok())
                .unwrap_or(
                    FontRef::try_from_slice(FONT_JAKARTA)
                        .map_err(|_| anyhow!("invalid bundled font PlusJakartaSans-Bold.ttf"))?,
                );
            paint_tactile_hook(img, template, &font, &label_font, &words);
            return Ok(());
        }
        let (w, h) = (width as f32, height as f32);
        let (base_max_w, base_start, ref_start, scale) = if height > width {
            (w * 0.74, w * 0.078, (1080_f32 * 0.078).round(), w / 1080.)
        } else if width == height {
            (w * 0.80, w * 0.068, (1080_f32 * 0.068).round(), w / 1080.)
        } else {
            (w * 0.76, h * 0.080, (1080_f32 * 0.080).round(), w / 1920.)
        };
        let style = card_style(template);
        let (max_w, start) = match template {
            HookTemplate::Editorial => (base_max_w, base_start),
            HookTemplate::BoldBox => (base_max_w * 0.90, base_start * 1.12),
            HookTemplate::PaperCut => (base_max_w * 0.84, base_start * 0.88),
            HookTemplate::NeonPulse => (base_max_w * 0.88, base_start * 1.22),
            HookTemplate::Breaking => (base_max_w * 0.86, base_start * 1.02),
            HookTemplate::ComicPop => (base_max_w * 0.94, base_start * 1.18),
            HookTemplate::GoldLuxe | HookTemplate::TapeSlam | HookTemplate::SignalGlitch => {
                let style = style.as_ref().unwrap();
                (
                    base_max_w * style.width,
                    (ref_start * style.font_size).round() * scale,
                )
            }
            _ => unreachable!(),
        };
        let min = if style.is_some() {
            (48. * scale).max(10.)
        } else {
            (w.min(h) * 0.044).round_ties_even().max(1.)
        };
        let mut size = if style.is_some() {
            start.max(min)
        } else {
            start.round_ties_even().max(min)
        };
        let step = if style.is_some() { 4. * scale } else { 4. };
        let stroke_ratio = match template {
            HookTemplate::PaperCut
            | HookTemplate::BoldBox
            | HookTemplate::GoldLuxe
            | HookTemplate::TapeSlam
            | HookTemplate::SignalGlitch => 0.0,
            HookTemplate::ComicPop => 0.075,
            HookTemplate::NeonPulse | HookTemplate::Breaking => 0.04,
            HookTemplate::Editorial => 0.05,
            _ => unreachable!(),
        };
        let fit_width = |font: &PxScaleFont<&FontRef<'_>>, line: &str, stroke, size: f32| {
            if let Some(style) = &style {
                let inset = (size * style.padding[1]).round() + (size * style.border).round();
                // Match the web's wrap estimate and keep actual glyphs inside the padded card.
                let actual = bounds(font, line, 0, -0.01 * size).width() + 2 * inset as i32;
                actual.max(preview_line_width(line, size, scale))
            } else {
                bounds(font, line, stroke, 0.).width()
            }
        };
        let (scaled, stroke, mut lines) = loop {
            let scaled = (&font).into_scaled(
                font.pt_to_px_scale(size * 0.75)
                    .unwrap_or(PxScale::from(size)),
            );
            let stroke = if stroke_ratio > 0. {
                (size * stroke_ratio).round_ties_even().max(2.) as i32
            } else {
                0
            };
            let lines = balanced_lines(
                &words,
                |s| fit_width(&scaled, s, stroke, size),
                max_w as i32,
            );
            if !lines.is_empty() || size == min {
                break (scaled, stroke, lines);
            }
            size = (size - step).max(min);
        };
        let measure = |s: &str| fit_width(&scaled, s, stroke, size);
        if lines.is_empty() {
            for n in (1..=words.len()).rev() {
                let last = format!("{}…", words[n - 1]);
                let mut tokens = words[..n - 1].to_vec();
                tokens.push(&last);
                lines = balanced_lines(&tokens, measure, max_w as i32);
                if !lines.is_empty() {
                    break;
                }
            }
            if lines.is_empty() {
                let mut prefix = words[0].to_owned();
                while !prefix.is_empty() && measure(&format!("{prefix}…")) > max_w as i32 {
                    prefix.pop();
                }
                lines = vec![format!("{prefix}…")];
            }
        }
        let tracking = if style.is_some() { -0.01 * size } else { 0. };
        let boxes: Vec<_> = lines
            .iter()
            .map(|s| bounds(&scaled, s, stroke, tracking))
            .collect();
        let gap = match template {
            HookTemplate::BoldBox => (size * 0.28).round_ties_even().max(10.) as i32,
            HookTemplate::PaperCut => (size * 0.22).round_ties_even().max(8.) as i32,
            _ => (size * 0.13).round_ties_even() as i32,
        };
        let pill_h = (h * 0.005).round_ties_even().max(4.) as i32;
        let pill_gap = (size * 0.38).round_ties_even().max(8.) as i32;
        let text_h = boxes.iter().map(|b| b.height()).sum::<i32>() + gap * (lines.len() as i32 - 1);
        let max_line_w = boxes.iter().map(|b| b.width()).max().unwrap_or(0);

        match template {
            HookTemplate::GoldLuxe | HookTemplate::TapeSlam | HookTemplate::SignalGlitch => {
                paint_card(
                    img,
                    template,
                    style.unwrap(),
                    &scaled,
                    size,
                    &lines,
                    &boxes,
                    max_line_w,
                );
            }
            HookTemplate::Editorial => {
                let total_h = pill_h + pill_gap + text_h;
                let block_top = ((height as i32 - total_h) / 2).max(0);
                let headline_top = block_top + pill_h + pill_gap;
                let mut y = headline_top;
                let mut white = GrayImage::new(width, height);
                let mut gold = white.clone();
                for (i, (line, b)) in lines.iter().zip(boxes).enumerate() {
                    let x = ((width as f32 - b.width() as f32) / 2. - b.l as f32).round_ties_even();
                    let baseline = y - b.t;
                    y += b.height() + gap;
                    let tokens: Vec<_> = line.split_whitespace().collect();
                    if lines.len() == 1 && tokens.len() > 1 {
                        let split = tokens.len() / 2;
                        let first = tokens[..split].join(" ");
                        let second = tokens[split..].join(" ");
                        glyph_mask(&mut white, &scaled, &first, x, baseline);
                        let sx = x + glyphs(&scaled, line).1 - glyphs(&scaled, &second).1;
                        glyph_mask(&mut gold, &scaled, &second, sx, baseline);
                    } else {
                        glyph_mask(
                            if i + 1 == lines.len() {
                                &mut gold
                            } else {
                                &mut white
                            },
                            &scaled,
                            line,
                            x,
                            baseline,
                        );
                    }
                }
                let pill = pill_mask(width, height, block_top, pill_h);
                composite(img, &imageops::blur(&pill, 12.), GOLD, 90. / 255., 0);
                let mut body = white.clone();
                for (p, q) in body.pixels_mut().zip(gold.pixels()) {
                    p[0] = p[0].max(q[0]);
                }
                let outline = dilate(&body, stroke);
                composite(
                    img,
                    &imageops::blur(&outline, (size * 0.18).round_ties_even().max(8.)),
                    [0; 3],
                    225. / 255.,
                    (size * 0.10).round_ties_even().max(6.) as i32,
                );
                composite(img, &pill, GOLD, 1., 0);
                composite(img, &outline, STROKE, 1., 0);
                composite(img, &white, WHITE, 1., 0);
                composite(img, &gold, GOLD, 1., 0);
            }
            HookTemplate::BoldBox => {
                let pad_x = (size * 0.34).round_ties_even().max(12.) as i32;
                let pad_y = (size * 0.16).round_ties_even().max(6.) as i32;
                let strip_gap = (size * 0.18).round_ties_even().max(8.) as i32;
                let strip_heights: Vec<i32> =
                    boxes.iter().map(|b| b.height() + pad_y * 2).collect();
                let total_h: i32 =
                    strip_heights.iter().sum::<i32>() + strip_gap * (lines.len() as i32 - 1);
                let mut y = ((height as i32 - total_h) / 2).max(0);
                let radius = (size * 0.16).max(6.) as f64;
                let border_t = (size * 0.045).round_ties_even().max(2.) as i32;
                let shadow_off = (size * 0.09).round_ties_even().max(4.) as i32;
                let mut text_mask = GrayImage::new(width, height);
                for (i, ((line, b), sh)) in lines
                    .iter()
                    .zip(boxes.iter())
                    .zip(strip_heights.iter())
                    .enumerate()
                {
                    let sw = (b.width() + pad_x * 2).min(width as i32 - 16);
                    let sx = (width as i32 - sw) / 2;
                    let is_last = i + 1 == lines.len();
                    let fill = if is_last { GOLD } else { WHITE };
                    let rect = rounded_rect_mask(width, height, sx, y, sw, *sh, radius);
                    composite_xy(img, &rect, [9, 9, 11], 0.92, shadow_off, shadow_off);
                    composite(img, &rect, fill, 1.0, 0);
                    let border =
                        rounded_rect_border_mask(width, height, sx, y, sw, *sh, radius, border_t);
                    composite(img, &border, [9, 9, 11], 1.0, 0);
                    let tx =
                        ((width as f32 - b.width() as f32) / 2. - b.l as f32).round_ties_even();
                    let baseline = y + pad_y - b.t;
                    glyph_mask(&mut text_mask, &scaled, line, tx, baseline);
                    y += *sh + strip_gap;
                }
                composite(img, &text_mask, [9, 9, 11], 1.0, 0);
            }
            HookTemplate::PaperCut => {
                let pad_x = (size * 0.65).round_ties_even().max(24.) as i32;
                let pad_y = (size * 0.50).round_ties_even().max(20.) as i32;
                let bar_h = (h * 0.005).round_ties_even().max(4.) as i32;
                let bar_gap = (size * 0.34).round_ties_even().max(10.) as i32;
                let card_w = (max_line_w + pad_x * 2).min((w * 0.88) as i32);
                let card_h = (bar_h + bar_gap + text_h + pad_y * 2).min((h * 0.72) as i32);
                let card_l = (width as i32 - card_w) / 2;
                let card_t = (height as i32 - card_h) / 2;
                let radius = (size * 0.34).max(12.) as f64;
                let card = rounded_rect_mask(width, height, card_l, card_t, card_w, card_h, radius);
                composite(
                    img,
                    &imageops::blur(&card, (size * 0.25).max(8.)),
                    [0, 0, 0],
                    0.55,
                    (size * 0.14).max(6.) as i32,
                );
                composite(img, &card, [250, 247, 242], 0.96, 0);
                let border = rounded_rect_border_mask(
                    width, height, card_l, card_t, card_w, card_h, radius, 2,
                );
                composite(img, &border, [231, 224, 214], 1.0, 0);
                let bar_w = (card_w as f32 * 0.18).round_ties_even().max(24.) as i32;
                let bar = rounded_rect_mask(
                    width,
                    height,
                    (width as i32 - bar_w) / 2,
                    card_t + pad_y,
                    bar_w,
                    bar_h,
                    bar_h as f64 / 2.,
                );
                composite(img, &bar, [234, 88, 12], 1.0, 0);
                let mut y = card_t + pad_y + bar_h + bar_gap;
                let mut ink = GrayImage::new(width, height);
                let mut accent = GrayImage::new(width, height);
                for (i, (line, b)) in lines.iter().zip(boxes).enumerate() {
                    let x = ((width as f32 - b.width() as f32) / 2. - b.l as f32).round_ties_even();
                    let baseline = y - b.t;
                    y += b.height() + gap;
                    glyph_mask(
                        if i + 1 == lines.len() && lines.len() > 1 {
                            &mut accent
                        } else {
                            &mut ink
                        },
                        &scaled,
                        line,
                        x,
                        baseline,
                    );
                }
                composite(img, &ink, [24, 24, 27], 1.0, 0);
                composite(img, &accent, [234, 88, 12], 1.0, 0);
            }
            HookTemplate::NeonPulse => {
                let pad_x = (size * 0.50).round_ties_even().max(20.) as i32;
                let pad_y = (size * 0.40).round_ties_even().max(18.) as i32;
                let card_w = (max_line_w + pad_x * 2).min((w * 0.90) as i32);
                let card_h = (text_h + pad_y * 2).min((h * 0.72) as i32);
                let card_l = (width as i32 - card_w) / 2;
                let card_t = (height as i32 - card_h) / 2;
                let radius = (size * 0.24).max(10.) as f64;
                let card = rounded_rect_mask(width, height, card_l, card_t, card_w, card_h, radius);
                let border_t = (size * 0.04).round_ties_even().max(2.) as i32;
                let border = rounded_rect_border_mask(
                    width, height, card_l, card_t, card_w, card_h, radius, border_t,
                );
                composite(
                    img,
                    &imageops::blur(&border, (size * 0.22).max(10.)),
                    [34, 211, 238],
                    0.75,
                    0,
                );
                composite(img, &card, [9, 9, 22], 0.80, 0);
                composite(img, &border, [34, 211, 238], 0.95, 0);
                let mut y = card_t + pad_y;
                let mut primary_mask = GrayImage::new(width, height);
                let mut cyan_mask = GrayImage::new(width, height);
                for (i, (line, b)) in lines.iter().zip(boxes).enumerate() {
                    let x = ((width as f32 - b.width() as f32) / 2. - b.l as f32).round_ties_even();
                    let baseline = y - b.t;
                    y += b.height() + gap;
                    glyph_mask(
                        if i + 1 == lines.len() {
                            &mut cyan_mask
                        } else {
                            &mut primary_mask
                        },
                        &scaled,
                        line,
                        x,
                        baseline,
                    );
                }
                let mut body = primary_mask.clone();
                for (p, q) in body.pixels_mut().zip(cyan_mask.pixels()) {
                    p[0] = p[0].max(q[0]);
                }
                let outline = dilate(&body, stroke);
                composite(
                    img,
                    &imageops::blur(&cyan_mask, (size * 0.16).max(6.)),
                    [34, 211, 238],
                    0.75,
                    0,
                );
                composite(img, &outline, [7, 8, 21], 1.0, 0);
                composite(img, &primary_mask, [248, 250, 252], 1.0, 0);
                composite(img, &cyan_mask, [34, 211, 238], 1.0, 0);
            }
            HookTemplate::Breaking => {
                let pad_x = (size * 0.52).round_ties_even().max(22.) as i32;
                let pad_y = (size * 0.42).round_ties_even().max(18.) as i32;
                let top_bar_h = (size * 0.13).round_ties_even().max(6.) as i32;
                let card_w = (max_line_w + pad_x * 2).min((w * 0.90) as i32);
                let card_h = (top_bar_h + text_h + pad_y * 2).min((h * 0.72) as i32);
                let card_l = (width as i32 - card_w) / 2;
                let card_t = (height as i32 - card_h) / 2;
                let radius = (size * 0.12).max(6.) as f64;
                let card = rounded_rect_mask(width, height, card_l, card_t, card_w, card_h, radius);
                composite(
                    img,
                    &imageops::blur(&card, (size * 0.22).max(8.)),
                    [0, 0, 0],
                    0.70,
                    (size * 0.12).max(5.) as i32,
                );
                composite(img, &card, [11, 13, 20], 0.92, 0);
                let red_strip =
                    rounded_rect_mask(width, height, card_l, card_t, card_w, top_bar_h, 0.);
                let mut clipped_strip = GrayImage::new(width, height);
                for (o, (s_p, c_p)) in clipped_strip
                    .pixels_mut()
                    .zip(red_strip.pixels().zip(card.pixels()))
                {
                    o[0] = s_p[0].min(c_p[0]);
                }
                composite(
                    img,
                    &imageops::blur(&clipped_strip, (size * 0.18).max(6.)),
                    [220, 38, 38],
                    0.65,
                    0,
                );
                composite(img, &clipped_strip, [220, 38, 38], 1.0, 0);
                let bot_h = (top_bar_h / 3).max(2);
                let bot_strip = rounded_rect_mask(
                    width,
                    height,
                    card_l,
                    card_t + card_h - bot_h,
                    card_w,
                    bot_h,
                    0.,
                );
                composite(img, &bot_strip, [220, 38, 38], 0.85, 0);
                let mut y = card_t + top_bar_h + pad_y;
                let mut white_mask = GrayImage::new(width, height);
                let mut accent_mask = GrayImage::new(width, height);
                for (i, (line, b)) in lines.iter().zip(boxes).enumerate() {
                    let x = ((width as f32 - b.width() as f32) / 2. - b.l as f32).round_ties_even();
                    let baseline = y - b.t;
                    y += b.height() + gap;
                    glyph_mask(
                        if i + 1 == lines.len() && lines.len() > 1 {
                            &mut accent_mask
                        } else {
                            &mut white_mask
                        },
                        &scaled,
                        line,
                        x,
                        baseline,
                    );
                }
                let mut body = white_mask.clone();
                for (p, q) in body.pixels_mut().zip(accent_mask.pixels()) {
                    p[0] = p[0].max(q[0]);
                }
                let outline = dilate(&body, stroke);
                composite(img, &outline, [5, 7, 12], 1.0, 0);
                composite(img, &white_mask, WHITE, 1.0, 0);
                composite(img, &accent_mask, GOLD, 1.0, 0);
            }
            HookTemplate::ComicPop => {
                let total_h = pill_h + pill_gap + text_h;
                let block_top = ((height as i32 - total_h) / 2).max(0);
                let headline_top = block_top + pill_h + pill_gap;
                let mut y = headline_top;
                let mut yellow_mask = GrayImage::new(width, height);
                let mut sky_mask = GrayImage::new(width, height);
                for (i, (line, b)) in lines.iter().zip(boxes).enumerate() {
                    let x = ((width as f32 - b.width() as f32) / 2. - b.l as f32).round_ties_even();
                    let baseline = y - b.t;
                    y += b.height() + gap;
                    glyph_mask(
                        if i % 2 == 0 {
                            &mut yellow_mask
                        } else {
                            &mut sky_mask
                        },
                        &scaled,
                        line,
                        x,
                        baseline,
                    );
                }
                let pill = pill_mask(width, height, block_top, (pill_h as f32 * 1.4) as i32);
                let mut body = yellow_mask.clone();
                for (p, q) in body.pixels_mut().zip(sky_mask.pixels()) {
                    p[0] = p[0].max(q[0]);
                }
                let outline = dilate(&body, stroke);
                let hard_dx = (size * 0.08).round_ties_even().max(4.) as i32;
                let hard_dy = (size * 0.10).round_ties_even().max(5.) as i32;
                composite_xy(img, &outline, [0, 0, 0], 0.95, hard_dx, hard_dy);
                composite_xy(img, &pill, [0, 0, 0], 0.95, hard_dx / 2, hard_dy / 2);
                composite(img, &pill, [236, 72, 153], 1.0, 0);
                composite(img, &outline, [0, 0, 0], 1.0, 0);
                composite(img, &yellow_mask, [253, 224, 71], 1.0, 0);
                composite(img, &sky_mask, [56, 189, 248], 1.0, 0);
            }
            _ => unreachable!(),
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn prepend_hook_intro(
    ffmpeg: impl AsRef<Path>,
    ffprobe: impl AsRef<Path>,
    clip_path: impl AsRef<Path>,
    thumb_png: impl AsRef<Path>,
    width: u32,
    height: u32,
    out_path: impl AsRef<Path>,
    motion: HookMotion,
    layers: Option<IntroLayers<'_>>,
) -> Result<()> {
    let media = tools::probe_media(ffprobe.as_ref(), clip_path.as_ref()).await?;
    let dest = out_path.as_ref();
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let tmp = tempfile::Builder::new()
        .prefix(".intro-")
        .suffix(".mp4")
        .tempfile_in(parent)?;
    intro(
        ffmpeg.as_ref(),
        ffprobe.as_ref(),
        clip_path.as_ref(),
        thumb_png.as_ref(),
        layers,
        tmp.path(),
        tools::MediaInfo {
            width,
            height,
            display_width: width,
            display_height: height,
            ..media
        },
        "libx264",
        None,
        &CancellationToken::new(),
        motion,
    )
    .await?;
    tmp.persist(dest)?;
    Ok(())
}
/// Intro video filter. `none`/`none` keeps the legacy full-frame zoompan on the
/// flat poster. Any other pair holds the background (media, scrim, template
/// artwork) still and animates only the text layer (input `[{text}:v]`): an
/// eased entrance over the first 0.45s and an eased exit that ends on the last
/// intro frame. Keep the curves in sync with `apps/web/src/lib/hook-motion.ts`.
pub(crate) fn intro_video_filter(
    w: u32,
    h: u32,
    fps: f64,
    frames: u32,
    motion: HookMotion,
    text_input: Option<usize>,
) -> String {
    let fps_text = format!("{fps:.3}");
    // One decoded PNG repeated `frames` times: no per-frame decode, scale or zoompan.
    let hold = |input: &str, fmt: &str| {
        format!(
            "[{input}:v]scale={w}:{h},setsar=1,format={fmt},loop=loop={}:size=1:start=0,settb=AVTB,setpts=N/({fps_text}*TB)",
            frames.max(1) - 1
        )
    };
    let Some(text) = text_input.filter(|_| !motion.is_none()) else {
        if motion.is_none() {
            return format!(
                "[0:v]scale={w}:{h},setsar=1,zoompan=z='1.06-0.06*(1-pow(1-on/{frames},2))':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={frames}:s={w}x{h}:fps={fps_text},format=yuv420p,setpts=PTS-STARTPTS[iv]"
            );
        }
        return format!(
            "{},format=yuv420p,setpts=PTS-STARTPTS[iv]",
            hold("0", "yuv420p")
        );
    };
    let last = (frames.max(1) - 1) as f64 / fps;
    let exit_start = (last - HOOK_EXIT_SEC).max(HOOK_ENTRANCE_SEC);
    let exit_len = (last - exit_start).max(1. / fps);
    let fade_out = matches!(
        motion.exit,
        HookMotionPreset::Fade | HookMotionPreset::Slide
    );
    let m = MotionLayer::new(motion, HOOK_ENTRANCE_SEC, exit_start, exit_len, fade_out);
    format!(
        "{bg}[ibg];{fg}{layer}[ifg];[ibg][ifg]overlay=x='(main_w-overlay_w)/2{x}':y='(main_h-overlay_h)/2':format=auto,format=yuv420p,setpts=PTS-STARTPTS[iv]",
        bg = hold("0", "yuv420p"),
        fg = hold(&text.to_string(), "yuva420p"),
        layer = m.filters,
        x = m.x,
    )
}

/// Text-layer motion with native filters instead of a per-pixel `geq`:
/// `fade` drives opacity, an eval=frame `scale` drives zoom, and the overlay
/// x position drives slide. The layer must be straight-alpha `yuva420p`.
struct MotionLayer {
    filters: String,
    x: String,
    zoom: bool,
}

impl MotionLayer {
    fn new(
        motion: HookMotion,
        entrance: f64,
        exit_start: f64,
        exit_len: f64,
        fade_out: bool,
    ) -> Self {
        use HookMotionPreset::{Fade, Slide, Zoom};
        let (e, x) = (motion.entrance, motion.exit);
        // Progress away from rest. Entrance: quintic ease-out; exit: smoothstep.
        let enter = format!("pow(1-clip(t/{entrance:.4},0,1),5)");
        let p = format!("clip((t-{exit_start:.4})/{exit_len:.4},0,1)");
        let leave = format!("({p}*{p}*(3-2*{p}))");
        let mut filters = String::new();
        if matches!(e, Fade | Slide) {
            filters.push_str(&format!(",fade=t=in:st=0:d={entrance:.4}:alpha=1"));
        }
        if fade_out {
            filters.push_str(&format!(
                ",fade=t=out:st={exit_start:.4}:d={exit_len:.4}:alpha=1"
            ));
        }
        let zoom = e == Zoom || x == Zoom;
        if zoom {
            let travel = |on: bool, curve: &str| if on { curve.to_owned() } else { "0".into() };
            let s = format!(
                "(1-{HOOK_ZOOM_TRAVEL}*({}+{}))",
                travel(e == Zoom, &enter),
                travel(x == Zoom, &leave)
            );
            filters.push_str(&format!(
                ",scale=w='max(2,trunc(iw*{s}/2)*2)':h='max(2,trunc(ih*{s}/2)*2)':eval=frame"
            ));
        }
        // Slide in from the left, leave to the right.
        let mut dx = String::new();
        if e == Slide {
            dx.push_str(&format!("-main_w*{HOOK_SLIDE_TRAVEL}*{enter}"));
        }
        if x == Slide {
            dx.push_str(&format!("+main_w*{HOOK_SLIDE_TRAVEL}*{leave}"));
        }
        Self {
            filters,
            x: dx,
            zoom,
        }
    }
}

/// Live banner over the clip from t=0 to `end`. `banner_h` is the PNG height,
/// used to keep a zooming banner centered on its resting row.
// Keep this clearance calculation in sync with liveHookCenter in @clipper/shared.
pub(crate) fn live_hook_center(
    position: HookOverlayPosition,
    caption: Option<&CaptionStyle>,
    two_speakers: bool,
    badge: bool,
    seam: Option<f64>,
) -> Option<f64> {
    match position {
        HookOverlayPosition::Top => return None,
        HookOverlayPosition::Middle => return Some(0.5),
        HookOverlayPosition::Bottom => {}
    }

    let mut blocked: Vec<(f64, f64)> = Vec::new();
    if badge {
        blocked.push((0.66, 0.86));
    }
    if let Some(seam) = seam {
        blocked.push((seam - 0.01, seam + 0.01));
    }
    if let Some(style) = caption {
        let height = 2.6 * f64::from(style.font_size) / 1920. + 0.015;
        let center = style.position_y.or_else(|| {
            (style.position == "center"
                || (two_speakers && style.preset != "custom" && style.position == "bottom"))
                .then_some(0.5)
        });
        blocked.push(match center {
            Some(y) => (y - height / 2., y + height / 2.),
            None if style.position == "top" => (0.12, 0.12 + height),
            None => (0.82 - height, 0.82),
        });
        if badge && center.map_or(style.position == "bottom", |y| (0.55..=0.83).contains(&y)) {
            blocked.push((0.5 - height / 2., 0.5 + height / 2.));
        }
    }

    let clearance = LIVE_HOOK_HEIGHT_FRACTION / 2. + 0.01;
    let mut center = 0.75;
    blocked.sort_by(|a, b| b.0.total_cmp(&a.0));
    for (start, end) in blocked {
        if center + clearance > start && center - clearance < end {
            center = start - clearance;
        }
    }
    Some(center.max(clearance))
}

pub(crate) fn live_banner_filter(
    input: usize,
    base: &str,
    duration: f64,
    end: f64,
    banner_h: u32,
    center: Option<f64>,
    mut motion: HookMotion,
) -> [String; 2] {
    let exit_len = HOOK_EXIT_SEC.min(end / 2.).max(0.001);
    let exit_start = end - exit_len;
    let exit = end < duration;
    if !exit {
        motion.exit = HookMotionPreset::None;
    }
    let overlay = |x: &str, y: &str| {
        format!("{base}[livehook]overlay=x='(main_w-overlay_w)/2{x}':y='{y}':format=auto:enable='between(t,0,{end:.3})'[livehookout]")
    };
    let anchored_y = center.map(|center| format!("main_h*{center:.6}-overlay_h/2"));
    let resting_y = anchored_y.as_deref().unwrap_or("main_h*0.15");
    if motion.is_none() && !exit {
        // A single still frame; overlay repeats it until `enable` turns it off.
        return [
            format!("[{input}:v]format=yuva420p[livehook]"),
            overlay("", resting_y),
        ];
    }
    let entrance = HOOK_ENTRANCE_SEC.min(exit_start).max(0.001);
    let m = MotionLayer::new(motion, entrance, exit_start, exit_len, exit);
    // Timed frames only while something changes: through the exit, or just the entrance.
    let window = if exit { end } else { entrance + 1. / 30. };
    // One extra frame on exit so the frame held at t=end is fully faded out.
    let frames = (window * 30.).ceil().max(1.) as u32 + u32::from(exit);
    let legacy_zoom_y = format!("main_h*0.15+({banner_h}-overlay_h)/2");
    let y = if m.zoom && center.is_none() {
        &legacy_zoom_y
    } else {
        resting_y
    };
    [
        format!(
            "[{input}:v]format=yuva420p,loop=loop={}:size=1:start=0,settb=1/30,setpts=N{}[livehook]",
            frames - 1,
            m.filters
        ),
        overlay(&m.x, y),
    ]
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn intro(
    ffmpeg: &Path,
    ffprobe: &Path,
    clip: &Path,
    thumb: &Path,
    layers: Option<IntroLayers<'_>>,
    out: &Path,
    meta: tools::MediaInfo,
    encoder: &str,
    filter_threads: Option<u32>,
    cancel: &CancellationToken,
    motion: HookMotion,
) -> Result<()> {
    let (w, h, fps, d) = (meta.width, meta.height, meta.fps, meta.duration);
    let frames = (HOOK_INTRO_DURATION_SEC * fps).round_ties_even().max(1.) as u32;
    let intro_d = f64::from(frames) / fps;
    let layers = layers.filter(|_| !motion.is_none());
    let target = match tools::probe_copyable_video(ffprobe, clip, cancel).await {
        Ok(target) => target.filter(|v| (v.width, v.height) == (w, h)),
        Err(e) if cancel.is_cancelled() => return Err(e),
        Err(_) => None,
    };
    let parent = out
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let dir = tempfile::Builder::new()
        .prefix(".intro-part-")
        .tempdir_in(parent)?;
    // Render the intro frames on their own first: a looped still image stalls
    // inside a `concat` graph, and a separate part can be stream-copied.
    let part = dir.path().join("intro.mp4");
    let mut cmd = tools::ffmpeg_threaded(ffmpeg, filter_threads);
    cmd.arg("-i").arg(layers.map_or(thumb, |l| l.background));
    let text_input = layers.map(|l| {
        cmd.arg("-i").arg(l.text);
        1
    });
    let graph = intro_video_filter(w, h, fps, frames, motion, text_input);
    cmd.args(["-filter_complex", &graph, "-map", "[iv]", "-an"]);
    match &target {
        Some(target) => tools::video_encoder_matching(&mut cmd, encoder, target),
        None => {
            cmd.args(["-r", &format!("{fps:.3}")]);
            tools::video_encoder_intermediate(&mut cmd);
        }
    }
    tools::run(
        cmd.args(["-f", "mp4"]).arg(&part),
        Duration::from_secs(120),
        cancel,
    )
    .await?;
    let clip_audio = |cmd: &mut Command, input: usize| {
        if meta.has_audio {
            cmd.arg("-i").arg(clip);
        } else {
            tools::silence(cmd, d);
        }
        let fade = if meta.has_audio {
            "afade=t=in:st=0:d=0.04,"
        } else {
            ""
        };
        tools::audio_filter(&format!("{input}:a:0"), "ca", d, fade)
    };
    if let Some(target) = &target {
        let copy = async {
            if tools::probe_copyable_video(ffprobe, &part, cancel)
                .await?
                .as_ref()
                != Some(target)
            {
                bail!("intro H.264 headers differ from the clip");
            }
            tools::concat_video_copy(
                ffmpeg,
                ffprobe,
                &[&part, clip],
                |cmd| {
                    tools::silence(cmd, intro_d);
                    [
                        tools::audio_filter("1:a:0", "ia", intro_d, ""),
                        clip_audio(cmd, 2),
                        "[ia][ca]concat=n=2:v=0:a=1[a]".into(),
                    ]
                    .join(";")
                },
                "160k",
                (w, h, intro_d + d),
                out,
                Some(1),
                cancel,
            )
            .await
        };
        match copy.await {
            Ok(()) => return Ok(()),
            Err(e) if cancel.is_cancelled() => return Err(e),
            Err(e) => log::warn!("hook intro re-encodes the whole clip: {e:#}"),
        }
    }
    let mut cmd = tools::ffmpeg_threaded(ffmpeg, filter_threads);
    cmd.arg("-i").arg(&part).arg("-i").arg(clip);
    tools::silence(&mut cmd, intro_d);
    let ca = if meta.has_audio {
        tools::audio_filter("1:a:0", "ca", d, "afade=t=in:st=0:d=0.04,")
    } else {
        clip_audio(&mut cmd, 3)
    };
    let graph = [
        format!("[0:v]scale={w}:{h},setsar=1,fps={fps:.3},format=yuv420p,setpts=PTS-STARTPTS[iv]"),
        format!("[1:v]scale={w}:{h},setsar=1,fps={fps:.3},format=yuv420p,setpts=PTS-STARTPTS[cv]"),
        tools::audio_filter("2:a:0", "ia", intro_d, ""),
        ca,
        "[iv][ia][cv][ca]concat=n=2:v=1:a=1[v][a]".into(),
    ]
    .join(";");
    cmd.args(["-filter_complex", &graph, "-map", "[v]", "-map", "[a]"]);
    tools::video_encoder(&mut cmd, encoder, "22");
    cmd.args([
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-movflags",
        "+faststart",
        "-sn",
        "-f",
        "mp4",
    ])
    .arg(out);
    tools::run(&mut cmd, Duration::from_secs(420), cancel).await?;
    if std::fs::metadata(out)?.len() == 0 {
        bail!("hook intro output is empty");
    }
    Ok(())
}

const fn rgb(hex: u32) -> [u8; 3] {
    [(hex >> 16) as u8, (hex >> 8) as u8, hex as u8]
}

const INK_DARK: [u8; 3] = rgb(0x09090b);

#[derive(Clone, Copy)]
struct UiScale {
    u: f32,
    slot_w: i32,
}

impl UiScale {
    fn new(width: u32, height: u32) -> Self {
        let (w, h) = (width as f32, height as f32);
        if height > width {
            let u = w / 195.;
            Self {
                u,
                slot_w: (168. * u).round() as i32,
            }
        } else if width == height {
            let u = w / 225.;
            Self {
                u,
                slot_w: (172. * u).round() as i32,
            }
        } else {
            let u = h / 215.;
            Self {
                u,
                slot_w: ((204. * u).round() as i32).min((w * 0.78) as i32),
            }
        }
    }
    fn px(self, v: f32) -> i32 {
        (v * self.u).round() as i32
    }
    fn px1(self, v: f32) -> i32 {
        (v * self.u).round().max(1.) as i32
    }
    fn f(self, v: f32) -> f32 {
        v * self.u
    }
}

// Premultiplied RGBA buffer so rotated sampling and text_layer recovery stay linear.
struct Canvas {
    w: i32,
    h: i32,
    px: Vec<[f32; 4]>,
}

fn sdf_rrect(px: f32, py: f32, x: f32, y: f32, w: f32, h: f32, radii: [f32; 4]) -> f32 {
    let (hw, hh) = (w * 0.5, h * 0.5);
    let (qx, qy) = (px - (x + hw), py - (y + hh));
    let r = match (qx < 0., qy < 0.) {
        (true, true) => radii[0],
        (false, true) => radii[1],
        (false, false) => radii[2],
        (true, false) => radii[3],
    }
    .clamp(0., hw.min(hh).max(0.));
    let (dx, dy) = (qx.abs() - (hw - r), qy.abs() - (hh - r));
    dx.max(0.).hypot(dy.max(0.)) + dx.max(dy).min(0.) - r
}

fn edge_aa(sdf: f32) -> f32 {
    (0.5 - sdf).clamp(0., 1.)
}

impl Canvas {
    fn new(w: i32, h: i32) -> Self {
        let (w, h) = (w.max(1), h.max(1));
        Self {
            w,
            h,
            px: vec![[0.; 4]; (w * h) as usize],
        }
    }

    fn put_over(&mut self, x: i32, y: i32, color: [u8; 3], alpha: f32) {
        if x < 0 || y < 0 || x >= self.w || y >= self.h || alpha <= 0. {
            return;
        }
        let a = alpha.clamp(0., 1.);
        let inv = 1. - a;
        let d = &mut self.px[(y * self.w + x) as usize];
        d[0] = d[0] * inv + (color[0] as f32 / 255.) * a;
        d[1] = d[1] * inv + (color[1] as f32 / 255.) * a;
        d[2] = d[2] * inv + (color[2] as f32 / 255.) * a;
        d[3] = (d[3] * inv + a).clamp(0., 1.);
    }

    fn put_premul(&mut self, x: i32, y: i32, src: [f32; 4]) {
        if x < 0 || y < 0 || x >= self.w || y >= self.h || src[3] <= 0. {
            return;
        }
        let inv = 1. - src[3].clamp(0., 1.);
        let d = &mut self.px[(y * self.w + x) as usize];
        for (dst, s) in d.iter_mut().zip(src) {
            *dst = (*dst * inv + s).clamp(0., 1.);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn fill_rrect(
        &mut self,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        radii: [f32; 4],
        color: [u8; 3],
        alpha: f32,
    ) {
        if w <= 0. || h <= 0. || alpha <= 0. {
            return;
        }
        let x0 = (x.floor() as i32 - 1).max(0);
        let x1 = ((x + w).ceil() as i32 + 1).min(self.w);
        let y0 = (y.floor() as i32 - 1).max(0);
        let y1 = ((y + h).ceil() as i32 + 1).min(self.h);
        for py in y0..y1 {
            for px in x0..x1 {
                let cov = edge_aa(sdf_rrect(px as f32 + 0.5, py as f32 + 0.5, x, y, w, h, radii));
                if cov > 0. {
                    self.put_over(px, py, color, cov * alpha);
                }
            }
        }
    }

    fn fill_rect(&mut self, x: i32, y: i32, w: i32, h: i32, color: [u8; 3], alpha: f32) {
        self.fill_rrect(x as f32, y as f32, w as f32, h as f32, [0.; 4], color, alpha);
    }

    fn fill_circle(&mut self, cx: f32, cy: f32, r: f32, color: [u8; 3], alpha: f32) {
        self.fill_rrect(cx - r, cy - r, 2. * r, 2. * r, [r; 4], color, alpha);
    }

    #[allow(clippy::too_many_arguments)]
    fn soft_shadow_rrect(
        &mut self,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        radii: [f32; 4],
        blur: f32,
        alpha: f32,
    ) {
        let b = blur.max(1.);
        let x0 = ((x - b).floor() as i32).max(0);
        let x1 = ((x + w + b).ceil() as i32).min(self.w);
        let y0 = ((y - b).floor() as i32).max(0);
        let y1 = ((y + h + b).ceil() as i32).min(self.h);
        for py in y0..y1 {
            for px in x0..x1 {
                let d = sdf_rrect(px as f32 + 0.5, py as f32 + 0.5, x, y, w, h, radii);
                if d < b {
                    let t = ((b - d) / (1.5 * b)).clamp(0., 1.);
                    let cov = t * t * (3. - 2. * t);
                    self.put_over(px, py, [0; 3], cov * alpha);
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn stroke_rrect(
        &mut self,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        radii: [f32; 4],
        bw: f32,
        color: [u8; 3],
        alpha: f32,
    ) {
        if w <= 0. || h <= 0. || bw <= 0. {
            return;
        }
        let x0 = (x.floor() as i32 - 1).max(0);
        let x1 = ((x + w).ceil() as i32 + 1).min(self.w);
        let y0 = (y.floor() as i32 - 1).max(0);
        let y1 = ((y + h).ceil() as i32 + 1).min(self.h);
        for py in y0..y1 {
            for px in x0..x1 {
                let d = sdf_rrect(px as f32 + 0.5, py as f32 + 0.5, x, y, w, h, radii);
                let cov = (edge_aa(d) - edge_aa(d + bw)).max(0.);
                if cov > 0. {
                    self.put_over(px, py, color, cov * alpha);
                }
            }
        }
    }

    fn fill_clipped_rect(
        &mut self,
        clip: [f32; 4],
        radii: [f32; 4],
        sub: [f32; 4],
        color: [u8; 3],
        alpha: f32,
    ) {
        let [cx, cy, cw, ch] = clip;
        let [sx, sy, sw, sh] = sub;
        let x0 = (cx.max(sx).floor() as i32 - 1).max(0);
        let x1 = ((cx + cw).min(sx + sw).ceil() as i32 + 1).min(self.w);
        let y0 = (cy.max(sy).floor() as i32 - 1).max(0);
        let y1 = ((cy + ch).min(sy + sh).ceil() as i32 + 1).min(self.h);
        for py in y0..y1 {
            for px in x0..x1 {
                let (fx, fy) = (px as f32 + 0.5, py as f32 + 0.5);
                let c1 = edge_aa(sdf_rrect(fx, fy, cx, cy, cw, ch, radii));
                let c2 = edge_aa(sdf_rrect(fx, fy, sx, sy, sw, sh, [0.; 4]));
                let cov = c1.min(c2);
                if cov > 0. {
                    self.put_over(px, py, color, cov * alpha);
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn fill_caution_stripes(
        &mut self,
        clip: [f32; 4],
        radii: [f32; 4],
        band_h: f32,
        stripe_w: f32,
        c1: [u8; 3],
        c2: [u8; 3],
    ) {
        let [cx, cy, cw, ch] = clip;
        let period = (2. * stripe_w).max(2.);
        let x0 = (cx.floor() as i32 - 1).max(0);
        let x1 = ((cx + cw).ceil() as i32 + 1).min(self.w);
        let y0 = (cy.floor() as i32 - 1).max(0);
        let y1 = ((cy + band_h.min(ch)).ceil() as i32 + 1).min(self.h);
        for py in y0..y1 {
            for px in x0..x1 {
                let (fx, fy) = (px as f32 + 0.5, py as f32 + 0.5);
                let cov = edge_aa(sdf_rrect(fx, fy, cx, cy, cw, ch, radii))
                    .min(edge_aa(sdf_rrect(fx, fy, cx, cy, cw, band_h, [0.; 4])));
                if cov <= 0. {
                    continue;
                }
                let phase = ((fx + fy) * std::f32::consts::FRAC_1_SQRT_2).rem_euclid(period);
                let t = (phase - stripe_w + 0.5).clamp(0., 1.)
                    * (1. - (phase - period + 0.5).clamp(0., 1.));
                let col = [
                    byte(c1[0] as f64 * (1. - t as f64) + c2[0] as f64 * t as f64),
                    byte(c1[1] as f64 * (1. - t as f64) + c2[1] as f64 * t as f64),
                    byte(c1[2] as f64 * (1. - t as f64) + c2[2] as f64 * t as f64),
                ];
                self.put_over(px, py, col, cov);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn hline_dashed(
        &mut self,
        x0: i32,
        x1: i32,
        y: i32,
        h: i32,
        dash: i32,
        gap: i32,
        color: [u8; 3],
    ) {
        let step = (dash + gap).max(2);
        let mut x = x0;
        while x < x1 {
            self.fill_rect(x, y, dash.min(x1 - x), h.max(1), color, 1.);
            x += step;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn vline_dashed(
        &mut self,
        x: i32,
        y0: i32,
        y1: i32,
        w: i32,
        dash: i32,
        gap: i32,
        color: [u8; 3],
    ) {
        let step = (dash + gap).max(2);
        let mut y = y0;
        while y < y1 {
            self.fill_rect(x, y, w.max(1), dash.min(y1 - y), color, 1.);
            y += step;
        }
    }

    fn dotted_edge(&mut self, x0: i32, x1: i32, cy: f32, r: f32, step: f32, color: [u8; 3]) {
        let step = step.max(2. * r + 1.);
        let mut x = x0 as f32 + r;
        while x <= x1 as f32 - r + 0.5 {
            self.fill_circle(x, cy, r, color, 1.);
            x += step;
        }
    }

    fn fill_triangle(
        &mut self,
        p0: (f32, f32),
        p1: (f32, f32),
        p2: (f32, f32),
        color: [u8; 3],
        alpha: f32,
    ) {
        let min_x = (p0.0.min(p1.0).min(p2.0).floor() as i32 - 1).max(0);
        let max_x = (p0.0.max(p1.0).max(p2.0).ceil() as i32 + 1).min(self.w);
        let min_y = (p0.1.min(p1.1).min(p2.1).floor() as i32 - 1).max(0);
        let max_y = (p0.1.max(p1.1).max(p2.1).ceil() as i32 + 1).min(self.h);
        let area = (p1.0 - p0.0) * (p2.1 - p0.1) - (p1.1 - p0.1) * (p2.0 - p0.0);
        if area.abs() < 1e-4 {
            return;
        }
        let sign = area.signum();
        let edge = |a: (f32, f32), b: (f32, f32), px: f32, py: f32| {
            let len = (b.0 - a.0).hypot(b.1 - a.1).max(1e-4);
            sign * ((b.0 - a.0) * (py - a.1) - (b.1 - a.1) * (px - a.0)) / len
        };
        for py in min_y..max_y {
            for px in min_x..max_x {
                let (fx, fy) = (px as f32 + 0.5, py as f32 + 0.5);
                let d = edge(p0, p1, fx, fy)
                    .min(edge(p1, p2, fx, fy))
                    .min(edge(p2, p0, fx, fy));
                let cov = (0.5 + d).clamp(0., 1.);
                if cov > 0. {
                    self.put_over(px, py, color, cov * alpha);
                }
            }
        }
    }

    fn draw_segment(&mut self, p0: (f32, f32), p1: (f32, f32), width: f32, color: [u8; 3]) {
        let half = width * 0.5;
        let x0 = (p0.0.min(p1.0) - half - 1.).floor() as i32;
        let x1 = (p0.0.max(p1.0) + half + 1.).ceil() as i32;
        let y0 = (p0.1.min(p1.1) - half - 1.).floor() as i32;
        let y1 = (p0.1.max(p1.1) + half + 1.).ceil() as i32;
        let (vx, vy) = (p1.0 - p0.0, p1.1 - p0.1);
        let len2 = (vx * vx + vy * vy).max(1e-5);
        for py in y0.max(0)..y1.min(self.h) {
            for px in x0.max(0)..x1.min(self.w) {
                let (wx, wy) = (px as f32 + 0.5 - p0.0, py as f32 + 0.5 - p0.1);
                let t = ((wx * vx + wy * vy) / len2).clamp(0., 1.);
                let dist = (wx - t * vx).hypot(wy - t * vy) - half;
                let cov = edge_aa(dist);
                if cov > 0. {
                    self.put_over(px, py, color, cov);
                }
            }
        }
    }

    fn draw_circle_ring(&mut self, cx: f32, cy: f32, r: f32, stroke_w: f32, color: [u8; 3]) {
        let outer = r + stroke_w * 0.5;
        self.stroke_rrect(
            cx - outer,
            cy - outer,
            2. * outer,
            2. * outer,
            [outer; 4],
            stroke_w,
            color,
            1.,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_text(
        &mut self,
        font: &PxScaleFont<&FontRef<'_>>,
        text: &str,
        x: f32,
        baseline: i32,
        tracking: f32,
        color: [u8; 3],
        alpha: f32,
    ) {
        if text.is_empty() || alpha <= 0. {
            return;
        }
        let glyphs = tracked_glyphs(font, text, tracking).0;
        let (mut min_x, mut min_y, mut max_x, mut max_y) = (self.w, self.h, 0, 0);
        let mut outlined = Vec::with_capacity(glyphs.len());
        for mut g in glyphs {
            g.position.x += x;
            g.position.y += baseline as f32;
            if let Some(o) = font.outline_glyph(g) {
                let b = o.px_bounds();
                min_x = min_x.min((b.min.x.floor() as i32).max(0));
                min_y = min_y.min((b.min.y.floor() as i32).max(0));
                max_x = max_x.max((b.max.x.ceil() as i32 + 1).min(self.w));
                max_y = max_y.max((b.max.y.ceil() as i32 + 1).min(self.h));
                outlined.push(o);
            }
        }
        if max_x <= min_x || max_y <= min_y {
            return;
        }
        let (mw, mh) = (max_x - min_x, max_y - min_y);
        let mut mask = vec![0u8; (mw * mh) as usize];
        for o in outlined {
            let b = o.px_bounds();
            o.draw(|gx, gy, c| {
                let px = gx as i32 + b.min.x as i32;
                let py = gy as i32 + b.min.y as i32;
                if px >= min_x && px < max_x && py >= min_y && py < max_y {
                    let idx = ((py - min_y) * mw + (px - min_x)) as usize;
                    mask[idx] = mask[idx].max(byte(c as f64 * 255.));
                }
            });
        }
        for py in 0..mh {
            for px in 0..mw {
                let m = mask[(py * mw + px) as usize];
                if m > 0 {
                    self.put_over(min_x + px, min_y + py, color, (m as f32 / 255.) * alpha);
                }
            }
        }
    }

    fn sample_bilinear(&self, x: f32, y: f32) -> [f32; 4] {
        if x <= -1. || y <= -1. || x >= self.w as f32 || y >= self.h as f32 {
            return [0.; 4];
        }
        let (x0, y0) = (x.floor() as i32, y.floor() as i32);
        let (fx, fy) = (x - x0 as f32, y - y0 as f32);
        let at = |ix: i32, iy: i32| -> [f32; 4] {
            if ix < 0 || iy < 0 || ix >= self.w || iy >= self.h {
                [0.; 4]
            } else {
                self.px[(iy * self.w + ix) as usize]
            }
        };
        let (p00, p10, p01, p11) = (at(x0, y0), at(x0 + 1, y0), at(x0, y0 + 1), at(x0 + 1, y0 + 1));
        let mut out = [0.; 4];
        for k in 0..4 {
            let top = p00[k] * (1. - fx) + p10[k] * fx;
            let bot = p01[k] * (1. - fx) + p11[k] * fx;
            out[k] = top * (1. - fy) + bot * fy;
        }
        out
    }

    fn overlay_transformed(
        &mut self,
        src: &Canvas,
        dst_cx: f32,
        dst_cy: f32,
        angle_deg: f32,
        skew_x_deg: f32,
    ) {
        let (src_cx, src_cy) = ((src.w as f32 - 1.) * 0.5, (src.h as f32 - 1.) * 0.5);
        if angle_deg.abs() < 1e-4 && skew_x_deg.abs() < 1e-4 {
            let ox = (dst_cx - src_cx).round() as i32;
            let oy = (dst_cy - src_cy).round() as i32;
            for sy in 0..src.h {
                for sx in 0..src.w {
                    self.put_premul(ox + sx, oy + sy, src.px[(sy * src.w + sx) as usize]);
                }
            }
            return;
        }
        let (sin, cos) = angle_deg.to_radians().sin_cos();
        let tan_skew = skew_x_deg.to_radians().tan();
        let rx = src_cx + src_cy * tan_skew.abs() + 2.;
        let ry = src_cy + 2.;
        let ex = cos.abs() * rx + sin.abs() * ry + 2.;
        let ey = sin.abs() * rx + cos.abs() * ry + 2.;
        let x0 = ((dst_cx - ex).floor() as i32).max(0);
        let x1 = ((dst_cx + ex).ceil() as i32 + 1).min(self.w);
        let y0 = ((dst_cy - ey).floor() as i32).max(0);
        let y1 = ((dst_cy + ey).ceil() as i32 + 1).min(self.h);
        for py in y0..y1 {
            for px in x0..x1 {
                let (sx, sy) = (px as f32 - dst_cx, py as f32 - dst_cy);
                let x1 = sx * cos + sy * sin;
                let y1 = -sx * sin + sy * cos;
                let u = x1 - y1 * tan_skew + src_cx;
                let v = y1 + src_cy;
                self.put_premul(px, py, src.sample_bilinear(u, v));
            }
        }
    }

    fn overlay_rot90_cw(&mut self, src: &Canvas, dst_cx: i32, dst_cy: i32) {
        let (rw, rh) = (src.h, src.w);
        let ox = dst_cx - rw / 2;
        let oy = dst_cy - rh / 2;
        for sy in 0..src.h {
            for sx in 0..src.w {
                let dx = src.h - 1 - sy;
                let dy = sx;
                self.put_premul(ox + dx, oy + dy, src.px[(sy * src.w + sx) as usize]);
            }
        }
    }

    fn blit_to_rgb(&self, img: &mut RgbImage, angle_deg: f32) {
        let stage = if angle_deg.abs() < 1e-4 {
            None
        } else {
            let pad = ((self.w.max(self.h) as f32 * 0.08).ceil() as i32).max(6);
            let mut rot = Canvas::new(self.w + 2 * pad, self.h + 2 * pad);
            rot.overlay_transformed(
                self,
                (rot.w as f32 - 1.) * 0.5,
                (rot.h as f32 - 1.) * 0.5,
                angle_deg,
                0.,
            );
            Some(rot)
        };
        let buf = stage.as_ref().unwrap_or(self);
        let (iw, ih) = (img.width() as i32, img.height() as i32);
        let ox = (iw - buf.w) / 2;
        let oy = (ih - buf.h) / 2;
        for sy in 0..buf.h {
            let dy = oy + sy;
            if dy < 0 || dy >= ih {
                continue;
            }
            for sx in 0..buf.w {
                let dx = ox + sx;
                if dx < 0 || dx >= iw {
                    continue;
                }
                let p = buf.px[(sy * buf.w + sx) as usize];
                if p[3] <= 0. {
                    continue;
                }
                let c = img.get_pixel_mut(dx as u32, dy as u32);
                let inv = (1. - p[3]).clamp(0., 1.) as f64;
                c[0] = byte(c[0] as f64 * inv + p[0] as f64 * 255.);
                c[1] = byte(c[1] as f64 * inv + p[1] as f64 * 255.);
                c[2] = byte(c[2] as f64 * inv + p[2] as f64 * 255.);
            }
        }
    }
}

fn scale_css<'a>(font: &'a FontRef<'a>, css_px: f32) -> PxScaleFont<&'a FontRef<'a>> {
    let sc = font
        .pt_to_px_scale(css_px * 0.75)
        .unwrap_or(PxScale::from(css_px));
    font.into_scaled(sc)
}

fn cap_metrics(font: &PxScaleFont<&FontRef<'_>>) -> (i32, i32) {
    let b = bounds(font, "H", 0, 0.);
    let top = if b.t < 0 {
        b.t
    } else {
        -(font.ascent().round() as i32)
    };
    (top, (b.b - top).max(1))
}

fn safe_label<'a>(font: &FontRef<'_>, text: &'a str) -> std::borrow::Cow<'a, str> {
    if text.contains('·') && font.glyph_id('·').0 == 0 {
        std::borrow::Cow::Owned(text.replace('·', "/"))
    } else {
        std::borrow::Cow::Borrowed(text)
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_label(
    canvas: &mut Canvas,
    raw_font: &FontRef<'_>,
    css_px: f32,
    text: &str,
    anchor_x: i32,
    align: i32,
    cy: i32,
    tracking_em: f32,
    color: [u8; 3],
    alpha: f32,
) -> i32 {
    let label = safe_label(raw_font, text);
    let font = scale_css(raw_font, css_px);
    let tracking = tracking_em * css_px;
    let (cap_top, cap_h) = cap_metrics(&font);
    let b = bounds(&font, &label, 0, tracking);
    let x = match align {
        1 => anchor_x as f32 - b.width() as f32 * 0.5 - b.l as f32,
        2 => (anchor_x - b.width() - b.l) as f32,
        _ => (anchor_x - b.l) as f32,
    };
    let baseline = cy - cap_h / 2 - cap_top;
    canvas.draw_text(&font, &label, x, baseline, tracking, color, alpha);
    b.width()
}

#[allow(clippy::too_many_arguments)]
fn make_badge(
    raw_font: &FontRef<'_>,
    text: &str,
    css_px: f32,
    pad_x: i32,
    pad_y: i32,
    radius: f32,
    fill: Option<[u8; 3]>,
    border: Option<(f32, [u8; 3])>,
    shadow: Option<(i32, i32, [u8; 3])>,
    text_color: [u8; 3],
) -> Canvas {
    let label = safe_label(raw_font, text);
    let font = scale_css(raw_font, css_px);
    let tracking = 0.09 * css_px;
    let (_, cap_h) = cap_metrics(&font);
    let b = bounds(&font, &label, 0, tracking);
    let bw_pad = border.map_or(0, |(t, _)| t.ceil() as i32);
    let (sx, sy) = shadow.map_or((0, 0), |(dx, dy, _)| (dx.max(0), dy.max(0)));
    let box_w = b.width() + 2 * (pad_x + bw_pad);
    let box_h = cap_h + 2 * (pad_y + bw_pad);
    let mut c = Canvas::new(box_w + sx + 2, box_h + sy + 2);
    let r = radius.min(box_h as f32 * 0.5);
    if let Some((dx, dy, col)) = shadow {
        c.fill_rrect(
            (1 + dx) as f32,
            (1 + dy) as f32,
            box_w as f32,
            box_h as f32,
            [r; 4],
            col,
            1.,
        );
    }
    if let Some(bg) = fill {
        c.fill_rrect(1., 1., box_w as f32, box_h as f32, [r; 4], bg, 1.);
    }
    if let Some((t, col)) = border {
        c.stroke_rrect(1., 1., box_w as f32, box_h as f32, [r; 4], t, col, 1.);
    }
    draw_label(
        &mut c,
        raw_font,
        css_px,
        text,
        1 + box_w / 2,
        1,
        1 + box_h / 2,
        0.09,
        text_color,
        1.,
    );
    c
}

fn balanced_word_spans(
    words: &[String],
    max_lines: usize,
    prefer_max: bool,
    measure: impl Fn(&str) -> i32,
    max_width: i32,
) -> Vec<(usize, usize)> {
    let n = words.len();
    if n == 0 {
        return vec![];
    }
    let mut widths = vec![vec![0; n + 1]; n];
    for i in 0..n {
        for j in i + 1..=n {
            widths[i][j] = measure(&words[i..j].join(" "));
        }
    }
    let hi = max_lines.clamp(1, 3).min(n);
    let counts: Vec<usize> = if prefer_max {
        (1..=hi).rev().collect()
    } else {
        (1..=hi).collect()
    };
    for count in counts {
        let mut best = (f64::INFINITY, Vec::new());
        let mut check = |spans: &[(usize, usize)]| {
            let sizes: Vec<_> = spans.iter().map(|&(a, b)| widths[a][b]).collect();
            if sizes.iter().any(|&s| s > max_width) {
                return;
            }
            let mean = sizes.iter().sum::<i32>() as f64 / count as f64;
            let mut score = sizes
                .iter()
                .map(|&s| (s as f64 - mean).powi(2))
                .sum::<f64>();
            let &(a, b) = spans.last().unwrap();
            if count > 1 && b - a == 1 && (sizes[count - 1] as f64) < mean * 0.65 {
                score += (max_width as f64).powi(2);
            }
            if score < best.0 {
                best = (score, spans.to_vec());
            }
        };
        match count {
            1 => check(&[(0, n)]),
            2 => {
                for a in 1..n {
                    check(&[(0, a), (a, n)]);
                }
            }
            _ => {
                for a in 1..n {
                    for b in a + 1..n {
                        check(&[(0, a), (a, b), (b, n)]);
                    }
                }
            }
        }
        if !best.1.is_empty() {
            return best.1;
        }
    }
    vec![]
}

#[derive(Clone, Copy)]
enum TextAlign {
    Left,
    Center,
    Right,
}

#[derive(Clone, Copy)]
enum AccentStyle {
    None,
    Color([u8; 3]),
    Underline {
        text: [u8; 3],
        line: [u8; 3],
        thickness: i32,
        offset: i32,
    },
    Box {
        bg: [u8; 3],
        fg: [u8; 3],
        pad_x: i32,
        pad_y: i32,
    },
}

struct FittedHeadline {
    css_px: f32,
    tracking: f32,
    line_h: i32,
    cap_top: i32,
    cap_h: i32,
    tokens: Vec<String>,
    spans: Vec<(usize, usize)>,
    total_h: i32,
    max_line_w: i32,
}

#[allow(clippy::too_many_arguments)]
fn fit_headline(
    raw_font: &FontRef<'_>,
    words: &[&str],
    max_w: i32,
    start_px: f32,
    min_px: f32,
    step_px: f32,
    tracking_em: f32,
    line_h_em: f32,
    extra_w: i32,
    max_lines: usize,
    prefer_max: bool,
) -> FittedHeadline {
    let base_tokens: Vec<String> = words.iter().map(|s| (*s).to_owned()).collect();
    let min_px = min_px.max(8.);
    let mut css_px = start_px.max(min_px);
    let step_px = step_px.max(0.5);
    let (mut tokens, mut spans) = loop {
        let font = scale_css(raw_font, css_px);
        let tracking = tracking_em * css_px;
        let spans = balanced_word_spans(
            &base_tokens,
            max_lines,
            prefer_max,
            |s| bounds(&font, s, 0, tracking).width() + extra_w,
            max_w,
        );
        if !spans.is_empty() || (css_px - min_px).abs() < 1e-3 {
            break (base_tokens.clone(), spans);
        }
        css_px = (css_px - step_px).max(min_px);
    };
    let font = scale_css(raw_font, css_px);
    let tracking = tracking_em * css_px;
    let measure = |s: &str| bounds(&font, s, 0, tracking).width() + extra_w;
    if spans.is_empty() {
        for n in (1..=base_tokens.len()).rev() {
            let mut cand: Vec<String> = base_tokens[..n - 1].to_vec();
            cand.push(format!("{}…", base_tokens[n - 1]));
            spans = balanced_word_spans(&cand, max_lines, false, measure, max_w);
            if !spans.is_empty() {
                tokens = cand;
                break;
            }
        }
        if spans.is_empty() {
            let mut prefix = base_tokens[0].clone();
            while !prefix.is_empty() && measure(&format!("{prefix}…")) > max_w {
                prefix.pop();
            }
            tokens = vec![format!("{prefix}…")];
            spans = vec![(0, 1)];
        }
    }
    let (cap_top, cap_h) = cap_metrics(&font);
    let line_h = (css_px * line_h_em).round().max(cap_h as f32 + 2.) as i32;
    let max_line_w = spans
        .iter()
        .map(|&(a, b)| bounds(&font, &tokens[a..b].join(" "), 0, tracking).width())
        .max()
        .unwrap_or(0);
    let total_h = cap_h + (spans.len() as i32 - 1).max(0) * line_h;
    FittedHeadline {
        css_px,
        tracking,
        line_h,
        cap_top,
        cap_h,
        tokens,
        spans,
        total_h,
        max_line_w,
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_headline(
    canvas: &mut Canvas,
    raw_font: &FontRef<'_>,
    plan: &FittedHeadline,
    box_x: i32,
    box_y: i32,
    box_w: i32,
    align: TextAlign,
    primary_color: [u8; 3],
    accent: AccentStyle,
    shadow: Option<(i32, i32, [u8; 3])>,
) -> (i32, i32) {
    let font = scale_css(raw_font, plan.css_px);
    let n_words = plan.tokens.len();
    let accent_cut = match accent {
        AccentStyle::None => n_words,
        _ if n_words <= 1 => 0,
        _ => ((n_words as f32 * 0.58).ceil() as usize).clamp(1, n_words - 1),
    };
    let mut last_end = (box_x, box_y - plan.cap_top);
    for (i, &(a, b)) in plan.spans.iter().enumerate() {
        let full = plan.tokens[a..b].join(" ");
        let fb = bounds(&font, &full, 0, plan.tracking);
        let line_left = match align {
            TextAlign::Left => box_x,
            TextAlign::Center => box_x + (box_w - fb.width()) / 2,
            TextAlign::Right => box_x + box_w - fb.width(),
        };
        let gx = (line_left - fb.l) as f32;
        let baseline = box_y - plan.cap_top + i as i32 * plan.line_h;
        last_end = (line_left + fb.width(), baseline);

        let paint_span =
            |c: &mut Canvas, s: &str, sx: f32, col: [u8; 3], sh: Option<(i32, i32, [u8; 3])>| {
                if let Some((dx, dy, scol)) = sh {
                    c.draw_text(&font, s, sx + dx as f32, baseline + dy, plan.tracking, scol, 1.);
                }
                c.draw_text(&font, s, sx, baseline, plan.tracking, col, 1.);
            };

        if b <= accent_cut {
            paint_span(canvas, &full, gx, primary_color, shadow);
        } else if a >= accent_cut {
            draw_accent_span(
                canvas,
                &font,
                &full,
                gx,
                baseline,
                plan,
                accent,
                shadow,
                primary_color,
            );
        } else {
            let prefix = plan.tokens[a..accent_cut].join(" ");
            let suffix = plan.tokens[accent_cut..b].join(" ");
            let box_shift = match accent {
                AccentStyle::Box { pad_x, .. } => pad_x,
                _ => 0,
            };
            let gx = match align {
                TextAlign::Center => gx - box_shift as f32 * 0.5,
                TextAlign::Right => gx - box_shift as f32,
                TextAlign::Left => gx,
            };
            paint_span(canvas, &prefix, gx, primary_color, shadow);
            let full_adv = tracked_glyphs(&font, &full, plan.tracking).1;
            let suf_adv = tracked_glyphs(&font, &suffix, plan.tracking).1;
            let sx = gx + (full_adv - suf_adv) + box_shift as f32;
            last_end.0 += box_shift;
            draw_accent_span(
                canvas,
                &font,
                &suffix,
                sx,
                baseline,
                plan,
                accent,
                shadow,
                primary_color,
            );
        }
    }
    last_end
}

#[allow(clippy::too_many_arguments)]
fn draw_accent_span(
    canvas: &mut Canvas,
    font: &PxScaleFont<&FontRef<'_>>,
    text: &str,
    sx: f32,
    baseline: i32,
    plan: &FittedHeadline,
    accent: AccentStyle,
    shadow: Option<(i32, i32, [u8; 3])>,
    fallback: [u8; 3],
) {
    let sb = bounds(font, text, 0, plan.tracking);
    let left = sx.round() as i32 + sb.l;
    let w = sb.width();
    let col = match accent {
        AccentStyle::None => fallback,
        AccentStyle::Color(c) => c,
        AccentStyle::Underline {
            text: tc,
            line,
            thickness,
            offset,
        } => {
            canvas.fill_rect(left, baseline + offset, w, thickness.max(1), line, 1.);
            tc
        }
        AccentStyle::Box {
            bg,
            fg,
            pad_x,
            pad_y,
        } => {
            canvas.fill_rect(
                left - pad_x,
                baseline + plan.cap_top - pad_y,
                w + 2 * pad_x,
                plan.cap_h + 2 * pad_y,
                bg,
                1.,
            );
            fg
        }
    };
    let use_shadow = !matches!(accent, AccentStyle::Box { .. });
    if use_shadow {
        if let Some((dx, dy, scol)) = shadow {
            canvas.draw_text(
                font,
                text,
                sx + dx as f32,
                baseline + dy,
                plan.tracking,
                scol,
                1.,
            );
        }
    }
    canvas.draw_text(font, text, sx, baseline, plan.tracking, col, 1.);
}

fn split_two_parts<'a>(words: &'a [&'a str]) -> (&'a [&'a str], &'a [&'a str]) {
    if words.len() <= 1 {
        (words, &[])
    } else {
        let cut = ((words.len() as f32 * 0.58).ceil() as usize).clamp(1, words.len() - 1);
        (&words[..cut], &words[cut..])
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_card_frame(
    c: &mut Canvas,
    rect: [i32; 4],
    radii: [f32; 4],
    fill: ([u8; 3], f32),
    border: Option<(f32, [u8; 3])>,
    shadows: &[(i32, i32, [u8; 3], f32)],
    interior: impl FnOnce(&mut Canvas, [f32; 4], [f32; 4]),
) {
    let [x, y, w, h] = rect.map(|v| v as f32);
    for &(dx, dy, col, a) in shadows.iter().rev() {
        c.fill_rrect(x + dx as f32, y + dy as f32, w, h, radii, col, a);
    }
    c.fill_rrect(x, y, w, h, radii, fill.0, fill.1);
    interior(c, [x, y, w, h], radii);
    if let Some((bw, col)) = border {
        c.stroke_rrect(x, y, w, h, radii, bw, col, 1.);
    }
}

fn paint_tactile_hook(
    img: &mut RgbImage,
    template: HookTemplate,
    font: &FontRef<'_>,
    label_font: &FontRef<'_>,
    words: &[&str],
) {
    let (width, height) = img.dimensions();
    let ui = UiScale::new(width, height);
    let pad = ui.px1(16.);
    let card_w = ui.slot_w;
    let bw2 = ui.f(2.).max(1.5);
    let sh4 = ui.px1(4.);
    let sh6 = ui.px1(6.);
    let step = ui.f(0.8);

    match template {
        HookTemplate::MarkerSwipe => {
            let inner_max = (card_w as f32 * 0.88) as i32;
            let plan = fit_headline(
                font,
                words,
                inner_max,
                ui.f(12.6),
                ui.f(9.2),
                step,
                -0.01,
                1.18,
                0,
                3,
                words.len() >= 3,
            );
            let h_font = scale_css(font, plan.css_px);
            let px_pad = ui.px1(9.);
            let py_pad = ui.px1(4.2);
            let gap = ui.px1(5.5);
            let strip_h = plan.cap_h + 2 * py_pad;
            let n = plan.spans.len() as i32;
            let total_h = n * strip_h + (n - 1).max(0) * gap;
            let mut c = Canvas::new(card_w + 2 * pad, total_h + 2 * pad);
            let styles = [
                (rgb(0xd9f99d), rgb(0x0b0d0e), [0, 0, 0], 0.72, -1.8_f32),
                (rgb(0x0b0d0e), WHITE, rgb(0xd9f99d), 0.92, 1.1_f32),
                (rgb(0xfde047), rgb(0x0b0d0e), [0, 0, 0], 0.72, -1.2_f32),
            ];
            let sh = ui.px1(3.);
            for (i, &(a, b)) in plan.spans.iter().enumerate() {
                let line = plan.tokens[a..b].join(" ");
                let lb = bounds(&h_font, &line, 0, plan.tracking);
                let sw = lb.width() + 2 * px_pad;
                let (bg, fg, scol, sa, ang) = styles[i.min(2)];
                let mut strip = Canvas::new(sw + sh + 4, strip_h + sh + 4);
                let r = ui.f(3.);
                strip.fill_rrect(
                    (2 + sh) as f32,
                    (2 + sh) as f32,
                    sw as f32,
                    strip_h as f32,
                    [r; 4],
                    scol,
                    sa,
                );
                strip.fill_rrect(2., 2., sw as f32, strip_h as f32, [r; 4], bg, 1.);
                strip.draw_text(
                    &h_font,
                    &line,
                    (2 + px_pad - lb.l) as f32,
                    2 + py_pad - plan.cap_top,
                    plan.tracking,
                    fg,
                    1.,
                );
                let cy = pad + i as i32 * (strip_h + gap) + strip_h / 2;
                c.overlay_transformed(&strip, (c.w as f32) * 0.5, cy as f32, ang, -6.);
            }
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::NoteCard => {
            let pad_x = ui.px1(11.);
            let head_h = ui.px1(17.);
            let pad_t = ui.px1(9.);
            let pad_b = ui.px1(11.);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.4),
                ui.f(9.2),
                step,
                -0.015,
                1.28,
                0,
                3,
                false,
            );
            let card_h = head_h + pad_t + plan.total_h + pad_b;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            let r = [ui.f(11.); 4];
            c.soft_shadow_rrect(
                pad as f32,
                (pad + ui.px1(4.)) as f32,
                card_w as f32,
                card_h as f32,
                r,
                ui.f(8.),
                0.46,
            );
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                r,
                (rgb(0xfffdf7), 1.),
                Some((ui.f(1.).max(1.), rgb(0xfde68a))),
                &[],
                |c, clip, radii| {
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [clip[0], clip[1], clip[2], head_h as f32],
                        rgb(0xfef3c7),
                        1.,
                    );
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [
                            clip[0],
                            clip[1] + head_h as f32 - ui.f(1.).max(1.),
                            clip[2],
                            ui.f(1.).max(1.),
                        ],
                        rgb(0xfde68a),
                        1.,
                    );
                },
            );
            let dot_r = ui.f(2.6);
            let dot_cy = (pad + head_h / 2) as f32;
            for (i, col) in [rgb(0xf59e0b), rgb(0xfbbf24), rgb(0xfcd34d)]
                .into_iter()
                .enumerate()
            {
                let dx = pad as f32 + ui.f(10.) + dot_r + i as f32 * ui.f(8.5);
                c.fill_circle(dx, dot_cy, dot_r, col, 1.);
            }
            draw_label(
                &mut c,
                label_font,
                ui.f(7.2),
                "NOTES",
                pad + card_w - ui.px1(10.),
                2,
                pad + head_h / 2,
                0.08,
                rgb(0x92400e),
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + head_h + pad_t,
                card_w - 2 * pad_x,
                TextAlign::Left,
                rgb(0x111827),
                AccentStyle::Underline {
                    text: rgb(0xdc2626),
                    line: rgb(0xf59e0b),
                    thickness: ui.px1(2.4),
                    offset: ui.px1(2.2),
                },
                None,
            );
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::StaggerBlock => {
            let (a_words, b_words) = split_two_parts(words);
            let px_pad = ui.px1(9.);
            let py_pad = ui.px1(6.);
            let max_row_w = (card_w as f32 * 0.92) as i32 - 2 * px_pad;
            let plan_a = fit_headline(
                font,
                a_words,
                max_row_w,
                ui.f(12.6),
                ui.f(9.2),
                step,
                -0.01,
                1.20,
                0,
                2,
                false,
            );
            let has_b = !b_words.is_empty();
            let plan_b = has_b.then(|| {
                fit_headline(
                    font,
                    b_words,
                    max_row_w,
                    plan_a.css_px,
                    ui.f(9.2),
                    step,
                    -0.01,
                    1.20,
                    0,
                    2,
                    false,
                )
            });
            let h_a = plan_a.total_h + 2 * py_pad;
            let w_a = (plan_a.max_line_w + 2 * px_pad).min((card_w as f32 * 0.92) as i32);
            let gap = ui.px1(5.);
            let (w_b, h_b) = match &plan_b {
                Some(pb) => (
                    (pb.max_line_w + 2 * px_pad).min((card_w as f32 * 0.92) as i32),
                    pb.total_h + 2 * py_pad,
                ),
                None => ((card_w as f32 * 0.45) as i32, ui.px1(6.)),
            };
            let total_h = h_a + gap + h_b;
            let mut c = Canvas::new(card_w + 2 * pad, total_h + 2 * pad);
            c.fill_rect(pad + sh4, pad + sh4, w_a, h_a, INK_DARK, 1.);
            c.fill_rect(pad, pad, w_a, h_a, WHITE, 1.);
            draw_headline(
                &mut c,
                font,
                &plan_a,
                pad + px_pad,
                pad + py_pad,
                w_a - 2 * px_pad,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::None,
                None,
            );
            let bx = pad + card_w - w_b;
            let by = pad + h_a + gap;
            c.fill_rect(bx - sh4, by + sh4, w_b, h_b, INK_DARK, 1.);
            c.fill_rect(bx, by, w_b, h_b, rgb(0xef4444), 1.);
            if let Some(pb) = &plan_b {
                draw_headline(
                    &mut c,
                    font,
                    pb,
                    bx + px_pad,
                    by + py_pad,
                    w_b - 2 * px_pad,
                    TextAlign::Right,
                    WHITE,
                    AccentStyle::None,
                    None,
                );
            }
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::PosterStamp => {
            let pad_x = ui.px1(10.);
            let pad_t = ui.px1(14.);
            let pad_b = ui.px1(11.);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.8),
                ui.f(9.2),
                step,
                -0.01,
                1.24,
                0,
                3,
                false,
            );
            let card_h = pad_t + plan.total_h + pad_b;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                [0.; 4],
                (rgb(0x0a0a0c), 0.80),
                Some((bw2, WHITE)),
                &[(sh4, sh4, rgb(0xf43f5e), 1.)],
                |_, _, _| {},
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + pad_t,
                card_w - 2 * pad_x,
                TextAlign::Center,
                WHITE,
                AccentStyle::Color(rgb(0xfda4af)),
                Some((0, ui.px1(2.), INK_DARK)),
            );
            let stamp = make_badge(
                label_font,
                "MUST WATCH",
                ui.f(7.5),
                ui.px1(6.5),
                ui.px1(2.5),
                0.,
                Some(rgb(0xf43f5e)),
                None,
                Some((ui.px1(2.), ui.px1(2.), INK_DARK)),
                WHITE,
            );
            c.overlay_transformed(
                &stamp,
                (pad + card_w + ui.px(3.) - stamp.w / 2) as f32,
                (pad + ui.px(1.)) as f32,
                4.,
                0.,
            );
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::StickyPad => {
            let pad_x = ui.px1(11.);
            let top_band = ui.px1(8.);
            let pad_t = ui.px1(10.);
            let pad_b = ui.px1(13.);
            let bx_pad = ui.px1(3.5);
            let by_pad = ui.px1(1.5);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.4),
                ui.f(9.2),
                step,
                -0.015,
                1.26,
                2 * bx_pad,
                3,
                false,
            );
            let card_h = top_band + pad_t + plan.total_h + pad_b;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            c.fill_rect(
                pad + ui.px1(5.),
                pad + ui.px1(6.),
                card_w,
                card_h,
                [0; 3],
                0.55,
            );
            c.fill_rect(pad, pad, card_w, card_h, rgb(0xfef08a), 1.);
            c.fill_rect(pad, pad, card_w, top_band, rgb(0xfacc15), 1.);
            let fold = ui.f(14.);
            let (rx, by) = ((pad + card_w) as f32, (pad + card_h) as f32);
            c.fill_triangle(
                (rx - fold, by - fold),
                (rx, by - fold),
                (rx - fold, by),
                rgb(0xeab308),
                1.,
            );
            c.fill_triangle(
                (rx, by - fold),
                (rx, by),
                (rx - fold, by),
                [0; 3],
                0.38,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + top_band + pad_t,
                card_w - 2 * pad_x,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Box {
                    bg: INK_DARK,
                    fg: rgb(0xfef08a),
                    pad_x: bx_pad,
                    pad_y: by_pad,
                },
                None,
            );
            let pin_r = ui.f(5.5);
            let pin_cx = (pad + card_w / 2) as f32;
            let pin_cy = pad as f32 - ui.f(2.);
            c.fill_circle(pin_cx, pin_cy + ui.f(2.), pin_r, [0; 3], 0.45);
            c.fill_circle(pin_cx, pin_cy, pin_r, rgb(0xef4444), 1.);
            c.stroke_rrect(
                pin_cx - pin_r,
                pin_cy - pin_r,
                2. * pin_r,
                2. * pin_r,
                [pin_r; 4],
                bw2,
                INK_DARK,
                1.,
            );
            c.blit_to_rgb(img, -1.6);
        }

        HookTemplate::ReplyBubble => {
            let pad_x = ui.px1(11.);
            let top_h = ui.px1(20.);
            let pad_b = ui.px1(10.);
            let bx_pad = ui.px1(3.);
            let by_pad = ui.px1(1.5);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.0),
                ui.f(9.2),
                step,
                -0.015,
                1.28,
                2 * bx_pad,
                3,
                false,
            );
            let card_h = top_h + plan.total_h + pad_b;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            let radii = [ui.f(14.), ui.f(14.), ui.f(14.), ui.f(4.)];
            let tx = (pad + ui.px1(10.)) as f32;
            let ty = (pad + card_h) as f32;
            let (tw, th) = (ui.f(10.), ui.f(9.));
            let s = sh4 as f32;
            c.fill_triangle(
                (tx + s, ty + s - 1.),
                (tx + tw + s, ty + s - 1.),
                (tx + s, ty + th + s),
                INK_DARK,
                1.,
            );
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                radii,
                (WHITE, 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, INK_DARK, 1.)],
                |_, _, _| {},
            );
            c.fill_triangle((tx, ty - 1.), (tx + tw, ty - 1.), (tx, ty + th), INK_DARK, 1.);
            let ib = bw2;
            c.fill_triangle(
                (tx + ib, ty - ib - 1.),
                (tx + tw - ib, ty - ib - 1.),
                (tx + ib, ty + th - ib * 1.4),
                WHITE,
                1.,
            );
            let av_r = ui.f(6.5);
            let av_cx = pad as f32 + pad_x as f32 + av_r;
            let av_cy = pad as f32 + ui.f(11.);
            c.fill_circle(av_cx, av_cy, av_r, rgb(0xfb7185), 1.);
            c.stroke_rrect(
                av_cx - av_r,
                av_cy - av_r,
                2. * av_r,
                2. * av_r,
                [av_r; 4],
                ui.f(1.5).max(1.2),
                INK_DARK,
                1.,
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(7.2),
                "REPLY TO COMMENT",
                (av_cx + av_r + ui.f(5.)) as i32,
                0,
                av_cy.round() as i32,
                0.05,
                rgb(0x52525b),
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + top_h,
                card_w - 2 * pad_x,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Box {
                    bg: rgb(0xfde047),
                    fg: INK_DARK,
                    pad_x: bx_pad,
                    pad_y: by_pad,
                },
                None,
            );
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::RetroPopup => {
            let pad_x = ui.px1(10.);
            let bar_h = ui.px1(17.);
            let pad_t = ui.px1(8.);
            let foot_h = ui.px1(21.);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.0),
                ui.f(9.2),
                step,
                -0.01,
                1.24,
                0,
                3,
                false,
            );
            let card_h = bar_h + pad_t + plan.total_h + foot_h;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            let r = [ui.f(6.); 4];
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                r,
                (rgb(0xfafaf9), 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, rgb(0x2563eb), 1.), (sh6, sh6, INK_DARK, 1.)],
                |c, clip, radii| {
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [clip[0], clip[1], clip[2], bar_h as f32],
                        rgb(0x2563eb),
                        1.,
                    );
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [clip[0], clip[1] + bar_h as f32 - bw2, clip[2], bw2],
                        INK_DARK,
                        1.,
                    );
                },
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(7.3),
                "HOOK.EXE",
                pad + ui.px1(8.),
                0,
                pad + bar_h / 2,
                0.08,
                WHITE,
                1.,
            );
            let btn_s = ui.px1(7.);
            let btn_y = pad + (bar_h - btn_s) / 2;
            let b2_x = pad + card_w - ui.px1(8.) - btn_s;
            let b1_x = b2_x - ui.px1(3.) - btn_s;
            let bt = ui.f(1.5).max(1.2);
            for (bx, col) in [(b1_x, WHITE), (b2_x, rgb(0xef4444))] {
                c.fill_rect(bx, btn_y, btn_s, btn_s, col, 1.);
                c.stroke_rrect(
                    bx as f32,
                    btn_y as f32,
                    btn_s as f32,
                    btn_s as f32,
                    [0.; 4],
                    bt,
                    INK_DARK,
                    1.,
                );
            }
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + bar_h + pad_t,
                card_w - 2 * pad_x,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Color(rgb(0x2563eb)),
                None,
            );
            let ok_btn = make_badge(
                label_font,
                "WATCH",
                ui.f(7.0),
                ui.px1(6.),
                ui.px1(2.),
                0.,
                Some(rgb(0xfde047)),
                Some((bt, INK_DARK)),
                Some((ui.px1(2.), ui.px1(2.), INK_DARK)),
                INK_DARK,
            );
            c.overlay_transformed(
                &ok_btn,
                (pad + card_w - pad_x - ok_btn.w / 2) as f32,
                (pad + card_h - foot_h / 2 - ui.px(1.)) as f32,
                0.,
                0.,
            );
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::ReceiptTicket => {
            let pad_x = ui.px1(10.);
            let hdr_h = ui.px1(18.);
            let pad_t = ui.px1(6.);
            let ftr_h = ui.px1(24.);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.2),
                ui.f(9.2),
                step,
                -0.015,
                1.24,
                0,
                3,
                false,
            );
            let card_h = hdr_h + pad_t + plan.total_h + ftr_h;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            c.fill_rect(
                pad + sh4,
                pad + ui.px1(5.),
                card_w,
                card_h,
                [0; 3],
                0.58,
            );
            c.fill_rect(pad, pad, card_w, card_h, rgb(0xfaf9f5), 1.);
            let dot_r = ui.f(1.5).max(1.);
            c.dotted_edge(
                pad,
                pad + card_w,
                pad as f32 + dot_r,
                dot_r,
                ui.f(5.5),
                INK_DARK,
            );
            c.dotted_edge(
                pad,
                pad + card_w,
                (pad + card_h) as f32 - dot_r,
                dot_r,
                ui.f(5.5),
                INK_DARK,
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(7.0),
                "RECEIPT #01",
                pad + pad_x,
                0,
                pad + hdr_h / 2 + ui.px(1.),
                0.06,
                rgb(0x57534e),
                1.,
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(7.0),
                "LIVE",
                pad + card_w - pad_x,
                2,
                pad + hdr_h / 2 + ui.px(1.),
                0.06,
                rgb(0x57534e),
                1.,
            );
            c.hline_dashed(
                pad + pad_x,
                pad + card_w - pad_x,
                pad + hdr_h,
                ui.px1(1.),
                ui.px1(4.),
                ui.px1(3.),
                rgb(0xa8a29e),
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + hdr_h + pad_t,
                card_w - 2 * pad_x,
                TextAlign::Left,
                rgb(0x1c1917),
                AccentStyle::Color(rgb(0xea580c)),
                None,
            );
            let div_y = pad + hdr_h + pad_t + plan.total_h + ui.px1(6.);
            c.hline_dashed(
                pad + pad_x,
                pad + card_w - pad_x,
                div_y,
                ui.px1(1.),
                ui.px1(4.),
                ui.px1(3.),
                rgb(0xa8a29e),
            );
            let ftr_cy = div_y + (pad + card_h - div_y) / 2 - ui.px(1.);
            draw_label(
                &mut c,
                label_font,
                ui.f(6.9),
                "TOTAL: 100%",
                pad + pad_x,
                0,
                ftr_cy,
                0.05,
                rgb(0x78716c),
                1.,
            );
            let stamp = make_badge(
                label_font,
                "FACT",
                ui.f(7.0),
                ui.px1(4.5),
                ui.px1(1.5),
                0.,
                None,
                Some((ui.f(1.5).max(1.2), rgb(0xdc2626))),
                None,
                rgb(0xdc2626),
            );
            c.overlay_transformed(
                &stamp,
                (pad + card_w - pad_x - stamp.w / 2) as f32,
                ftr_cy as f32,
                -3.,
                0.,
            );
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::HazardTag => {
            let pad_x = ui.px1(10.);
            let stripe_h = ui.px1(9.);
            let tag_row_h = ui.px1(18.);
            let pad_b = ui.px1(10.);
            let bx_pad = ui.px1(3.5);
            let by_pad = ui.px1(1.5);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.4),
                ui.f(9.2),
                step,
                -0.015,
                1.24,
                2 * bx_pad,
                3,
                false,
            );
            let card_h = stripe_h + tag_row_h + plan.total_h + pad_b;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                [0.; 4],
                (rgb(0xfacc15), 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, INK_DARK, 1.)],
                |c, clip, radii| {
                    c.fill_caution_stripes(
                        clip,
                        radii,
                        stripe_h as f32,
                        ui.f(6.),
                        INK_DARK,
                        rgb(0xfacc15),
                    );
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [clip[0], clip[1] + stripe_h as f32 - bw2 * 0.5, clip[2], bw2],
                        INK_DARK,
                        1.,
                    );
                },
            );
            let tag = make_badge(
                label_font,
                "WARNING",
                ui.f(7.1),
                ui.px1(5.5),
                ui.px1(2.),
                0.,
                Some(INK_DARK),
                None,
                None,
                rgb(0xfacc15),
            );
            c.overlay_transformed(
                &tag,
                (pad + pad_x + tag.w / 2) as f32,
                (pad + stripe_h + tag_row_h / 2 + ui.px(1.)) as f32,
                0.,
                0.,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + stripe_h + tag_row_h + ui.px1(2.),
                card_w - 2 * pad_x,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Box {
                    bg: rgb(0xef4444),
                    fg: WHITE,
                    pad_x: bx_pad,
                    pad_y: by_pad,
                },
                None,
            );
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::HeadlinePress => {
            let (a_words, b_words) = split_two_parts(words);
            let pad_x = ui.px1(9.);
            let mast_h = ui.px1(18.);
            let pad_t = ui.px1(6.);
            let pad_b = ui.px1(9.);
            let inner_w = card_w - 2 * pad_x;
            let plan_a = fit_headline(
                font,
                a_words,
                inner_w,
                ui.f(12.4),
                ui.f(9.2),
                step,
                -0.02,
                1.20,
                0,
                2,
                false,
            );
            let sub_pad_x = ui.px1(7.);
            let sub_pad_y = ui.px1(3.);
            let plan_b = (!b_words.is_empty()).then(|| {
                fit_headline(
                    font,
                    b_words,
                    inner_w - 2 * sub_pad_x,
                    ui.f(11.0).min(plan_a.css_px),
                    ui.f(8.8),
                    step,
                    -0.01,
                    1.18,
                    0,
                    2,
                    false,
                )
            });
            let sub_gap = ui.px1(5.);
            let sub_h = match &plan_b {
                Some(pb) => pb.total_h + 2 * sub_pad_y,
                None => ui.px1(5.),
            };
            let card_h = mast_h + pad_t + plan_a.total_h + sub_gap + sub_h + pad_b;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                [0.; 4],
                (rgb(0xf5f4ef), 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, rgb(0xdc2626), 1.)],
                |_, _, _| {},
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(7.0),
                "DAILY HOOK · VOL. 01",
                pad + card_w / 2,
                1,
                pad + mast_h / 2 - ui.px(1.),
                0.13,
                INK_DARK,
                1.,
            );
            let r1_y = pad + mast_h - ui.px1(3.);
            let rule_t = ui.px1(1.);
            c.fill_rect(pad + pad_x, r1_y, inner_w, rule_t, INK_DARK, 1.);
            c.fill_rect(
                pad + pad_x,
                r1_y + 2 * rule_t,
                inner_w,
                rule_t,
                INK_DARK,
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan_a,
                pad + pad_x,
                pad + mast_h + pad_t,
                inner_w,
                TextAlign::Center,
                INK_DARK,
                AccentStyle::None,
                None,
            );
            let sy = pad + mast_h + pad_t + plan_a.total_h + sub_gap;
            if let Some(pb) = &plan_b {
                let sw = (pb.max_line_w + 2 * sub_pad_x).min(inner_w);
                let sx = pad + (card_w - sw) / 2;
                c.fill_rect(sx, sy, sw, sub_h, rgb(0xdc2626), 1.);
                draw_headline(
                    &mut c,
                    font,
                    pb,
                    sx + sub_pad_x,
                    sy + sub_pad_y,
                    sw - 2 * sub_pad_x,
                    TextAlign::Center,
                    WHITE,
                    AccentStyle::None,
                    None,
                );
            } else {
                let sw = inner_w / 2;
                c.fill_rect(pad + (card_w - sw) / 2, sy, sw, sub_h, rgb(0xdc2626), 1.);
            }
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::PriceTag => {
            let pad_x = ui.px1(10.);
            let top_h = ui.px1(20.);
            let ftr_h = ui.px1(24.);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.2),
                ui.f(9.2),
                step,
                -0.015,
                1.24,
                0,
                3,
                false,
            );
            let card_h = top_h + plan.total_h + ftr_h;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            let r = [ui.f(6.); 4];
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                r,
                (rgb(0xfaf8f2), 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, rgb(0xff5500), 1.), (sh6, sh6, INK_DARK, 1.)],
                |_, _, _| {},
            );
            let h_cx = pad as f32 + pad_x as f32 + ui.f(5.5);
            let h_cy = pad as f32 + (top_h / 2) as f32 + ui.f(1.);
            c.fill_circle(h_cx, h_cy, ui.f(6.3), rgb(0xd6d3d1), 1.);
            c.fill_circle(h_cx, h_cy, ui.f(5.0), INK_DARK, 1.);
            c.fill_circle(h_cx, h_cy, ui.f(3.0), rgb(0x171310), 1.);
            draw_label(
                &mut c,
                label_font,
                ui.f(7.0),
                "EDITION // 01",
                pad + card_w - pad_x,
                2,
                h_cy.round() as i32,
                0.08,
                rgb(0x57534e),
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + top_h,
                card_w - 2 * pad_x,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Color(rgb(0xff5500)),
                None,
            );
            let bar_top = pad + top_h + plan.total_h + ui.px1(6.);
            c.fill_rect(
                pad + pad_x,
                bar_top,
                card_w - 2 * pad_x,
                ui.px1(1.5),
                INK_DARK,
                1.,
            );
            let bc_h = ui.px1(9.);
            let bc_y = bar_top + (pad + card_h - bar_top - bc_h) / 2;
            let mut bx = pad + pad_x;
            for &w_u in &[2.0_f32, 1., 3., 1., 2., 1., 3., 1., 2.] {
                let bw = ui.px1(w_u);
                c.fill_rect(bx, bc_y, bw, bc_h, INK_DARK, 1.);
                bx += bw + ui.px1(1.5);
            }
            let price = make_badge(
                label_font,
                "CLIP",
                ui.f(7.4),
                ui.px1(5.),
                ui.px1(1.5),
                0.,
                Some(INK_DARK),
                None,
                None,
                WHITE,
            );
            c.overlay_transformed(
                &price,
                (pad + card_w - pad_x - price.w / 2) as f32,
                (bc_y + bc_h / 2) as f32,
                0.,
                0.,
            );
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::SocialPost => {
            let pad_x = ui.px1(10.);
            let usr_h = ui.px1(26.);
            let ftr_h = ui.px1(20.);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(11.8),
                ui.f(9.0),
                step,
                -0.015,
                1.26,
                0,
                3,
                false,
            );
            let card_h = usr_h + plan.total_h + ftr_h;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            let r = [ui.f(12.); 4];
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                r,
                (WHITE, 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, INK_DARK, 1.)],
                |_, _, _| {},
            );
            let av_r = ui.f(9.);
            let av_cx = pad as f32 + pad_x as f32 + av_r;
            let av_cy = pad as f32 + ui.f(14.);
            c.fill_circle(av_cx, av_cy, av_r, INK_DARK, 1.);
            draw_label(
                &mut c,
                font,
                ui.f(9.2),
                "D",
                av_cx.round() as i32,
                1,
                av_cy.round() as i32,
                0.,
                WHITE,
                1.,
            );
            let nm_x = (av_cx + av_r + ui.f(6.)).round() as i32;
            let nm_cy = (av_cy - ui.f(3.8)).round() as i32;
            let nm_w = draw_label(
                &mut c,
                font,
                ui.f(8.0),
                "CREATOR",
                nm_x,
                0,
                nm_cy,
                0.02,
                INK_DARK,
                1.,
            );
            let tk_r = ui.f(4.8);
            let tk_cx = (nm_x + nm_w) as f32 + ui.f(3.5) + tk_r;
            let tk_cy = nm_cy as f32;
            c.fill_circle(tk_cx, tk_cy, tk_r, rgb(0x1d9bf0), 1.);
            let cw = ui.f(1.4).max(1.1);
            c.draw_segment(
                (tk_cx - ui.f(2.1), tk_cy + ui.f(0.1)),
                (tk_cx - ui.f(0.5), tk_cy + ui.f(1.8)),
                cw,
                WHITE,
            );
            c.draw_segment(
                (tk_cx - ui.f(0.5), tk_cy + ui.f(1.8)),
                (tk_cx + ui.f(2.3), tk_cy - ui.f(1.6)),
                cw,
                WHITE,
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(6.6),
                "@clipnote",
                nm_x,
                0,
                (av_cy + ui.f(4.5)).round() as i32,
                0.02,
                rgb(0x71717a),
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + usr_h,
                card_w - 2 * pad_x,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Color(rgb(0x1d9bf0)),
                None,
            );
            let div_y = pad + usr_h + plan.total_h + ui.px1(5.);
            c.fill_rect(
                pad + pad_x,
                div_y,
                card_w - 2 * pad_x,
                ui.px1(1.),
                rgb(0xe4e4e7),
                1.,
            );
            let st_cy = div_y + (pad + card_h - div_y) / 2;
            let mut sx = pad + pad_x;
            for stat in ["12.4K", "2.1K", "890"] {
                let sw = draw_label(
                    &mut c,
                    label_font,
                    ui.f(6.8),
                    stat,
                    sx,
                    0,
                    st_cy,
                    0.04,
                    rgb(0x71717a),
                    1.,
                );
                sx += sw + ui.px1(9.);
            }
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::TicketStub => {
            let stub_w = ui.px1(28.);
            let main_w = card_w - stub_w;
            let pad_l = ui.px1(10.);
            let pad_r = ui.px1(9.);
            let kicker_h = ui.px1(17.);
            let pad_b = ui.px1(10.);
            let bx_pad = ui.px1(2.5);
            let by_pad = ui.px1(1.2);
            let plan = fit_headline(
                font,
                words,
                main_w - pad_l - pad_r,
                ui.f(11.8),
                ui.f(9.0),
                step,
                -0.015,
                1.24,
                2 * bx_pad,
                3,
                false,
            );
            let card_h = (kicker_h + plan.total_h + pad_b).max(ui.px1(56.));
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            let r = [ui.f(7.); 4];
            let stub_x = pad + main_w;
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                r,
                (rgb(0xfff7ed), 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, INK_DARK, 1.)],
                |c, clip, radii| {
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [stub_x as f32, clip[1], stub_w as f32, clip[3]],
                        rgb(0xea580c),
                        1.,
                    );
                },
            );
            c.vline_dashed(
                stub_x,
                pad + ui.px1(2.),
                pad + card_h - ui.px1(2.),
                ui.px1(2.),
                ui.px1(4.),
                ui.px1(3.),
                INK_DARK,
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(7.0),
                "NO. 001 · VIP",
                pad + pad_l,
                0,
                pad + kicker_h / 2 + ui.px(1.),
                0.10,
                rgb(0xea580c),
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_l,
                pad + kicker_h + ui.px(1.),
                main_w - pad_l - pad_r,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Box {
                    bg: rgb(0xfed7aa),
                    fg: INK_DARK,
                    pad_x: bx_pad,
                    pad_y: by_pad,
                },
                None,
            );
            let v_font = scale_css(label_font, ui.f(6.8));
            let v_track = 0.12 * ui.f(6.8);
            let (_, v_cap_h) = cap_metrics(&v_font);
            let vb = bounds(&v_font, "ADMIT ONE", 0, v_track);
            let mut v_strip = Canvas::new(vb.width() + 4, v_cap_h + 4);
            let (vw, vh) = (v_strip.w, v_strip.h);
            draw_label(
                &mut v_strip,
                label_font,
                ui.f(6.8),
                "ADMIT ONE",
                vw / 2,
                1,
                vh / 2,
                0.12,
                WHITE,
                1.,
            );
            c.overlay_rot90_cw(&v_strip, stub_x + stub_w / 2, pad + card_h / 2);
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::DossierTab => {
            let tab_h = ui.px1(14.);
            let pad_x = ui.px1(10.);
            let pad_t = ui.px1(9.);
            let stamp_row_h = ui.px1(20.);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.2),
                ui.f(9.2),
                step,
                -0.015,
                1.24,
                0,
                3,
                false,
            );
            let sheet_h = pad_t + plan.total_h + stamp_row_h;
            let total_h = tab_h + sheet_h;
            let mut c = Canvas::new(card_w + 2 * pad, total_h + 2 * pad);
            let tab_font = scale_css(label_font, ui.f(7.0));
            let tab_b = bounds(&tab_font, "CASE #04", 0, 0.07 * ui.f(7.0));
            let tab_w = tab_b.width() + 2 * ui.px1(8.);
            let bw_i = bw2.round() as i32;
            let tab_r = [ui.f(6.), ui.f(6.), 0., 0.];
            c.fill_rrect(
                pad as f32,
                pad as f32,
                tab_w as f32,
                (tab_h + bw_i) as f32,
                tab_r,
                INK_DARK,
                1.,
            );
            let sheet_y = pad + tab_h;
            draw_card_frame(
                &mut c,
                [pad, sheet_y, card_w, sheet_h],
                [0., ui.f(8.), ui.f(8.), ui.f(8.)],
                (rgb(0xf5d799), 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, INK_DARK, 1.)],
                |_, _, _| {},
            );
            let in_r = (ui.f(6.) - bw2).max(0.);
            c.fill_rrect(
                pad as f32 + bw2,
                pad as f32 + bw2,
                tab_w as f32 - 2. * bw2,
                tab_h as f32 + bw2,
                [in_r, in_r, 0., 0.],
                rgb(0xf5d799),
                1.,
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(7.0),
                "CASE #04",
                pad + tab_w / 2,
                1,
                pad + tab_h / 2 + ui.px(1.),
                0.07,
                INK_DARK,
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                sheet_y + pad_t,
                card_w - 2 * pad_x,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Color(rgb(0xb91c1c)),
                None,
            );
            let stamp = make_badge(
                label_font,
                "CONFIDENTIAL",
                ui.f(6.8),
                ui.px1(5.),
                ui.px1(1.5),
                0.,
                None,
                Some((ui.f(1.5).max(1.2), rgb(0xdc2626))),
                None,
                rgb(0xdc2626),
            );
            c.overlay_transformed(
                &stamp,
                (pad + pad_x + stamp.w / 2) as f32,
                (sheet_y + pad_t + plan.total_h + stamp_row_h / 2) as f32,
                -2.,
                0.,
            );
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::SearchBar => {
            let pad_x = ui.px1(10.);
            let top_h = ui.px1(26.);
            let pad_t = ui.px1(6.);
            let pad_b = ui.px1(9.);
            let cur_reserve = ui.px1(5.);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x - cur_reserve,
                ui.f(12.2),
                ui.f(9.2),
                step,
                -0.015,
                1.26,
                0,
                3,
                false,
            );
            let card_h = top_h + pad_t + plan.total_h + pad_b;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            let r = [ui.f(16.); 4];
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                r,
                (WHITE, 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, rgb(0x10b981), 1.), (sh6, sh6, INK_DARK, 1.)],
                |_, _, _| {},
            );
            let gl_r = ui.f(8.);
            let gl_cx = pad as f32 + pad_x as f32 + gl_r;
            let gl_cy = pad as f32 + (top_h / 2) as f32;
            c.fill_circle(gl_cx, gl_cy, gl_r, rgb(0x10b981), 1.);
            c.stroke_rrect(
                gl_cx - gl_r,
                gl_cy - gl_r,
                2. * gl_r,
                2. * gl_r,
                [gl_r; 4],
                ui.f(1.5).max(1.2),
                INK_DARK,
                1.,
            );
            let sw = ui.f(1.5).max(1.2);
            c.draw_circle_ring(gl_cx - ui.f(0.8), gl_cy - ui.f(0.8), ui.f(2.8), sw, INK_DARK);
            c.draw_segment(
                (gl_cx + ui.f(1.2), gl_cy + ui.f(1.2)),
                (gl_cx + ui.f(3.4), gl_cy + ui.f(3.4)),
                sw,
                INK_DARK,
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(7.2),
                "SEARCHING...",
                (gl_cx + gl_r + ui.f(6.)) as i32,
                0,
                gl_cy.round() as i32,
                0.06,
                rgb(0x52525b),
                1.,
            );
            c.fill_rect(
                pad + pad_x,
                pad + top_h,
                card_w - 2 * pad_x,
                ui.px1(1.5),
                rgb(0xe4e4e7),
                1.,
            );
            let (end_x, end_base) = draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + top_h + pad_t,
                card_w - 2 * pad_x - cur_reserve,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Color(rgb(0x059669)),
                None,
            );
            c.fill_rect(
                end_x + ui.px1(2.),
                end_base + plan.cap_top,
                ui.px1(2.5),
                plan.cap_h,
                INK_DARK,
                1.,
            );
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::DmStack => {
            let (a_words, b_words) = split_two_parts(words);
            let px_pad = ui.px1(10.);
            let py_pad = ui.px1(7.);
            let tag_h = ui.px1(11.);
            let max_bub_w = (card_w as f32 * 0.92) as i32 - 2 * px_pad;
            let plan_a = fit_headline(
                font,
                a_words,
                max_bub_w,
                ui.f(11.8),
                ui.f(9.0),
                step,
                -0.015,
                1.22,
                0,
                2,
                false,
            );
            let plan_b = (!b_words.is_empty()).then(|| {
                fit_headline(
                    font,
                    b_words,
                    max_bub_w,
                    plan_a.css_px,
                    ui.f(9.0),
                    step,
                    -0.015,
                    1.22,
                    0,
                    2,
                    false,
                )
            });
            let tag_font = scale_css(label_font, ui.f(6.6));
            let tag_min_w = bounds(&tag_font, "DM · NOW", 0, 0.05 * ui.f(6.6)).width();
            let w_a = (plan_a.max_line_w.max(tag_min_w) + 2 * px_pad)
                .min((card_w as f32 * 0.92) as i32);
            let h_a = py_pad + tag_h + plan_a.total_h + py_pad;
            let gap = ui.px1(6.);
            let (w_b, h_b) = match &plan_b {
                Some(pb) => (
                    (pb.max_line_w + 2 * px_pad).min((card_w as f32 * 0.92) as i32),
                    pb.total_h + 2 * py_pad,
                ),
                None => ((card_w as f32 * 0.44) as i32, ui.px1(14.)),
            };
            let total_h = h_a + gap + h_b;
            let mut c = Canvas::new(card_w + 2 * pad, total_h + 2 * pad);
            let sh3 = ui.px1(3.);
            draw_card_frame(
                &mut c,
                [pad, pad, w_a, h_a],
                [ui.f(13.), ui.f(13.), ui.f(13.), ui.f(3.)],
                (WHITE, 1.),
                Some((bw2, INK_DARK)),
                &[(sh3, sh3, INK_DARK, 1.)],
                |_, _, _| {},
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(6.6),
                "DM · NOW",
                pad + px_pad,
                0,
                pad + py_pad + tag_h / 2 - ui.px(1.),
                0.05,
                rgb(0x52525b),
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan_a,
                pad + px_pad,
                pad + py_pad + tag_h,
                w_a - 2 * px_pad,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::None,
                None,
            );
            let bx = pad + card_w - w_b;
            let by = pad + h_a + gap;
            draw_card_frame(
                &mut c,
                [bx, by, w_b, h_b],
                [ui.f(13.), ui.f(13.), ui.f(3.), ui.f(13.)],
                (rgb(0x2563eb), 1.),
                Some((bw2, INK_DARK)),
                &[(-sh3, sh3, INK_DARK, 1.)],
                |_, _, _| {},
            );
            if let Some(pb) = &plan_b {
                draw_headline(
                    &mut c,
                    font,
                    pb,
                    bx + px_pad,
                    by + py_pad,
                    w_b - 2 * px_pad,
                    TextAlign::Right,
                    WHITE,
                    AccentStyle::None,
                    None,
                );
            }
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::ParcelLabel => {
            let (a_words, b_words) = split_two_parts(words);
            let pad_x = ui.px1(9.);
            let top_h = ui.px1(18.);
            let mid_pad_y = ui.px1(8.);
            let bot_pad_y = ui.px1(6.);
            let inner_w = card_w - 2 * pad_x;
            let plan_a = fit_headline(
                font,
                a_words,
                inner_w,
                ui.f(12.0),
                ui.f(9.2),
                step,
                -0.015,
                1.20,
                0,
                2,
                false,
            );
            let plan_b = (!b_words.is_empty()).then(|| {
                fit_headline(
                    font,
                    b_words,
                    inner_w,
                    ui.f(11.0).min(plan_a.css_px),
                    ui.f(8.8),
                    step,
                    -0.01,
                    1.20,
                    0,
                    2,
                    false,
                )
            });
            let mid_h = plan_a.total_h + 2 * mid_pad_y;
            let bot_h = match &plan_b {
                Some(pb) => pb.total_h + 2 * bot_pad_y,
                None => ui.px1(10.),
            };
            let card_h = top_h + mid_h + bot_h;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            let arr_w = ui.px1(24.);
            let arr_x = pad + card_w - arr_w;
            let bot_y = pad + top_h + mid_h;
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                [0.; 4],
                (WHITE, 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, INK_DARK, 1.)],
                |c, clip, radii| {
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [arr_x as f32, clip[1], arr_w as f32, top_h as f32],
                        rgb(0xfacc15),
                        1.,
                    );
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [arr_x as f32 - bw2 * 0.5, clip[1], bw2, top_h as f32],
                        INK_DARK,
                        1.,
                    );
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [clip[0], clip[1] + top_h as f32 - bw2 * 0.5, clip[2], bw2],
                        INK_DARK,
                        1.,
                    );
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [clip[0], bot_y as f32, clip[2], bot_h as f32],
                        INK_DARK,
                        1.,
                    );
                },
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(7.2),
                "PRIORITY // 01",
                pad + ui.px1(7.),
                0,
                pad + top_h / 2,
                0.06,
                INK_DARK,
                1.,
            );
            let (acx, acy) = (
                arr_x as f32 + arr_w as f32 * 0.5,
                pad as f32 + top_h as f32 * 0.5,
            );
            let arm = ui.f(2.9);
            let sw = ui.f(1.6).max(1.2);
            c.draw_segment((acx - arm, acy + arm), (acx + arm, acy - arm), sw, INK_DARK);
            c.draw_segment((acx - ui.f(0.4), acy - arm), (acx + arm, acy - arm), sw, INK_DARK);
            c.draw_segment((acx + arm, acy - arm), (acx + arm, acy + ui.f(0.4)), sw, INK_DARK);
            draw_headline(
                &mut c,
                font,
                &plan_a,
                pad + pad_x,
                pad + top_h + mid_pad_y,
                inner_w,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::None,
                None,
            );
            if let Some(pb) = &plan_b {
                draw_headline(
                    &mut c,
                    font,
                    pb,
                    pad + pad_x,
                    bot_y + bot_pad_y,
                    inner_w,
                    TextAlign::Left,
                    WHITE,
                    AccentStyle::None,
                    None,
                );
            }
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::RedactedDoc => {
            let pad_x = ui.px1(10.);
            let meta_h = ui.px1(16.);
            let censor_row_h = ui.px1(15.);
            let bx_pad = ui.px1(3.5);
            let by_pad = ui.px1(1.5);
            let inner_w = card_w - 2 * pad_x;
            let plan = fit_headline(
                font,
                words,
                inner_w,
                ui.f(12.2),
                ui.f(9.2),
                step,
                -0.01,
                1.30,
                2 * bx_pad,
                3,
                false,
            );
            let card_h = meta_h + plan.total_h + censor_row_h;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                [0.; 4],
                (rgb(0xf4f3ee), 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, INK_DARK, 1.)],
                |_, _, _| {},
            );
            let m_cy = pad + meta_h / 2 + ui.px(1.);
            draw_label(
                &mut c,
                label_font,
                ui.f(6.8),
                "FILE // 2026",
                pad + pad_x,
                0,
                m_cy,
                0.06,
                rgb(0x52525b),
                1.,
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(6.8),
                "DECLASSIFIED",
                pad + card_w - pad_x,
                2,
                m_cy,
                0.06,
                rgb(0xdc2626),
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + meta_h + ui.px(1.),
                inner_w,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Box {
                    bg: INK_DARK,
                    fg: rgb(0xfde047),
                    pad_x: bx_pad,
                    pad_y: by_pad,
                },
                None,
            );
            let cy = pad + meta_h + plan.total_h + ui.px1(6.);
            let ch = ui.px1(4.);
            let mut cx = pad + pad_x;
            for frac in [0.38_f32, 0.18, 0.12] {
                let cw = ((inner_w as f32 * frac).round() as i32).max(4);
                c.fill_rect(cx, cy, cw, ch, INK_DARK, 1.);
                cx += cw + ui.px1(4.);
            }
            c.blit_to_rgb(img, 1.);
        }

        HookTemplate::CassetteLabel => {
            let pad_x = ui.px1(10.);
            let st_h = ui.px1(4.);
            let st_top = (bw2 * 0.85).round() as i32;
            let stripes_total = st_top + 3 * st_h + bw2.round() as i32;
            let meta_h = ui.px1(15.);
            let pad_b = ui.px1(9.);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.2),
                ui.f(9.2),
                step,
                -0.015,
                1.22,
                0,
                3,
                false,
            );
            let card_h = stripes_total + meta_h + plan.total_h + pad_b;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            let r = [ui.f(8.); 4];
            draw_card_frame(
                &mut c,
                [pad, pad, card_w, card_h],
                r,
                (rgb(0xfaf6eb), 1.),
                Some((bw2, INK_DARK)),
                &[(sh4, sh4, INK_DARK, 1.)],
                |c, clip, radii| {
                    for (i, col) in [rgb(0xef4444), rgb(0xf59e0b), rgb(0x0ea5e9)]
                        .into_iter()
                        .enumerate()
                    {
                        let top_off = if i == 0 { 0. } else { (st_top + i as i32 * st_h) as f32 };
                        let band_h = if i == 0 { (st_top + st_h) as f32 } else { st_h as f32 };
                        c.fill_clipped_rect(
                            clip,
                            radii,
                            [
                                clip[0],
                                clip[1] + top_off,
                                clip[2],
                                band_h,
                            ],
                            col,
                            1.,
                        );
                    }
                    c.fill_clipped_rect(
                        clip,
                        radii,
                        [
                            clip[0],
                            clip[1] + (st_top + 3 * st_h) as f32,
                            clip[2],
                            bw2,
                        ],
                        INK_DARK,
                        1.,
                    );
                },
            );
            let m_cy = pad + stripes_total + meta_h / 2 + ui.px(1.);
            draw_label(
                &mut c,
                label_font,
                ui.f(7.0),
                "SIDE A",
                pad + pad_x,
                0,
                m_cy,
                0.07,
                rgb(0x57534e),
                1.,
            );
            draw_label(
                &mut c,
                label_font,
                ui.f(7.0),
                "60 MIN",
                pad + card_w - pad_x,
                2,
                m_cy,
                0.07,
                rgb(0x57534e),
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + stripes_total + meta_h + ui.px(1.),
                card_w - 2 * pad_x,
                TextAlign::Left,
                INK_DARK,
                AccentStyle::Color(rgb(0xdc2626)),
                None,
            );
            c.blit_to_rgb(img, 0.);
        }

        HookTemplate::DropSticker => {
            let pad_x = ui.px1(10.);
            let pad_t = ui.px1(14.);
            let pad_b = ui.px1(10.);
            let plan = fit_headline(
                font,
                words,
                card_w - 2 * pad_x,
                ui.f(12.8),
                ui.f(9.4),
                step,
                -0.01,
                1.24,
                0,
                3,
                false,
            );
            let card_h = pad_t + plan.total_h + pad_b;
            let mut c = Canvas::new(card_w + 2 * pad, card_h + 2 * pad);
            let out_bw = bw2.round() as i32;
            let sh5 = ui.px1(5.);
            let r_out = [ui.f(12.); 4];
            let r_mid = [ui.f(10.); 4];
            let r_in = [(ui.f(10.) - bw2).max(1.); 4];
            c.fill_rrect(
                (pad - out_bw + sh5) as f32,
                (pad - out_bw + sh5) as f32,
                (card_w + 2 * out_bw) as f32,
                (card_h + 2 * out_bw) as f32,
                r_out,
                INK_DARK,
                1.,
            );
            c.fill_rrect(
                (pad - out_bw) as f32,
                (pad - out_bw) as f32,
                (card_w + 2 * out_bw) as f32,
                (card_h + 2 * out_bw) as f32,
                r_out,
                INK_DARK,
                1.,
            );
            c.fill_rrect(
                pad as f32,
                pad as f32,
                card_w as f32,
                card_h as f32,
                r_mid,
                WHITE,
                1.,
            );
            c.fill_rrect(
                pad as f32 + bw2,
                pad as f32 + bw2,
                card_w as f32 - 2. * bw2,
                card_h as f32 - 2. * bw2,
                r_in,
                rgb(0x1d4ed8),
                1.,
            );
            draw_headline(
                &mut c,
                font,
                &plan,
                pad + pad_x,
                pad + pad_t,
                card_w - 2 * pad_x,
                TextAlign::Center,
                WHITE,
                AccentStyle::Color(rgb(0xbef264)),
                Some((0, ui.px1(2.), INK_DARK)),
            );
            let pill = make_badge(
                label_font,
                "DON'T SKIP",
                ui.f(7.2),
                ui.px1(7.5),
                ui.px1(2.),
                ui.f(99.),
                Some(rgb(0xbef264)),
                Some((bw2, INK_DARK)),
                Some((ui.px1(2.), ui.px1(2.), INK_DARK)),
                INK_DARK,
            );
            c.overlay_transformed(
                &pill,
                (pad + ui.px1(10.) + pill.w / 2) as f32,
                (pad - ui.px(1.)) as f32,
                -3.,
                0.,
            );
            c.blit_to_rgb(img, 0.);
        }

        _ => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgb;

    #[test]
    fn live_cover_timestamp_lands_after_the_entrance_and_before_the_exit() {
        assert_eq!(live_cover_timestamp_ms(8., 3.2, &HookMotion::default()), 0);

        for entrance in [
            HookMotionPreset::Fade,
            HookMotionPreset::Slide,
            HookMotionPreset::Zoom,
        ] {
            let motion = HookMotion {
                entrance,
                exit: HookMotionPreset::Fade,
            };
            for end in [2.5, 3.2, 4., 8.] {
                assert_eq!(live_cover_timestamp_ms(8., end, &motion), 500);
            }
            assert_eq!(live_cover_timestamp_ms(8., 0.5, &motion), 250);
            assert_eq!(live_cover_timestamp_ms(0.5, 0.5, &motion), 400);
            assert_eq!(live_cover_timestamp_ms(0.08, 0.08, &motion), 0);
        }
    }

    #[test]
    fn live_banner_filter_honors_the_duration_and_does_not_extend_the_clip() {
        let filter =
            live_banner_filter(1, "[base]", 10., 3.2, 250, None, HookMotion::default()).join(";");
        assert!(filter.contains("y='main_h*0.15'"));
        assert!(filter.contains("enable='between(t,0,3.200)'"));
        assert!(filter.contains("fade=t=out:st=2.9400:d=0.2600:alpha=1"));
        // The fade needs timed frames, but only a bounded run (96 = 3.2s at 30fps, +1 exit frame).
        assert!(filter.contains("loop=loop=96:size=1:start=0,settb=1/30,setpts=N"));
        for forbidden in [
            "tpad", "loop=-1", "anullsrc", "concat", "zoompan", "geq", "rgba",
        ] {
            assert!(!filter.contains(forbidden), "{forbidden}");
        }
        let full = live_banner_filter(1, "[base]", 10., 10., 250, None, HookMotion::default()).join(";");
        assert!(full.contains("enable='between(t,0,10.000)'"));
        assert!(!full.contains("fade=t=out"));
        // A still banner is one decoded frame held by the overlay.
        assert!(!full.contains("loop"));
        assert!(full.starts_with("[1:v]format=yuva420p[livehook]"));
        assert_eq!(HOOK_INTRO_DURATION_SEC, 0.9);
    }

    #[test]
    fn live_banner_motion_uses_native_filters_for_every_preset() {
        use HookMotionPreset::{Fade, None as Still, Slide, Zoom};
        let enter = "pow(1-clip(t/0.4500,0,1),5)";
        let p = "clip((t-2.9400)/0.2600,0,1)";
        let leave = format!("({p}*{p}*(3-2*{p}))");
        for entrance in [Still, Fade, Slide, Zoom] {
            for exit in [Still, Fade, Slide, Zoom] {
                let motion = HookMotion { entrance, exit };
                let [layer, overlay] = live_banner_filter(2, "[b]", 10., 3.2, 251, None, motion);
                assert!(
                    !layer.contains("geq") && !layer.contains("premultiply"),
                    "{motion:?}"
                );
                assert!(layer.starts_with("[2:v]format=yuva420p,"), "{motion:?}");
                // Exit always fades out when the banner ends before the clip.
                assert!(
                    layer.contains("fade=t=out:st=2.9400:d=0.2600:alpha=1"),
                    "{motion:?}"
                );
                assert_eq!(
                    layer.contains("fade=t=in:st=0:d=0.4500:alpha=1"),
                    matches!(entrance, Fade | Slide)
                );
                let zoom = entrance == Zoom || exit == Zoom;
                assert_eq!(layer.contains(":eval=frame"), zoom, "{motion:?}");
                assert_eq!(overlay.contains("y='main_h*0.15+(251-overlay_h)/2'"), zoom);
                assert_eq!(
                    overlay.contains(&format!("-main_w*0.25*{enter}")),
                    entrance == Slide
                );
                assert_eq!(
                    overlay.contains(&format!("+main_w*0.25*{leave}")),
                    exit == Slide
                );
            }
        }
        let zoom = live_banner_filter(
            2,
            "[b]",
            10.,
            10.,
            250,
            Some(0.65),
            HookMotion {
                entrance: Zoom,
                exit: Zoom,
            },
        )
        .join(";");
        // Full-clip banner: exit is ignored and only the 0.45s entrance gets timed frames.
        assert!(zoom.contains("loop=loop=14:size=1"));
        assert!(zoom.contains(&format!("(1-0.12*({enter}+0))")));
        assert!(zoom.contains("y='main_h*0.650000-overlay_h/2'"));
        assert!(!zoom.contains("fade=t=out"));
    }

    #[test]
    fn none_motion_keeps_the_legacy_zoompan_filter() {
        let legacy = "[0:v]scale=360:640,setsar=1,zoompan=z='1.06-0.06*(1-pow(1-on/27,2))':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=27:s=360x640:fps=30.000,format=yuv420p,setpts=PTS-STARTPTS[iv]";
        assert_eq!(
            intro_video_filter(360, 640, 30.0, 27, HookMotion::default(), None),
            legacy
        );
        assert_eq!(
            intro_video_filter(360, 640, 30.0, 27, HookMotion::default(), Some(3)),
            legacy
        );
    }
    #[test]
    fn keyed_motion_moves_only_the_text_layer() {
        let filter = intro_video_filter(
            360,
            640,
            30.0,
            27,
            HookMotion {
                entrance: HookMotionPreset::Slide,
                exit: HookMotionPreset::Zoom,
            },
            Some(3),
        );
        let (background, text) = filter.split_once("[ibg];").unwrap();
        // The background holds still: one frame repeated, no zoom, offset or fade.
        assert_eq!(background, "[0:v]scale=360:640,setsar=1,format=yuv420p,loop=loop=26:size=1:start=0,settb=AVTB,setpts=N/(30.000*TB)");
        assert!(text.starts_with("[3:v]scale=360:640,setsar=1,format=yuva420p,loop=loop=26:size=1"));
        assert!(!filter.contains("geq") && !filter.contains("zoompan"));
        let enter = "pow(1-clip(t/0.4500,0,1),5)";
        let p = "clip((t-0.6067)/0.2600,0,1)";
        // Slide fades in linearly with its travel; a zoom exit keeps opacity at 1.
        assert!(text.contains("fade=t=in:st=0:d=0.4500:alpha=1"));
        assert!(!text.contains("fade=t=out"));
        assert!(text.contains(&format!("(1-0.12*(0+({p}*{p}*(3-2*{p}))))")));
        assert!(text.contains(&format!(
            "overlay=x='(main_w-overlay_w)/2-main_w*0.25*{enter}':y='(main_h-overlay_h)/2'"
        )));
        let fade = intro_video_filter(
            360,
            640,
            30.0,
            27,
            HookMotion {
                entrance: HookMotionPreset::Fade,
                exit: HookMotionPreset::Fade,
            },
            Some(3),
        );
        assert!(fade.contains(
            "fade=t=in:st=0:d=0.4500:alpha=1,fade=t=out:st=0.6067:d=0.2600:alpha=1[ifg]"
        ));
        assert!(!fade.contains("eval=frame") && !fade.contains("main_w*0.25"));
        assert!(filter.ends_with("format=yuv420p,setpts=PTS-STARTPTS[iv]"));
    }
    #[test]
    fn text_layer_recovers_straight_alpha() {
        let layer = text_layer(4, 1, |img| {
            blend(img.get_pixel_mut(1, 0), GOLD, 1.);
            blend(img.get_pixel_mut(2, 0), [200, 40, 40], 0.5);
            Ok(())
        })
        .unwrap();
        assert_eq!(layer.get_pixel(0, 0).0, [0; 4]);
        assert_eq!(layer.get_pixel(1, 0).0, [250, 204, 21, 255]);
        let half = layer.get_pixel(2, 0).0;
        assert!(
            half[3].abs_diff(128) <= 1 && half[0].abs_diff(200) <= 2,
            "{half:?}"
        );
    }
    #[test]
    fn prefers_balanced_lines_without_orphans() {
        let lines = balanced_lines(&["HELLO", "A", "GOOD", "HOOK"], |s| s.len() as i32, 12);
        assert_eq!(lines, ["HELLO A", "GOOD HOOK"]);
    }
    #[test]
    fn sharpness_discriminates_flat_and_edges() {
        let flat = RgbImage::from_pixel(8, 8, Rgb([30; 3]));
        let mut edges = flat.clone();
        for y in 0..8 {
            for x in 4..8 {
                edges.put_pixel(x, y, Rgb([220; 3]));
            }
        }
        assert_eq!(frame_stats(&flat), (30., 0.));
        assert!(frame_stats(&edges).1 > 0.);
    }
    #[test]
    fn scrim_is_strongest_at_center() {
        let frame = RgbImage::from_pixel(45, 50, Rgb([120; 3]));
        let scrim = background(&frame, 40, 40, (0.5, 0.38));
        assert!(scrim.get_pixel(20, 20)[0] < scrim.get_pixel(20, 0)[0]);
        assert!(scrim.get_pixel(20, 20)[0] < scrim.get_pixel(20, 39)[0]);
    }

    #[test]
    fn headline_and_pill_pixels_are_centered() {
        let dir = tempfile::tempdir().unwrap();
        let cover = dir.path().join("cover.png");
        let thumb = dir.path().join("thumb.png");
        let (w, h) = (360, 640);
        RgbImage::new(w, h).save(&cover).unwrap();
        render_hook_thumbnail(
            &cover,
            "This Changes Everything",
            w,
            h,
            None,
            dir.path(),
            &thumb,
        )
        .unwrap();
        let img = image::open(thumb).unwrap().to_rgb8();
        let mut foreground = img
            .enumerate_pixels()
            .filter(|(_, _, p)| p.0 == WHITE || p.0 == GOLD);
        let first = foreground.next().unwrap().1;
        let last = foreground.last().unwrap().1;
        assert!(first < h / 2 && last > h / 2);
        assert!(
            ((first + last) / 2).abs_diff(h / 2) <= 4,
            "block: {first}..{last}"
        );
        let white_text = img.enumerate_pixels().filter(|(_, _, p)| p.0 == WHITE);
        assert!(
            white_text.count() > 100,
            "must contain headline glyphs as well as the pill"
        );
        assert!(img.enumerate_pixels().all(|(x, _, p)| {
            (w * 13 / 100..w * 87 / 100).contains(&x) || (p.0 != WHITE && p.0 != GOLD)
        }));
    }

    #[tokio::test]
    async fn filtered_cover_uses_clip_relative_tracking_time() {
        let dir = tempfile::tempdir().unwrap();
        let ffmpeg = tools::ensure_tool_installed(dir.path(), "ffmpeg")
            .await
            .unwrap();
        let source = dir.path().join("source.mp4");
        tools::run(
            tools::ffmpeg(&ffmpeg)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    "color=black:s=320x160:r=20:d=3,drawbox=x=160:w=160:color=red:t=fill",
                    "-c:v",
                    "libx264",
                ])
                .arg(&source),
            Duration::from_secs(20),
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        let crop = crate::pipeline::cut_crop_filter(&[(0., 0.5, 0.25), (0.5, 2., 0.75)], 90, 160);
        let filter = format!("setpts=PTS-STARTPTS,{crop},setsar=1");
        let cover = dir.path().join("cover.png");
        cover_frame_filtered(
            &ffmpeg,
            &source,
            (1., 2.),
            &["-vf", &filter, "-map", "0:v:0"],
            true,
            &cover,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        let img = image::open(cover).unwrap().to_rgb8();
        assert_eq!(img.dimensions(), (90, 160));
        // The bright right panel is only selected after the 0.5s crop cut.
        let p = img.get_pixel(45, 80);
        assert!(
            p[0] > 200 && p[1] < 30 && p[2] < 30,
            "expected red, got {p:?}"
        );
    }

    #[test]
    fn matching_size_cover_preserves_split_boundary() {
        let (w, h) = (90, 160);
        let split = h / 2;
        let frame = RgbImage::from_fn(w, h, |_, y| {
            if y < split {
                Rgb([210, 35, 35])
            } else {
                Rgb([35, 35, 210])
            }
        });
        // Even an off-center focus must not change a pre-reframed cover's geometry.
        let img = background(&frame, w, h, (0.1, 0.1));
        assert_eq!(img.dimensions(), (w, h));
        assert!(img.enumerate_pixels().all(|(_, y, p)| {
            if y < split {
                p[0] > p[2] + 50
            } else {
                p[2] > p[0] + 50
            }
        }));
    }

    #[test]
    fn renders_all_twenty_nine_hook_templates_distinctly() {
        let dir = tempfile::tempdir().unwrap();
        let cover = dir.path().join("cover.png");
        let (w, h) = (360, 640);
        RgbImage::from_pixel(w, h, Rgb([70, 95, 130]))
            .save(&cover)
            .unwrap();
        let templates = HookTemplate::ALL;
        assert_eq!(templates.len(), 29);
        let hook_text = "Wait Until You See This Twist";
        let verify_dir = std::env::var_os("DARTCLIP_HOOK_VERIFY_DIR").map(PathBuf::from);
        if let Some(ref vd) = verify_dir {
            std::fs::create_dir_all(vd).unwrap();
        }
        let mut rendered_intro = Vec::new();
        let mut rendered_live = Vec::new();
        for (i, tpl) in templates.iter().enumerate() {
            let out = dir.path().join(format!("tpl-{i}.png"));
            let bg_path = dir.path().join(format!("bg-{i}.png"));
            let fg_path = dir.path().join(format!("fg-{i}.png"));
            let live_path = dir.path().join(format!("live-{i}.png"));
            render_hook_layers(
                &cover,
                hook_text,
                w,
                h,
                None,
                dir.path(),
                *tpl,
                &out,
                IntroLayers {
                    background: &bg_path,
                    text: &fg_path,
                },
            )
            .unwrap();
            let img = image::open(&out).unwrap().to_rgb8();
            let bg = image::open(&bg_path).unwrap().to_rgb8();
            let fg = image::open(&fg_path).unwrap().to_rgba8();
            assert_eq!(img.dimensions(), (w, h));
            assert_eq!(bg.dimensions(), (w, h));
            assert_eq!(fg.dimensions(), (w, h));

            // Foreground straight-alpha layer must composite back to the flat poster cleanly.
            let mut max_err = 0u8;
            let mut solid_fg_pixels = 0usize;
            for y in 0..h {
                for x in 0..w {
                    let b = bg.get_pixel(x, y).0;
                    let f = fg.get_pixel(x, y).0;
                    if f[3] == 255 {
                        solid_fg_pixels += 1;
                    }
                    let a = f[3] as f64 / 255.;
                    for k in 0..3 {
                        let comp = byte(b[k] as f64 * (1. - a) + f[k] as f64 * a);
                        max_err = max_err.max(comp.abs_diff(img.get_pixel(x, y)[k]));
                    }
                }
            }
            assert!(
                max_err <= 2,
                "{tpl:?} layer alpha recovery drift max_err={max_err}"
            );
            assert!(
                solid_fg_pixels > 400,
                "{tpl:?} foreground layer lacks solid pixels ({solid_fg_pixels})"
            );

            render_live_banner(hook_text, w, h, dir.path(), *tpl, &live_path).unwrap();
            let live = image::open(&live_path).unwrap().to_rgba8();
            assert_eq!(live.width(), w);
            assert!(live.height() <= (f64::from(h) * 0.13) as u32 + 4);
            assert!(
                live.pixels().filter(|p| p[3] > 200).count() > 200,
                "{tpl:?} live banner has too few opaque pixels"
            );

            if let Some(ref vd) = verify_dir {
                if is_tactile_template(*tpl) {
                    let slug = serde_json::to_value(tpl).unwrap();
                    let slug = slug.as_str().unwrap();
                    let num = i - 8;
                    img.save(vd.join(format!("{num:02}-{slug}-intro.png")))
                        .unwrap();
                    live.save(vd.join(format!("{num:02}-{slug}-live-banner.png")))
                        .unwrap();
                    let mut live_frame = RgbaImage::from_fn(w, h, |x, y| {
                        let ny = y as f64 / h as f64;
                        let scrim = if ny < 0.40 {
                            0.44 * (1. - ny / 0.40)
                        } else {
                            0.12
                        };
                        let base = [
                            byte(38. * (1. - scrim)),
                            byte(44. * (1. - scrim)),
                            byte(58. * (1. - scrim)),
                            255,
                        ];
                        let _ = x;
                        Rgba(base)
                    });
                    imageops::overlay(&mut live_frame, &live, 0, (f64::from(h) * 0.15) as i64);
                    live_frame
                        .save(vd.join(format!("{num:02}-{slug}-live-overlay.png")))
                        .unwrap();
                }
            }

            let accents: &[[u8; 3]] = match tpl {
                HookTemplate::GoldLuxe => &[LUXE_GOLD, LUXE_TEXT],
                HookTemplate::TapeSlam => &[TAPE_FILL, TAPE_EDGE, TAPE_INK],
                HookTemplate::SignalGlitch => &[SIGNAL_RED, SIGNAL_CYAN, SIGNAL_TEXT],
                HookTemplate::MarkerSwipe => &[rgb(0xd9f99d), rgb(0x0b0d0e), rgb(0xfde047)],
                HookTemplate::NoteCard => &[rgb(0xfffdf7), rgb(0xfef3c7), rgb(0xdc2626), rgb(0xf59e0b)],
                HookTemplate::StaggerBlock => &[WHITE, rgb(0xef4444), INK_DARK],
                HookTemplate::PosterStamp => &[WHITE, rgb(0xf43f5e), rgb(0xfda4af)],
                HookTemplate::StickyPad => &[rgb(0xfef08a), rgb(0xfacc15), rgb(0xef4444), INK_DARK],
                HookTemplate::ReplyBubble => &[WHITE, rgb(0xfb7185), rgb(0xfde047), INK_DARK],
                HookTemplate::RetroPopup => &[rgb(0xfafaf9), rgb(0x2563eb), rgb(0xfde047), rgb(0xef4444)],
                HookTemplate::ReceiptTicket => &[rgb(0xfaf9f5), rgb(0xea580c), rgb(0xdc2626)],
                HookTemplate::HazardTag => &[rgb(0xfacc15), rgb(0xef4444), INK_DARK],
                HookTemplate::HeadlinePress => &[rgb(0xf5f4ef), rgb(0xdc2626), INK_DARK],
                HookTemplate::PriceTag => &[rgb(0xfaf8f2), rgb(0xff5500), INK_DARK],
                HookTemplate::SocialPost => &[WHITE, rgb(0x1d9bf0), INK_DARK],
                HookTemplate::TicketStub => &[rgb(0xfff7ed), rgb(0xea580c), rgb(0xfed7aa), INK_DARK],
                HookTemplate::DossierTab => &[rgb(0xf5d799), rgb(0xb91c1c), rgb(0xdc2626), INK_DARK],
                HookTemplate::SearchBar => &[WHITE, rgb(0x10b981), rgb(0x059669), INK_DARK],
                HookTemplate::DmStack => &[WHITE, rgb(0x2563eb), INK_DARK],
                HookTemplate::ParcelLabel => &[WHITE, rgb(0xfacc15), INK_DARK],
                HookTemplate::RedactedDoc => &[rgb(0xf4f3ee), rgb(0xfde047), INK_DARK],
                HookTemplate::CassetteLabel => &[rgb(0xfaf6eb), rgb(0xef4444), rgb(0xf59e0b), rgb(0x0ea5e9)],
                HookTemplate::DropSticker => &[rgb(0x1d4ed8), rgb(0xbef264), WHITE, INK_DARK],
                _ => &[],
            };
            for color in accents {
                assert!(
                    img.pixels().any(|p| p.0 == *color),
                    "{tpl:?} has no {color:?}"
                );
            }
            rendered_intro.push(img.into_raw());
            rendered_live.push((live.dimensions(), live.into_raw()));
        }
        // Every template must produce a visually distinct image in both intro and live_overlay.
        for i in 0..templates.len() {
            for j in (i + 1)..templates.len() {
                assert_ne!(
                    rendered_intro[i], rendered_intro[j],
                    "templates {:?} and {:?} rendered identically in intro_card",
                    templates[i], templates[j]
                );
                assert_ne!(
                    rendered_live[i], rendered_live[j],
                    "templates {:?} and {:?} rendered identically in live_overlay",
                    templates[i], templates[j]
                );
            }
        }
        // Verify square (1:1) and landscape (16:9) aspect ratios also render cleanly.
        for (aw, ah, tpl) in [
            (360, 360, HookTemplate::TicketStub),
            (640, 360, HookTemplate::DropSticker),
        ] {
            let aspect_cover = dir.path().join(format!("cover-{aw}x{ah}.png"));
            let aspect_out = dir.path().join(format!("out-{aw}x{ah}.png"));
            let aspect_live = dir.path().join(format!("live-{aw}x{ah}.png"));
            RgbImage::from_pixel(aw, ah, Rgb([60, 80, 110]))
                .save(&aspect_cover)
                .unwrap();
            render_hook_thumbnail_with_template(
                &aspect_cover,
                hook_text,
                aw,
                ah,
                None,
                dir.path(),
                tpl,
                &aspect_out,
            )
            .unwrap();
            assert_eq!(image::open(&aspect_out).unwrap().to_rgb8().dimensions(), (aw, ah));
            render_live_banner(hook_text, aw, ah, dir.path(), tpl, &aspect_live).unwrap();
            assert_eq!(image::open(&aspect_live).unwrap().width(), aw);
        }
    }
}
