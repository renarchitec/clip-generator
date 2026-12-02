import shutil
import subprocess
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from clipper import hook_thumbnail as hook, pipeline
from clipper.models import HOOK_TEMPLATES, job_data_from_dict


@pytest.mark.parametrize("width,height", [(1080, 1920), (1080, 1080), (1920, 1080)])
@pytest.mark.parametrize("with_frame,text", [
    (True, '  “Tunggu\n dulu!”  '),
    (False, "Tunggu sampai kamu melihat bagaimana semuanya berubah tepat sebelum kejadian itu"),
])
def test_render_hook_thumbnail(tmp_path, width, height, with_frame, text):
    frame = np.full((180, 320, 3), (190, 125, 70), dtype=np.uint8) if with_frame else None
    png = str(tmp_path / "hook.png")
    assert hook.render_hook_thumbnail(frame, text, width, height, png) == png
    with Image.open(png) as image:
        assert image.format == "PNG"
        assert image.size == (width, height)
        rgb = np.array(image.convert("RGB"))
    gold_y, gold_x = np.where(np.all(rgb == (250, 204, 21), axis=-1))
    assert gold_x.size > 100
    assert np.count_nonzero(np.all(rgb == (255, 255, 255), axis=-1)) > 100
    bottom = int(height * (0.765 if height > width else 0.84 if height == width else 0.85))
    assert height * 0.5 < gold_y.min() < gold_y.max() <= bottom
    assert rgb[height // 4, width // 2].mean() > rgb[-1, width // 2].mean()


@pytest.mark.parametrize("width,height", [(1080, 1920), (1080, 1080)])
@pytest.mark.parametrize("template,colors", [
    ("gold_luxe", [(224, 195, 106), (246, 230, 180)]),
    ("tape_slam", [(243, 234, 215), (215, 204, 180), (20, 20, 20)]),
    ("signal_glitch", [(255, 45, 45), (46, 200, 255), (244, 247, 251)]),
])
def test_render_hook_cards(tmp_path, width, height, template, colors):
    text = "Wait Until You See This Twist"
    png = str(tmp_path / f"{template}.png")
    editorial = str(tmp_path / "editorial.png")
    assert hook.render_hook_thumbnail(None, text, width, height, png, template=template) == png
    hook.render_hook_thumbnail(None, text, width, height, editorial)
    with Image.open(png) as image, Image.open(editorial) as default:
        assert image.format == "PNG"
        assert image.size == (width, height)
        rgb = np.array(image.convert("RGB"))
        assert not np.array_equal(rgb, np.array(default.convert("RGB")))
    for color in colors:
        assert np.count_nonzero(np.all(rgb == color, axis=-1)) > 100


def test_hook_template_job_payload():
    payload = {"jobId": "job-hook", "url": "https://youtube.com/watch?v=dummy"}
    for template in HOOK_TEMPLATES:
        for key in ("hookTemplate", "hook_template"):
            job = job_data_from_dict({**payload, key: template})
            assert job.hook_template == template
            assert job.to_dict()["hookTemplate"] == template
    for value in (None, True, "unknown"):
        assert job_data_from_dict({**payload, "hookTemplate": value}).hook_template == "editorial"
    assert job_data_from_dict(payload).hook_template == "editorial"


def test_extract_cover_frame_ranks_candidates_and_releases(monkeypatch):
    dark = np.full((12, 12, 3), 10, dtype=np.uint8)
    bright = np.full((12, 12, 3), 127, dtype=np.uint8)
    sharp = (np.indices((12, 12)).sum(axis=0) % 2 * 255).astype(np.uint8)
    sharp = np.repeat(sharp[..., None], 3, axis=2)
    positions = []
    released = []

    class Capture:
        frames = iter([dark, bright, sharp])

        def isOpened(self):
            return True

        def set(self, prop, ms):
            assert prop == hook.cv2.CAP_PROP_POS_MSEC
            positions.append(ms)

        def read(self):
            return True, next(self.frames)

        def release(self):
            released.append(True)

    monkeypatch.setattr(hook.cv2, "VideoCapture", lambda path: Capture())
    assert hook.extract_cover_frame("src.mp4", 2, 2.8) is sharp
    assert positions == pytest.approx([2250, 2700, 2280])
    assert released == [True]


@pytest.mark.parametrize("has_audio", [True, False])
def test_hook_intro_command(has_audio):
    meta = {"width": 360, "height": 640, "fps": 30.0, "duration": 1.5, "has_audio": has_audio}
    cmd = hook._hook_intro_command("clip.mp4", "cover.png", "out.tmp", meta, 0.9)
    graph = cmd[cmd.index("-filter_complex") + 1]
    assert cmd[cmd.index("-i"):][:4] == ["-i", "cover.png", "-i", "clip.mp4"]
    assert cmd[-3:] == ["-f", "mp4", "out.tmp"]
    assert "zoompan=z='1.06-0.06*(1-pow(1-on/27,2))'" in graph
    assert "d=27:s=360x640:fps=30.000" in graph
    assert "[iv][ia][cv][ca]concat=n=2:v=1:a=1[v][a]" in graph
    assert "[2:a:0]aresample=44100" in graph
    assert "apad=whole_dur=0.900,atrim=end=0.900" in graph
    assert cmd.count("anullsrc=r=44100:cl=stereo") == (1 if has_audio else 2)
    assert ("afade=t=in:st=0:d=0.04" in graph) is has_audio
    assert ("[1:a:0]" if has_audio else "[3:a:0]") in graph


def test_hook_intro_motion_replaces_legacy_zoompan():
    meta = {"width": 360, "height": 640, "fps": 30.0, "duration": 1.5, "has_audio": True}
    legacy = hook._hook_intro_command("clip.mp4", "cover.png", "out.tmp", meta, 0.9, ("none", "none"))
    moved = hook._hook_intro_command("clip.mp4", "cover.png", "out.tmp", meta, 0.9, ("fade", "zoom"))
    legacy_graph = legacy[legacy.index("-filter_complex") + 1]
    moved_graph = moved[moved.index("-filter_complex") + 1]
    assert "zoompan=z='1.06-0.06*(1-pow(1-on/27,2))'" in legacy_graph
    assert "1.06-0.06" not in moved_graph
    assert "1+0.08*(0+max(0,(on/30.000-0.64)/0.26))" in moved_graph
    assert "1-1*max(0,1-T/0.26)-0.18*max(0,(T-0.64)/0.26)" in moved_graph
    assert "[iv][ia][cv][ca]concat=n=2:v=1:a=1[v][a]" in moved_graph


def test_prepend_hook_intro_preserves_original_on_error(tmp_path, monkeypatch):
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"original")
    temp = tmp_path / "clip.mp4.hook.tmp"
    monkeypatch.setattr(pipeline, "_probe_media", lambda path: {
        "width": 360, "height": 640, "fps": 30.0, "duration": 1.5, "has_audio": True,
    })

    def fail(command, timeout):
        assert command[-1] == str(temp)
        temp.write_bytes(b"partial")
        raise RuntimeError("ffmpeg failed")

    monkeypatch.setattr(pipeline, "_run", fail)
    assert hook.prepend_hook_intro(str(clip), "cover.png") is False
    assert clip.read_bytes() == b"original"
    assert not temp.exists()


