"""FEAT-017: caption Douyin làm nguồn sub, `run --captions`, prompt dịch đủ ý (không cần video/model): python test_douyin.py"""
import json
import tempfile
from pathlib import Path
from types import SimpleNamespace

import main
import video as vid
from translate import system_prompt

META = {"width": 720, "height": 1280, "fps": 30.0, "duration": 10.0, "softsub": False}


def _job(tmp, captions=None):
    cfg = {"work_dir": Path(tmp), "extract": {"fps": 4, "roi": "auto"}, "ocr": {}}
    v = Path(tmp) / "douyin_1.mp4"
    v.write_bytes(b"")
    job = main.Job(v, cfg)
    if captions is not None:
        p = Path(tmp) / "douyin_1.captions.json"
        p.write_text(json.dumps(captions, ensure_ascii=False), encoding="utf-8")
        job.state["captions"] = str(p)
    return job


def _patch(ocr_segments, softsub=False):
    main.vid.probe = lambda v: dict(META, softsub=softsub)
    main.resolve_roi = lambda job, meta, roi: [[0, 0, 720, 1280]]
    main.ocr_video = lambda *a, **k: [dict(s) for s in ocr_segments]
    main.vid.extract_softsub = lambda v, out: [{"index": 1, "start": 0.5, "end": 1.0, "text": "软字幕", "bbox": None}]


def test_load_captions_sorts_and_drops_empty():
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "c.json"
        p.write_text(json.dumps([{"start": 3, "end": 4, "text": "二"}, {"start": 1, "end": 2, "text": " 一 "},
                                 {"start": 5, "end": 6, "text": ""}, {"start": 7, "end": 7, "text": "零长"}]), encoding="utf-8")
        segs = vid.load_captions(p)
        assert [(s["index"], s["text"], s["start"], s["end"], s["bbox"]) for s in segs] == [(1, "一", 1, 2, None), (2, "二", 3, 4, None)], segs


def test_extract_uses_captions_when_no_hardsub():
    with tempfile.TemporaryDirectory() as tmp:
        _patch([])
        job = _job(tmp, [{"start": 1, "end": 2, "text": "你好"}])
        main.step_extract(job)
        segs = job.segments()
        assert [s["text"] for s in segs] == ["你好"] and segs[0]["bbox"] is None, segs   # không bbox → render không vẽ ô che


def test_extract_prefers_hardsub_over_captions():
    with tempfile.TemporaryDirectory() as tmp:
        _patch([{"start": 0, "end": 1, "text": "硬字幕", "bbox": [0, 1000, 720, 60]}])
        job = _job(tmp, [{"start": 1, "end": 2, "text": "你好"}])
        main.step_extract(job)
        assert [s["text"] for s in job.segments()] == ["硬字幕"]


def test_extract_prefers_softsub_over_captions():
    with tempfile.TemporaryDirectory() as tmp:
        _patch([], softsub=True)
        job = _job(tmp, [{"start": 1, "end": 2, "text": "你好"}])
        main.step_extract(job)
        assert [s["text"] for s in job.segments()] == ["软字幕"]


def test_extract_without_captions_unchanged():
    with tempfile.TemporaryDirectory() as tmp:
        _patch([])
        job = _job(tmp)
        main.step_extract(job)
        assert job.segments() == []


def test_run_without_any_sub_returns_no_sub_and_skips_translate():
    with tempfile.TemporaryDirectory() as tmp:
        _patch([])
        job = _job(tmp)
        called = []
        main.run_all = lambda *a, **k: called.append(1)
        try:
            code = main.run_cmd(job, SimpleNamespace(captions=None, roi=None, fps=None, mode="auto"))
        finally:
            main.run_all = ORIG_RUN_ALL
        assert code == main.NO_SUB and not called


def test_run_saves_captions_path_for_extract():
    with tempfile.TemporaryDirectory() as tmp:
        _patch([])
        job = _job(tmp)
        cap = Path(tmp) / "x.captions.json"
        cap.write_text(json.dumps([{"start": 1, "end": 2, "text": "你好"}]), encoding="utf-8")
        called = []
        main.run_all = lambda *a, **k: called.append(1)
        try:
            code = main.run_cmd(job, SimpleNamespace(captions=str(cap), roi=None, fps=None, mode="auto"))
        finally:
            main.run_all = ORIG_RUN_ALL
        assert code is None and called and job.state["captions"] == str(cap.resolve())


def test_prompt_asks_full_translation_not_summary():
    p = system_prompt("tiếng Việt")
    assert "ngắn gọn" not in p and "không tóm tắt" in p and "đủ ý" in p, p
    assert "không bỏ dòng" in p   # vẫn giữ yêu cầu đúng index


ORIG_RUN_ALL = main.run_all
ORIG = (main.vid.probe, main.resolve_roi, main.ocr_video, main.vid.extract_softsub)

if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            try:
                fn()
            finally:
                main.vid.probe, main.resolve_roi, main.ocr_video, main.vid.extract_softsub = ORIG
            print("OK", name)
