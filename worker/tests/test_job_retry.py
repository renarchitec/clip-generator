import asyncio
import json
from dataclasses import replace

from clipper import llm, pipeline
from clipper.models import ClipResult, JobParams, job_data_from_dict
from clipper.subtitles import Cue


BASE = {"jobId": "retry-job", "url": "https://example.com/video", "clipFilePrefix": "run-2-"}


def test_retry_payload_preserves_manual_slots_and_automatic_source_windows():
    payload = {
        **BASE,
        "mode": "manual",
        "ranges": [{"start": 60, "end": 90}, {"start": 0, "end": 30}],
        "manualRangeSlots": [4, 2],
    }
    job = job_data_from_dict(payload)
    assert job.manual_range_slots == [4, 2]
    assert job.to_dict()["manualRangeSlots"] == [4, 2]
    assert job.to_dict()["clipFilePrefix"] == "run-2-"
    assert job_data_from_dict(job.to_dict()) == job

    windows = [{"start": 30, "end": 60}]
    automatic = job_data_from_dict({**BASE, "excludedMoments": windows})
    assert automatic.excluded_moments == [(30, 60)]
    assert automatic.to_dict()["excludedMoments"] == windows
    assert job_data_from_dict(automatic.to_dict()) == automatic


def test_manual_retry_keeps_slots_when_rendering_in_source_order(monkeypatch, tmp_path):
    job = job_data_from_dict({
        **BASE,
        "mode": "manual",
        "ranges": [{"start": 60, "end": 90}, {"start": 0, "end": 30}],
        "manualRangeSlots": [4, 2],
    })

    async def fake_download(*args):
        return str(tmp_path / "section.mp4"), 0.0

    def fake_render(job, moment, subs, source, filename, outdir, offset):
        return ClipResult(moment.title, moment.start, moment.end, filename)

    monkeypatch.setattr(pipeline, "_download_one_section", fake_download)
    monkeypatch.setattr(pipeline, "_render_clip_sync", fake_render)

    async def run():
        moments = await pipeline.select(job, [])
        return await pipeline.render_manual(job, moments, [], str(tmp_path), str(tmp_path))

    assert [(clip.start, clip.file) for clip in asyncio.run(run())] == [
        (0, "run-2-clip-02.mp4"), (60, "run-2-clip-04.mp4"),
    ]


def test_auto_retry_excludes_rendered_windows_before_ranking_and_after_snap(monkeypatch):
    cues = [Cue(index, index + 3, "kata " * 8) for index in range(0, 150, 3)]
    items = [
        {"start": 0, "end": 30, "viralScore": 100},
        {"start": 30, "end": 60, "viralScore": 90},
        {"start": 90, "end": 120, "viralScore": 80},
    ]

    def complete(base_url, api_key, model, prompt, temperature, has_brief=False):
        assert "0.00–30.00" in prompt
        return json.dumps(items)

    def snap(cues, moments, params):
        assert [moment.start for moment in moments] == [30, 90]
        return [replace(moments[0], start=29), moments[1]]

    monkeypatch.setattr(llm, "_complete", complete)
    monkeypatch.setattr(llm, "_snap_moments", snap)
    env = {"LLM_BASE_URL": "http://x", "LLM_API_KEY": "k", "LLM_MODEL": "m", "LLM_REFINE": "0"}
    moments = llm.select_moments(cues, JobParams(clip_count=1, target_duration_sec=30),
                                 env, excluded=[(0, 30)])
    assert [(moment.start, moment.end) for moment in moments] == [(90, 120)]