def test_hook_preview_is_retained_for_clip_thumbnail(tmp_path, monkeypatch):
    job = pipeline.JobData(
        job_id="job-hook-preview", url="https://youtube.com/watch?v=dummy",
        mode="auto", hook_banner=True, hook_motion=("fade", "zoom"), hook_template="signal_glitch",
    )
    moment = pipeline.llm.Moment(start=1, end=5, title="Hook", hook_text="Lihat ini")
    clip = tmp_path / "clip-01.mp4"
    clip.write_bytes(b"clip")
    preview = clip.with_name(clip.name + ".hook.png")
    monkeypatch.setattr(pipeline, "extract_cover_frame", lambda *args: np.zeros((8, 8, 3), dtype=np.uint8))

    def render_preview(frame, text, width, height, path, *, template):
        assert text == "Lihat ini"
        assert template == "signal_glitch"
        assert not preview.exists()
        Path(path).write_bytes(b"png")

    def skip_intro(clip_path, image_path, duration_sec=0.9, timeout=180, motion=("none", "none")):
        assert clip_path == str(clip)
        assert image_path == str(preview)
        assert preview.read_bytes() == b"png"
        assert motion == ("fade", "zoom")
        assert duration_sec == 0.9 and timeout
        return False

    monkeypatch.setattr(pipeline, "render_hook_thumbnail", render_preview)
    monkeypatch.setattr(pipeline, "prepend_hook_intro", skip_intro)
    pipeline._apply_hook_intro_for_job(job, "source.mp4", moment, str(tmp_path), clip.name)

    assert preview.read_bytes() == b"png"
    assert clip.read_bytes() == b"clip"
    assert set(tmp_path.iterdir()) == {clip, preview}


