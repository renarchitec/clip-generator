use crate::{
    models::{cut, HookMotion, HookMotionPreset, HookTemplate},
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

fn template_font_spec(template: HookTemplate) -> (&'static str, &'static [u8]) {
    match template {
        HookTemplate::Editorial | HookTemplate::GoldLuxe => {
            ("Montserrat-Bold.ttf", FONT_MONTSERRAT)
        }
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
    if matches!(
        template,
        HookTemplate::Editorial
            | HookTemplate::GoldLuxe
            | HookTemplate::TapeSlam
            | HookTemplate::SignalGlitch
    ) {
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
            HookTemplate::Editorial
            | HookTemplate::GoldLuxe
            | HookTemplate::TapeSlam
            | HookTemplate::SignalGlitch => unreachable!(),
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
    let max_h = (f64::from(height) * 0.13) as u32;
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
pub(crate) fn live_banner_filter(
    input: usize,
    base: &str,
    duration: f64,
    end: f64,
    banner_h: u32,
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
    if motion.is_none() && !exit {
        // A single still frame; overlay repeats it until `enable` turns it off.
        return [
            format!("[{input}:v]format=yuva420p[livehook]"),
            overlay("", "main_h*0.15"),
        ];
    }
    let entrance = HOOK_ENTRANCE_SEC.min(exit_start).max(0.001);
    let m = MotionLayer::new(motion, entrance, exit_start, exit_len, exit);
    // Timed frames only while something changes: through the exit, or just the entrance.
    let window = if exit { end } else { entrance + 1. / 30. };
    // One extra frame on exit so the frame held at t=end is fully faded out.
    let frames = (window * 30.).ceil().max(1.) as u32 + u32::from(exit);
    let y = if m.zoom {
        format!("main_h*0.15+({banner_h}-overlay_h)/2")
    } else {
        "main_h*0.15".into()
    };
    [
        format!(
            "[{input}:v]format=yuva420p,loop=loop={}:size=1:start=0,settb=1/30,setpts=N{}[livehook]",
            frames - 1,
            m.filters
        ),
        overlay(&m.x, &y),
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
            live_banner_filter(1, "[base]", 10., 3.2, 250, HookMotion::default()).join(";");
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
        let full = live_banner_filter(1, "[base]", 10., 10., 250, HookMotion::default()).join(";");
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
                let [layer, overlay] = live_banner_filter(2, "[b]", 10., 3.2, 251, motion);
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
            HookMotion {
                entrance: Zoom,
                exit: Zoom,
            },
        )
        .join(";");
        // Full-clip banner: exit is ignored and only the 0.45s entrance gets timed frames.
        assert!(zoom.contains("loop=loop=14:size=1"));
        assert!(zoom.contains(&format!("(1-0.12*({enter}+0))")));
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
    fn renders_all_nine_hook_templates_distinctly() {
        let dir = tempfile::tempdir().unwrap();
        let cover = dir.path().join("cover.png");
        let (w, h) = (360, 640);
        RgbImage::from_pixel(w, h, Rgb([70, 95, 130]))
            .save(&cover)
            .unwrap();
        let templates = [
            HookTemplate::Editorial,
            HookTemplate::BoldBox,
            HookTemplate::PaperCut,
            HookTemplate::NeonPulse,
            HookTemplate::Breaking,
            HookTemplate::ComicPop,
            HookTemplate::GoldLuxe,
            HookTemplate::TapeSlam,
            HookTemplate::SignalGlitch,
        ];
        let mut rendered = Vec::new();
        for (i, tpl) in templates.iter().enumerate() {
            let out = dir.path().join(format!("tpl-{i}.png"));
            render_hook_thumbnail_with_template(
                &cover,
                "Wait Until You See This Twist",
                w,
                h,
                None,
                dir.path(),
                *tpl,
                &out,
            )
            .unwrap();
            let img = image::open(&out).unwrap().to_rgb8();
            assert_eq!(img.dimensions(), (w, h));
            let accents: &[[u8; 3]] = match tpl {
                HookTemplate::GoldLuxe => &[LUXE_GOLD, LUXE_TEXT],
                HookTemplate::TapeSlam => &[TAPE_FILL, TAPE_EDGE, TAPE_INK],
                HookTemplate::SignalGlitch => &[SIGNAL_RED, SIGNAL_CYAN, SIGNAL_TEXT],
                _ => &[],
            };
            for color in accents {
                assert!(
                    img.pixels().any(|p| p.0 == *color),
                    "{tpl:?} has no {color:?}"
                );
            }
            rendered.push(img.into_raw());
        }
        // Every template must produce a visually distinct image.
        for i in 0..rendered.len() {
            for j in (i + 1)..rendered.len() {
                assert_ne!(
                    rendered[i], rendered[j],
                    "templates {:?} and {:?} rendered identically",
                    templates[i], templates[j]
                );
            }
        }
    }
}