@pytest.mark.parametrize("hook_banner,title", [(False, "Hook"), (True, ""), (True, "Title fallback")])
def test_unavailable_hook_preview_leaves_only_the_video(tmp_path, monkeypatch, hook_banner, title):
    job = pipeline.JobData(
        job_id="job-hook-preview", url="https://youtube.com/watch?v=dummy",
        mode="auto", hook_banner=hook_banner,
    )
    moment = pipeline.llm.Moment(start=1, end=5, title=title, hook_text="  ")
    clip = tmp_path / "clip-01.mp4"
    clip.write_bytes(b"clip")
    clip.with_name(clip.name + ".hook.png").write_bytes(b"stale")
    monkeypatch.setattr(pipeline, "extract_cover_frame", lambda *args: None)
    renders = []

    def fail_render(frame, text, width, height, path, *, template):
        renders.append(text)
        Path(path).write_bytes(b"partial")
        raise RuntimeError("render failed")

    monkeypatch.setattr(pipeline, "render_hook_thumbnail", fail_render)
    pipeline._apply_hook_intro_for_job(job, "source.mp4", moment, str(tmp_path), clip.name)

    assert renders == ([title] if hook_banner and title else [])
    assert list(tmp_path.iterdir()) == [clip]
    assert clip.read_bytes() == b"clip"


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="FFmpeg is required")
@pytest.mark.parametrize("has_audio", [True, False])
def test_prepend_hook_intro_smoke(tmp_path, has_audio):
    clip = str(tmp_path / "clip.mp4")
    cover = str(tmp_path / "cover.png")
    subprocess.run([
        "ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=360x640:r=30",
        *(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100"] if has_audio else []),
        "-t", "1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip,
    ], check=True, timeout=30)
    before = pipeline._probe_media(clip)
    assert before["has_audio"] is has_audio
    frame = hook.extract_cover_frame(clip, 0, before["duration"])
    assert frame is not None
    hook.render_hook_thumbnail(frame, "Jangan lewatkan ini!", 360, 640, cover)
    assert hook.prepend_hook_intro(clip, cover, timeout=30)
    after = pipeline._probe_media(clip)
    assert after["duration"] >= 2.2
    assert after["duration"] - before["duration"] == pytest.approx(0.9, abs=0.1)
    assert (after["width"], after["height"]) == (360, 640)
    assert after["has_audio"] is True
    assert not (tmp_path / "clip.mp4.hook.tmp").exists()


def _rgb(path):
    with Image.open(path) as image:
        return np.array(image.convert("RGB"))


def _write_clip(path):
    subprocess.run([
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", "color=c=black:s=200x200:r=30:d=0.4",
        "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
        "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(path),
    ], check=True, timeout=30)


def _frame(video, index, dest):
    subprocess.run([
        "ffmpeg", "-y", "-v", "error", "-i", str(video),
        "-vf", f"select=eq(n\\,{index})", "-frames:v", "1", str(dest),
    ], check=True, timeout=30)
    return _rgb(dest)


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="FFmpeg is required")
def test_exported_intro_frames_follow_the_selected_pair(tmp_path):
    """Sample the 0.9s intro near 0, 260, 450, 640 and 890ms."""
    marks = (0, 8, 14, 19, 26)  # 0, 267, 467, 633, 867ms at 30fps

    def render(name, image, motion):
        clip = tmp_path / f"{name}.mp4"
        cover = tmp_path / f"{name}.png"
        image.save(cover)
        _write_clip(clip)
        assert hook.prepend_hook_intro(str(clip), str(cover), motion=motion, timeout=30)
        return [_frame(clip, index, tmp_path / f"{name}-{index}.png") for index in marks]

    red = Image.new("RGB", (200, 200), (255, 0, 0))
    bordered = red.copy()
    pixels = bordered.load()
    for x in range(200):
        for y in range(5):
            pixels[x, y] = pixels[x, 199 - y] = pixels[y, x] = pixels[199 - y, x] = (0, 255, 0)

    fade = render("fade", red, ("fade", "fade"))
    zoom = render("zoom", bordered, ("zoom", "none"))
    slide = render("slide", red, ("slide", "slide"))
    still = render("none", bordered, ("none", "none"))
    def red_of(frame):
        return float(frame[100, 100, 0])

    assert red_of(fade[0]) < 20
    assert red_of(fade[1]) > 220
    assert red_of(fade[2]) > 220
    assert red_of(fade[3]) > 220
    assert red_of(fade[4]) < 50

    assert zoom[0][0, 0, 1] < 40
    assert zoom[1][0, 0, 1] > 200
    assert zoom[2][0, 0, 1] > 200
    assert zoom[4][0, 0, 1] > 200
    assert zoom[0][100, 100, 0] < 230  # 1.08 scale is also 82% opaque

    assert slide[0][0, 100, 0] < 20
    assert slide[0][40, 100, 0] > 180
    assert slide[1][0, 100, 0] > 220
    assert slide[3][-1, 100, 0] > 220
    assert slide[4][-1, 100, 0] < 30
    assert slide[4][0, 100, 0] > 180

    # Legacy zoompan starts cropped (bottom border is interior red) and eases out to the green edge.
    assert still[0][-1, 100, 0] > 200 and still[0][-1, 100, 1] < 40
    assert still[4][-1, 100, 1] > 200
