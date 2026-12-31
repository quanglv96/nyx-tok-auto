"""Thay phụ đề tiếng Trung bằng phụ đề đã dịch.

  python main.py extract video.mp4 [--roi x,y,w,h | --roi auto] [--fps 4]
  python main.py translate video.mp4 [--mode auto|manual]
  python main.py render video.mp4 [--no-cover]
  python main.py dub video.mp4            # lồng tiếng Việt (VieNeu-TTS, dự phòng edge-tts) vào output.mp4
  python main.py say "câu thử" --out a.wav  # nghe thử giọng đọc theo mục dub (ghi đè bằng --dub-json '{...}')
  python main.py run video.mp4 [--captions c.json] [--no-dub] [--style vlog|product]  # tất cả các bước, resume chỗ đã xong (không có sub: thoát mã 3)
  python main.py run video.mp4 --precheck # chấm điểm trước khi dịch, chỉ che dải phụ đề (FLAG: thoát mã 4, SKIP: mã 5)
  python main.py cover video.mp4          # chỉ che sub cũ, không chèn sub mới → nosub.mp4 (không có sub: thoát mã 3)
  python main.py watch D:\\crawl\\downloads
  python main.py debug video.mp4 [-n 6]   # ảnh preview ROI + bbox
"""
import argparse
import json
import logging
import math
import os
import sys
import time
import traceback
from pathlib import Path

import yaml
from tqdm import tqdm

import ocr as ocrmod
import precheck as pre
import render as rendermod
import translate as tr
import video as vid

HERE = Path(__file__).parent
log = logging.getLogger("subswap")


NO_SUB = 3  # mã thoát của `cover` khi video không có sub
PRECHECK_EXIT = {"FLAG": 4, "SKIP": 5}  # mã thoát của `run --precheck` khi video không đạt
PRECHECK_TEXT = {"PASS": "đạt", "FLAG": "cần người xem lại", "SKIP": "loại"}


class Waiting(Exception):
    """Pipeline dừng chờ người dịch trả translated.txt."""


def load_config(path):
    cfg = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    cfg["work_dir"] = (HERE / cfg["work_dir"]).resolve()
    cfg["log_file"] = (HERE / cfg["log_file"]).resolve()
    return cfg


def setup_logging(log_file):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    log_file.parent.mkdir(parents=True, exist_ok=True)
    # force: chạy nhiều lượt trong `serve` thì thay handler lượt trước → log vào đúng subswap.log của lượt này
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s",
                        handlers=[logging.FileHandler(log_file, encoding="utf-8"), logging.StreamHandler()], force=True)
    logging.getLogger("ppocr").setLevel(logging.WARNING)


class Job:
    """Thư mục làm việc + state.json của 1 video."""

    def __init__(self, video, cfg):
        self.video = Path(video).resolve()
        self.cfg = cfg
        self.dir = cfg["work_dir"] / self.video.stem
        self.dir.mkdir(parents=True, exist_ok=True)
        self.state_path = self.dir / "state.json"
        self.state = json.loads(self.state_path.read_text(encoding="utf-8")) if self.state_path.exists() else {"done": []}

    def save(self):
        self.state["video"] = str(self.video)
        self.state_path.write_text(json.dumps(self.state, ensure_ascii=False, indent=2), encoding="utf-8")

    def done(self, step):
        return step in self.state["done"]

    def mark(self, step, **info):
        if step not in self.state["done"]:
            self.state["done"].append(step)
        self.state.update(info)
        self.save()

    def reset_from(self, step):
        order = ["extract", "translate", "render", "dub"]
        self.state["done"] = [s for s in self.state["done"] if order.index(s) < order.index(step)]
        self.save()

    @property
    def segments_path(self):
        return self.dir / "segments.json"

    def segments(self):
        return json.loads(self.segments_path.read_text(encoding="utf-8"))["segments"]


# ---------- Bước 0–3 ----------

def step_extract(job, roi_arg=None, fps=None, smart_mask=False, samples=None):
    """smart_mask: chỉ tìm phụ đề ở dải tự dò từ samples (BUG-013) và lọc ô chữ (FEAT-033 BR-3, BR-4), bỏ qua roi_arg."""
    ec, oc = job.cfg["extract"], job.cfg["ocr"]
    meta = vid.probe(job.video)
    log.info("[%s] %dx%d, %.1fs, softsub=%s", job.video.name, meta["width"], meta["height"], meta["duration"], meta["softsub"])

    if meta["softsub"]:
        segs = vid.extract_softsub(job.video, job.dir / "source.srt")
        roi = job.state["band"] = None
    else:
        fps = fps or ec["fps"]
        if smart_mask:
            job.state["band"] = subtitle_band(job, meta, samples)
            roi = [mask_roi(meta, band_cfg(job))]
        else:
            roi = resolve_roi(job, meta, roi_arg if roi_arg is not None else ec["roi"])
        segs = []
        for i, r in enumerate(roi):  # mỗi dải (tiêu đề, sub thoại...) là 1 track sub riêng, chạy song song theo thời gian
            segs += ocr_video(job, meta, r, fps, ec, oc, f"_{i}" if len(roi) > 1 else "", smart_mask)
        segs.sort(key=lambda s: (s["start"], s["bbox"][1] if s["bbox"] else 0))
        for i, s in enumerate(segs, 1):
            s["index"] = i
        # BR-11: sub mềm > hardsub OCR > caption Douyin (dòng không có bbox → render không vẽ ô che)
        if not segs and job.state.get("captions"):
            segs = caption_segments(job, meta, fps, smart_mask)
            roi = None

    job.segments_path.write_text(json.dumps({"video": job.video.name, "segments": segs}, ensure_ascii=False, indent=1), encoding="utf-8")
    tr.write_to_translate(segs, job.dir / "to_translate.txt")
    job.mark("extract", meta=meta, roi=roi, placed=True)
    log.info("[%s] %d đoạn sub → %s", job.video.name, len(segs), job.dir / "to_translate.txt")


def caption_segments(job, meta, fps, smart_mask):
    """→ caption Douyin; smart_mask: mới OCR dải phía dưới → tìm sub trên cả khung để che (FEAT-051)."""
    segs = vid.load_captions(job.state["captions"])
    log.info("[%s] không thấy hardsub → dùng caption Douyin (%d dòng)", job.video.name, len(segs))
    if not smart_mask:
        return segs
    ec, oc = job.cfg["extract"], job.cfg["ocr"]
    seen = []
    for i, r in enumerate(auto_roi(job, meta)):
        seen += ocr_video(job, meta, r, fps, ec, oc, f"_full{i}")
    segs = vid.place_captions(segs, seen, oc["similarity"], job.cfg["dub"].get("skip_longer_than", 10))
    log.info("[%s] che sub trên hình cho %d/%d dòng caption", job.video.name, sum(1 for s in segs if s["bbox"]), len(segs))
    return segs


def subtitle_band(job, meta, samples):
    """samples: kết quả sample_text, None thì tự lấy → [đỉnh, đáy] dải phụ đề theo tỷ lệ chiều cao;
    không dò được → None (BUG-013)."""
    if samples is None:
        samples = sample_text(job, meta)
    pc, W, H = job.cfg["precheck"], meta["width"], meta["height"]
    big = [[line for line in lines if line[2][3] >= pc["min_char_height"] * H - pre.EPS] for lines in samples]
    moving = pre.drop_static(big, job.cfg["dub"].get("skip_longer_than", 10) / pc["sample_seconds"])
    boxes = [[b for _, _, b in lines] for lines in moving]
    bands = [(y, y + h) for _, y, _, h in vid.detect_roi(boxes, W, H)]
    if not bands:
        return None
    # dải có chữ ở nhiều frame nhất; bằng nhau thì lấy dải thấp hơn
    top, bottom = max(bands, key=lambda r: (sum(any(r[0] <= pre.center_y(b) <= r[1] for b in f) for f in boxes), r[0]))
    return [top / H, bottom / H]


def band_cfg(job):
    """→ bản sao mục precheck với dải phụ đề riêng của video (không sửa job.cfg: `serve` dùng chung cho nhiều video)."""
    pc = job.cfg["precheck"]
    top, bottom = job.state.get("band") or (pc["mask_top"], pc["mask_bottom"])
    return {**pc, "mask_top": top, "mask_bottom": bottom}


def mask_roi(meta, pc):
    """→ ROI [x,y,w,h] số chẵn: dải phụ đề nới thêm roi_pad mỗi phía, không vượt khung hình."""
    W, H = meta["width"], meta["height"]
    y = max(int((pc["mask_top"] - pc["roi_pad"]) * H), 0) // 2 * 2
    h = min(int((pc["mask_bottom"] + pc["roi_pad"]) * H), H) - y
    return [0, y, W - W % 2, h - h % 2]


_OCR = None


def get_ocr(cfg):
    global _OCR
    if _OCR is None:
        log.info("Khởi tạo PaddleOCR...")
        _OCR = ocrmod.Ocr(cfg["ocr"]["use_gpu"], cfg["ocr"]["model"])
    return _OCR


def resolve_roi(job, meta, roi):
    """→ list ROI [x,y,w,h]. Nhập tay: "x,y,w,h" hoặc nhiều vùng "x,y,w,h;x,y,w,h"."""
    W, H = meta["width"], meta["height"]
    if roi == "auto":
        # frame mẫu không thấy chữ Hán → chưa chắc không có sub: OCR cả khung, toàn bộ video rồi mới kết luận
        return auto_roi(job, meta) or [[0, 0, W - W % 2, H - H % 2]]
    if not roi:
        return [vid.default_roi(W, H, job.cfg["extract"]["roi_bottom_ratio"])]
    if isinstance(roi, str):
        roi = [[int(v) for v in r.split(",")] for r in roi.split(";")]
    elif isinstance(roi[0], int):
        roi = [roi]
    out = []
    for x, y, w, h in roi:
        if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > W or y + h > H:
            raise SystemExit(f"ROI {[x, y, w, h]} nằm ngoài khung {W}x{H}")
        out.append([x, y, w - w % 2, h - h % 2])
    return out


ROI_SAMPLE_SIDE = 960  # cạnh dài frame mẫu khi dò ROI (D-4, D-5)


def sample_size(W, H, side=ROI_SAMPLE_SIDE):
    """→ (w, h) chẵn đã thu nhỏ để cạnh dài ≤ side, hoặc None nếu video đã đủ nhỏ (không phóng to)."""
    f = side / max(W, H)
    if f >= 1:
        return None
    return max(2, round(W * f / 2) * 2), max(2, round(H * f / 2) * 2)


def auto_roi(job, meta):
    import cv2
    ocr = get_ocr(job.cfg)
    t0 = time.monotonic()  # sau get_ocr: không tính thời gian khởi tạo PaddleOCR (BR-8)
    oc = job.cfg["ocr"]
    W, H = meta["width"], meta["height"]
    size = sample_size(W, H)
    sx, sy = (W / size[0], H / size[1]) if size else (1, 1)
    frames = vid.sample_full_frames(job.video, job.dir / "roi_samples", job.cfg["extract"]["auto_roi_samples"],
                                    meta["duration"], size)
    boxes = [[[round(b[0] * sx), round(b[1] * sy), round(b[2] * sx), round(b[3] * sy)]
              for _, _, b in ocrmod.keep_han(ocr.read(cv2.imread(str(f))), oc["min_confidence"])]
             for f in tqdm(frames, desc="Dò ROI", unit="frame")]
    roi = vid.detect_roi(boxes, W, H)
    log.info("ROI tự dò: %s (%d box chữ Hán, %.1fs)", roi, sum(map(len, boxes)), time.monotonic() - t0)
    return roi


def ocr_video(job, meta, roi, fps, ec, oc, tag="", smart_mask=False):
    import cv2
    import numpy as np
    with tqdm(total=round(meta["duration"], 1), desc="Cắt frame", unit="s") as bar:
        files = vid.extract_frames(job.video, job.dir / f"frames{tag}", fps, roi, meta["duration"], bar)
    ocr = get_ocr(job.cfg)
    read = ocr.read_angled if smart_mask else ocr.read
    frame_lines, prev_small, prev_lines, skipped = [], None, [], 0
    for f in tqdm(files, desc="OCR", unit="frame"):
        img = cv2.imread(str(f))
        small = cv2.resize(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), (160, max(int(160 * img.shape[0] / img.shape[1]), 8))).astype(np.int16)
        if prev_small is not None and np.abs(small - prev_small).mean() < ec["dedup_diff"]:
            lines = prev_lines
            skipped += 1
        else:
            lines = ocrmod.keep_han(read(ocrmod.preprocess(img, ec["preprocess"])), oc["min_confidence"])
            # tọa độ crop → tọa độ khung gốc
            lines = [(t, c, [b[0] + roi[0], b[1] + roi[1], b[2], b[3]], *angle) for t, c, b, *angle in lines]
        prev_small, prev_lines = small, lines
        frame_lines.append(lines)
    if smart_mask:
        pc, H = band_cfg(job), meta["height"]
        # xét trôi dọc trước: ô bị lọc khỏi dải ở vài frame sẽ làm đứt chuỗi theo dõi
        steady = pre.drop_drifting(frame_lines, H, pc, oc["similarity"])
        total, left = sum(map(len, frame_lines)), sum(map(len, steady))
        frame_lines = [pre.in_mask_band(f, H, pc) for f in steady]
        kept = sum(map(len, frame_lines))
        log.info("Dải phụ đề %.0f%%–%.0f%%: giữ %d dòng chữ, bỏ %d dòng trôi dọc, %d dòng ngoài dải, nghiêng hoặc nhỏ",
                 pc["mask_top"] * 100, pc["mask_bottom"] * 100, kept, total - left, left - kept)
    frames = [ocrmod.frame_entry(i / fps, lines) for i, lines in enumerate(frame_lines)]
    log.info("OCR %d frame vùng %s, bỏ qua %d frame trùng", len(files), roi, skipped)
    (job.dir / f"ocr_frames{tag}.json").write_text(json.dumps(frames, ensure_ascii=False), encoding="utf-8")
    return ocrmod.build_segments(frames, fps, oc["similarity"], oc["max_gap_frames"], oc["min_duration"], oc["min_height_ratio"])


# ---------- Chấm điểm video (FEAT-033) ----------

def sample_text(job, meta):
    """→ [[(chữ Hán, độ tin, ô)] mỗi frame mẫu toàn khung], toạ độ khung gốc."""
    import cv2
    ocr = get_ocr(job.cfg)
    W, H = meta["width"], meta["height"]
    size = sample_size(W, H)
    sx, sy = (W / size[0], H / size[1]) if size else (1, 1)
    n = math.ceil(meta["duration"] / job.cfg["precheck"]["sample_seconds"])
    files = vid.sample_full_frames(job.video, job.dir / "precheck_samples", n, meta["duration"], size)
    return [[(t, c, [b[0] * sx, b[1] * sy, b[2] * sx, b[3] * sy])
             for t, c, b in ocrmod.keep_han(ocr.read(cv2.imread(str(f))), job.cfg["ocr"]["min_confidence"])]
            for f in tqdm(files, desc="Kiểm chữ", unit="frame")]


def low_coverage(job):
    """→ lý do loại khi các câu sẽ được đọc phủ quá ít thời lượng (BUG-013); đạt thì None."""
    import dub as dubmod
    duration, need = job.state["meta"]["duration"], job.cfg["precheck"]["min_coverage"]
    spoken = [s for s, _, _ in dubmod.plan(job.segments(), duration, job.cfg["dub"].get("skip_longer_than", 10))]
    if not spoken:
        return "không tìm thấy phụ đề để dịch"
    share = 1 - pre.speech_stats(spoken, duration)[1]
    return f"câu dịch chỉ phủ {share:.1%} thời lượng video, tối thiểu {need:.0%}" if share < need - pre.EPS else None


def step_precheck(job, fps=None):
    """Kiểm video, trích phụ đề, chấm điểm → "PASS" | "FLAG" | "SKIP"; lưu state.json mục precheck."""
    pc = job.cfg["precheck"]
    meta = vid.probe(job.video)
    reasons = pre.hard_gate(meta, pc)
    if reasons:
        return save_precheck(job, "SKIP", reasons)
    W, H = meta["width"], meta["height"]
    samples = sample_text(job, meta)
    boxes = [[b for _, _, b in lines] for lines in samples]
    dense = pre.dense_text_share(boxes, W, H, pc)
    if dense >= pc["dense_frames"] - pre.EPS:
        return save_precheck(job, "SKIP", [f"chữ phủ dày đặc ở {dense:.0%} frame"])

    step_extract(job, fps=fps, smart_mask=True, samples=samples)
    reason = low_coverage(job)
    if reason:
        return save_precheck(job, "SKIP", [reason])
    bc = band_cfg(job)
    top, bottom = bc["mask_top"] * H, bc["mask_bottom"] * H
    # phụ đề thật ở giữa khung không phải chữ lạ
    mid = pre.mid_text_share([[b for b in f if not top <= pre.center_y(b) <= bottom] for f in boxes], H, pc)
    cps, silence = pre.speech_stats(job.segments(), meta["duration"])
    scenes = vid.scene_times(job.video, pc["scene_threshold"])
    log.info("[%s] chữ ở giữa khung %.0f%% frame, %.1f chữ/giây, khoảng lặng %.0f%%, nhiều nhất %d cảnh/%d giây",
             job.video.name, mid * 100, cps, silence * 100, pre.scene_peak(scenes, pc), pc["scene_window"])
    scores = {
        "metadata": 2.0,  # đã qua hard_gate (BR-7)
        "chữ": pre.score_text(boxes, H, mid, bc),
        "thoại": pre.score_speech(cps, silence, job.cfg["translate"].get("style") or tr.DEFAULT_STYLE, pc),
        "cảnh": pre.score_scenes(scenes, pc),
    }
    result, total, reasons = pre.decide(scores, mid, pc)
    return save_precheck(job, result, reasons, total, scores)


def save_precheck(job, result, reasons, score=None, scores=None):
    job.state["precheck"] = {"result": result, "score": score, "scores": scores, "reasons": reasons}
    job.save()
    detail = f", {score:.1f}/10 điểm ({', '.join(f'{k} {v:.1f}' for k, v in scores.items())})" if scores else ""
    log.info("[%s] Kiểm video: %s – %s%s", job.video.name, result, PRECHECK_TEXT[result], detail)
    for i, reason in enumerate(reasons, 1):  # mỗi lý do một dòng cho dễ đọc
        log.info("[%s] Lý do %d/%d: %s", job.video.name, i, len(reasons), reason)
    return result


# ---------- Bước 4 ----------

def step_translate(job, mode=None):
    tc = job.cfg["translate"]
    mode = mode or tc.get("mode", "auto")
    if mode != "auto":  # D-4: giữ tham số cho CLI cũ, mọi mode đều dịch qua server
        log.warning("[%s] mode '%s' không còn dịch tay → dịch qua server", job.video.name, mode)
    segs = job.segments()
    out = job.dir / "translated.txt"
    if not segs:
        out.write_text("", encoding="utf-8")
    elif not out.exists():
        with tqdm(total=len(segs), desc="Dịch", unit="dòng") as bar:
            res, persona, audit = tr.translate_auto(segs, tc["target_lang"], tc["batch_size"], tc["retries"], bar,
                                                    tc.get("server_url"), tc.get("timeout", tr.DEFAULT_TIMEOUT),
                                                    style=tc.get("style") or tr.DEFAULT_STYLE,
                                                    fallback=tc.get("fallback_pronoun"))
        tr.write_pipe_file(res, out)
        job.state["persona"] = persona
        job.state["detected_relation"] = audit["relation"]
        job.state["pronoun_consistent"] = audit["consistent"]
        job.state.pop("fit", None)  # bản dịch mới → được đọc thử và rút gọn lại một lần
    tr.validate(tr.parse_pipe_file(out), segs)
    job.mark("translate")
    log.info("[%s] bản dịch hợp lệ (%d dòng)", job.video.name, len(segs))


# giọng dài quá mức này so với thời lượng câu → rút gọn thêm một lần (FEAT-032 BR-9, BR-10)
MAX_RATIO = {"vlog": 1.35, "product": 1.25}


def step_fit(job):
    """Đọc thử trước khi in sub, rút gọn thêm một lần các câu đọc quá dài → sub trên hình trùng lời đọc (BR-9)."""
    import dub as dubmod
    segs, persona = job.segments(), job.state.get("persona")
    if segs and persona:  # không có xưng hô = server cũ hoặc bản dịch cũ → giữ câu chữ
        tc, path = job.cfg["translate"], job.dir / "translated.txt"
        style = tc.get("style") or tr.DEFAULT_STYLE
        trans = tr.parse_pipe_file(path)
        with tqdm(total=0, desc="Đọc thử", unit="câu") as bar:
            ratios = dubmod.measure(segs, trans, job.dir, job.cfg["dub"], bar)
        lines = []
        for s in segs:
            if ratios.get(s["index"], 0) > MAX_RATIO[style]:
                target = tr.max_syllables(s["end"] - s["start"], style)
                if style == "product":  # vlog chỉ rút gọn nhẹ: dùng cả mức (D-7)
                    target = max(target * 4 // 5, 1)
                lines.append({**tr.source_line(s, style), "maxSyllables": target, "draft": trans[s["index"]]})
        if lines:
            new = tr.rewrite(lines, persona, tc["target_lang"], tc.get("server_url"), tc.get("timeout", tr.DEFAULT_TIMEOUT),
                             style=style, video_context=job.state.get("detected_relation"))
            for i, item in new.items():
                longer = len(item["text"].split()) > len(trans[i].split())
                off_persona = not item.get("dialogue") and tr.wrong_pronoun(item["text"], persona)
                if not longer and not off_persona and not tr.lost_verb(item):
                    trans[i] = item["text"]
            tr.write_pipe_file(trans, path)
        log.info("[%s] đọc thử xong, %d câu quá dài đã gửi rút gọn", job.video.name, len(lines))
    job.state["fit"] = True  # khoá riêng, không nằm trong "done" (D-4)
    job.save()


# ---------- Bước 5 ----------

def step_render(job, no_cover=False):
    rc = dict(job.cfg["render"])
    if no_cover:
        rc["cover"] = False
    segs = job.segments()
    trans = tr.parse_pipe_file(job.dir / "translated.txt")
    tr.validate(trans, segs)
    meta = job.state.get("meta") or vid.probe(job.video)
    with tqdm(total=round(meta["duration"], 1), desc="Render", unit="s") as bar:
        out = rendermod.render(job.video, job.dir, segs, trans, meta, rc, bar, softsub=meta["softsub"])
    job.reset_from("dub")  # output.mp4 vừa render lại với audio gốc → phải lồng tiếng lại
    job.mark("render")
    log.info("[%s] xong → %s", job.video.name, out)


# ---------- Bước 6 ----------

def step_dub(job):
    """Lồng tiếng Việt vào output.mp4 (audio luôn lấy từ video gốc nên chạy lại không bị lồng 2 lần)."""
    import dub as dubmod
    dc = job.cfg["dub"]
    segs = job.segments()
    trans = tr.parse_pipe_file(job.dir / "translated.txt")
    out, tmp = job.dir / "output.mp4", job.dir / "dub.part.mp4"
    src = original_audio(job, out)
    meta = vid.probe(src) if src.suffix == ".mp4" else dict(vid.probe(out), audio=True)
    with tqdm(total=0, desc="Lồng tiếng", unit="câu") as bar:
        track, overflow, used = dubmod.build_track(segs, trans, meta["duration"], job.dir, dc, bar,
                                                   style=job.cfg["translate"].get("style") or tr.DEFAULT_STYLE)
    wav = job.dir / "dub.wav"
    dubmod.write_wav(track, wav)
    st = dubmod.settings(dc)
    dubmod.mux(out, src, wav, tmp, meta["audio"], st["bg_volume"])
    tmp.replace(out)
    job.mark("dub", dub_sig=dubmod.signature(dc), voiced=dubmod.has_voice(track))
    if overflow:
        log.info("[%s] %d câu bắt đầu trễ hơn sub >%ss (câu trước đọc dài, giữ tốc độ tự nhiên) — muốn khớp hơn: tăng tốc độ đọc",
                 job.video.name, overflow, dubmod.LATE)
    log.info("[%s] lồng tiếng xong (%s, %s) → %s", job.video.name, used, dc.get("clarity"), out)


def original_audio(job, out):
    """Audio gốc để làm nền: video nguồn > orig_audio.m4a đã lưu > output.mp4 (chỉ khi chưa lồng tiếng lần nào).
    Lưu sẵn orig_audio.m4a để đổi giọng / lồng lại sau này vẫn được dù video nguồn đã bị xóa."""
    saved = job.dir / "orig_audio.m4a"
    src = job.video if job.video.exists() else saved if saved.exists() else out
    if src == out and job.done("dub"):
        raise SystemExit(f"Video gốc {job.video} đã bị xóa, output.mp4 đã lồng tiếng → chạy lại `render` rồi `dub`")
    if src != saved and not saved.exists() and vid.probe(src)["audio"]:
        vid.run([vid.FFMPEG, "-y", "-v", "error", "-i", src, "-vn", "-map", "0:a:0", "-c:a", "copy", saved])
    return src


def step_cover(job, args):
    """Chỉ che sub cũ, không chèn sub mới → nosub.mp4. Không tìm thấy sub → trả NO_SUB, không render."""
    if not job.done("extract"):
        step_extract(job, args.roi, args.fps)
    if not job.segments():
        log.info("[%s] không có sub → bỏ qua", job.video.name)
        return NO_SUB
    rc = dict(job.cfg["render"], cover=True)
    meta = job.state["meta"]
    if meta["softsub"]:
        log.info("[%s] sub mềm → chỉ bỏ track sub", job.video.name)
    with tqdm(total=round(meta["duration"], 1), desc="Render", unit="s") as bar:
        out = rendermod.render(job.video, job.dir, job.segments(), None, meta, rc, bar, softsub=meta["softsub"], name="nosub")
    log.info("[%s] xong → %s", job.video.name, out)


def run_cmd(job, args):
    """Lệnh `run`: lưu đường dẫn caption (nếu có); không có nguồn sub nào → NO_SUB, không dịch/render."""
    if getattr(args, "captions", None):
        job.state["captions"] = str(Path(args.captions).resolve())
        job.save()
    precheck = getattr(args, "precheck", False)
    stale = "precheck" in job.state and "band" not in job.state  # trích bằng bản chưa dò dải phụ đề (BUG-013)
    if precheck and (stale or job.state.get("precheck", {}).get("result") != "PASS"):
        # dữ liệu từ bản chưa chấm điểm: phụ đề sẽ trích lại nên bản dịch cũ lệch số câu
        job.reset_from("extract")
        (job.dir / "translated.txt").unlink(missing_ok=True)
        result = step_precheck(job, args.fps)
        if result != "PASS":
            return PRECHECK_EXIT[result]
    elif stale or (job.done("extract") and job.state.get("captions") and not job.state.get("placed")
                   and not job.state["meta"]["softsub"] and any(not s["bbox"] for s in job.segments())):
        # FEAT-051: caption trích bằng bản cũ chưa tìm sub trên hình → làm lại để che
        job.reset_from("extract")
        (job.dir / "translated.txt").unlink(missing_ok=True)
    if not job.done("extract"):
        step_extract(job, args.roi, args.fps, smart_mask=precheck or "precheck" in job.state)
    reason = low_coverage(job) if "precheck" in job.state else None
    if reason:  # đường Duyệt & Đăng không chấm điểm lại
        return PRECHECK_EXIT[save_precheck(job, "SKIP", [reason])]
    if not job.segments():
        log.info("[%s] video không có sub → bỏ qua", job.video.name)
        return NO_SUB
    run_all(job, args)


def run_all(job, args=None):
    a = vars(args) if args else {}
    if not job.done("extract"):
        step_extract(job, a.get("roi"), a.get("fps"))
    if not job.done("translate"):
        step_translate(job, a.get("mode"))
    dubbing = job.cfg["dub"]["enabled"] and not a.get("no_dub")
    if not job.done("render"):
        if dubbing and not job.state.get("fit"):
            step_fit(job)
        step_render(job, a.get("no_cover"))
    import dub as dubmod
    if dubbing:
        # chưa lồng tiếng, hoặc đã đổi giọng / tốc độ / độ rõ chữ từ lần trước → lồng lại
        if not job.done("dub") or job.state.get("dub_sig") != dubmod.signature(job.cfg["dub"]):
            step_dub(job)
    elif job.done("dub"):
        step_undub(job)


def step_undub(job):
    """Tắt lồng tiếng sau khi đã lồng → trả output.mp4 về audio gốc (không render lại hình)."""
    out, tmp = job.dir / "output.mp4", job.dir / "dub.part.mp4"
    src = job.video if job.video.exists() else job.dir / "orig_audio.m4a"
    if not src.exists():
        log.warning("[%s] không còn audio gốc → giữ bản đã lồng tiếng", job.video.name)
        return
    vid.run([vid.FFMPEG, "-y", "-v", "error", "-i", out, "-i", src, "-map", "0:v", "-map", "1:a:0?",
             "-c", "copy", "-movflags", "+faststart", tmp])
    tmp.replace(out)
    job.reset_from("dub")
    log.info("[%s] đã bỏ lồng tiếng → %s", job.video.name, out)


# ---------- Watch ----------

def watch(folder, cfg, mode=None):
    wc = cfg["watch"]
    folder = Path(folder)
    seen = {}  # path → (size, mtime, lần đầu thấy ổn định)
    pending = set()  # job đang chờ bản dịch thủ công
    log.info("Theo dõi %s (Ctrl+C để dừng)", folder)
    while True:
        now = time.time()
        for f in folder.iterdir():
            if f.suffix.lower() not in wc["extensions"] or f.name.endswith(".part.mp4"):
                continue
            st = f.stat()
            key = (st.st_size, st.st_mtime)
            if seen.get(f, (None,))[:2] != key:
                seen[f] = (*key, now)
                continue
            if now - seen[f][2] < wc["stable_seconds"] or f in pending:
                continue
            job = Job(f, cfg)
            if job.done("render") or job.state.get("errors", 0) >= 3:  # lỗi 3 lần → thôi không thử nữa
                continue
            process(job, mode, pending)
        for f in list(pending):  # thử lại job đang chờ dịch khi translated.txt xuất hiện
            job = Job(f, cfg)
            if (job.dir / "translated.txt").exists():
                pending.discard(f)
                process(job, mode, pending)
        time.sleep(wc["poll_seconds"])


def process(job, mode, pending):
    try:
        run_all(job, argparse.Namespace(mode=mode))
    except Waiting as w:
        log.info("[%s] %s", job.video.name, w)
        pending.add(job.video)
    except Exception:
        log.exception("[%s] lỗi, bỏ qua", job.video.name)
        job.state["errors"] = job.state.get("errors", 0) + 1
        job.save()


# ---------- Debug ----------

def debug_preview(job, n):
    import cv2
    meta = job.state.get("meta") or vid.probe(job.video)
    rois = job.state.get("roi") or [vid.default_roi(meta["width"], meta["height"], job.cfg["extract"]["roi_bottom_ratio"])]
    rois = [rois] if isinstance(rois[0], int) else rois
    segs = job.segments() if job.segments_path.exists() else []
    picks = [((s["start"] + s["end"]) / 2, s) for s in segs[:: max(len(segs) // n, 1)][:n]] or \
            [(meta["duration"] * (i + 0.5) / n, None) for i in range(n)]
    out = job.dir / "debug"
    out.mkdir(exist_ok=True)
    for old in out.glob("*.jpg"):
        old.unlink()
    for i, (t, s) in enumerate(picks):
        p = out / f"{i:02d}_{t:.2f}s.jpg"
        vid.run([vid.FFMPEG, "-y", "-v", "error", "-ss", f"{t:.3f}", "-i", job.video, "-frames:v", "1", p])
        img = cv2.imread(str(p))
        for x, y, w, h in rois:
            cv2.rectangle(img, (x, y), (x + w, y + h), (0, 255, 0), 3)
        if s and s.get("bbox"):
            x, y, w, h = s["bbox"]
            cv2.rectangle(img, (x, y), (x + w, y + h), (0, 0, 255), 3)
            cv2.putText(img, f"#{s['index']}", (x, max(y - 10, 20)), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (0, 0, 255), 3)
        cv2.imwrite(str(p), img)
    log.info("Ảnh debug (xanh = ROI, đỏ = bbox đoạn sub) → %s", out)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=HERE / "config.yaml")
    ap.add_argument("--work-dir", help="ghi đè work_dir trong config")
    ap.add_argument("--dub-json", help='JSON ghi đè mục dub của config (app NTT Auto truyền cấu hình giọng đọc), vd {"vieneu_voice":"Mai Anh"}')
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("say", help="nghe thử 1 câu với cấu hình giọng đọc → .wav")
    p.add_argument("text")
    p.add_argument("--out", required=True)
    for name in ("extract", "translate", "render", "dub", "run", "cover", "debug"):
        p = sub.add_parser(name)
        p.add_argument("video")
        if name in ("extract", "run", "cover"):
            p.add_argument("--roi", help="x,y,w,h hoặc auto")
            p.add_argument("--fps", type=float)
        if name in ("translate", "run"):
            p.add_argument("--mode", choices=["manual", "auto"])
        if name == "run":
            p.add_argument("--captions", help="captions.json [{start,end,text}] của Douyin: nguồn sub khi không có sub mềm/hardsub")
        if name in ("render", "run"):
            p.add_argument("--no-cover", action="store_true", help="không vẽ ô che sub cũ")
        if name == "run":
            p.add_argument("--no-dub", action="store_true", help="không lồng tiếng (bỏ qua dub.enabled)")
            p.add_argument("--style", choices=list(tr.PACE), default=tr.DEFAULT_STYLE, help="loại video → nhịp đọc khi dịch")
            p.add_argument("--precheck", action="store_true", help="chấm điểm video trước khi dịch, chỉ che dải phụ đề (FEAT-033)")
        if name == "debug":
            p.add_argument("-n", type=int, default=6)
    p = sub.add_parser("watch")
    p.add_argument("folder")
    p.add_argument("--mode", choices=["manual", "auto"])
    args = ap.parse_args(argv)

    cfg = load_config(args.config)
    if args.dub_json:
        cfg["dub"].update(json.loads(args.dub_json))
    if getattr(args, "style", None):
        cfg["translate"]["style"] = args.style
    if args.work_dir:
        cfg["work_dir"] = Path(args.work_dir).resolve()
        cfg["log_file"] = cfg["work_dir"] / "subswap.log"
    setup_logging(cfg["log_file"])
    try:
        from dotenv import load_dotenv
        load_dotenv(HERE / ".env")
    except ImportError:
        pass

    try:
        if args.cmd == "watch":
            return watch(args.folder, cfg, args.mode)
        if args.cmd == "say":
            import dub as dubmod
            log.info("Nghe thử (%s) → %s", dubmod.say(args.text, args.out, cfg["dub"]), args.out)
            return
        job = Job(args.video, cfg)
        if args.cmd == "extract":
            job.reset_from("extract"); step_extract(job, args.roi, args.fps)
        elif args.cmd == "translate":
            job.reset_from("translate"); step_translate(job, args.mode)
        elif args.cmd == "render":
            step_render(job, args.no_cover)
        elif args.cmd == "dub":
            step_dub(job)
        elif args.cmd == "run":
            return run_cmd(job, args)
        elif args.cmd == "cover":
            return step_cover(job, args)
        elif args.cmd == "debug":
            debug_preview(job, args.n)
    except Waiting as w:
        log.info(str(w)); return 2
    except tr.TranslationError as e:
        log.error(str(e)); return 1
    except KeyboardInterrupt:
        return 130


DONE = "@@SUBSWAP_DONE"


def serve(stdin=None, stdout=None):
    """Tiến trình thường trú cho app: mỗi dòng stdin {"argv": [...], "env": {...}} → main(argv) → stdout `@@SUBSWAP_DONE <mã>`.

    _OCR là biến module nên PaddleOCR chỉ khởi tạo ở lượt đầu (BR-1). Env lượt trước được trả về như lúc
    khởi động trước khi đặt env lượt này (BR-5). Lỗi một lượt chỉ trả mã 1, worker vẫn nhận lệnh sau. EOF thì thoát.
    """
    if stdin is None:
        sys.stdin.reconfigure(encoding="utf-8")
        stdin = sys.stdin
    stdout = stdout or sys.stdout
    base, prev = dict(os.environ), {}
    for line in stdin:
        if not line.strip():
            continue
        try:
            req = json.loads(line)
            for k in prev:
                if k in base:
                    os.environ[k] = base[k]
                else:
                    os.environ.pop(k, None)
            prev = {str(k): str(v) for k, v in (req.get("env") or {}).items()}
            os.environ.update(prev)
            code = main([str(a) for a in req["argv"]])
        except SystemExit as e:  # argparse báo sai tham số
            code = e.code if isinstance(e.code, int) else int(e.code is not None)
        except Exception:
            traceback.print_exc()  # giống chạy riêng: Traceback ra stderr, mã 1
            code = 1
        stdout.write(f"{DONE} {code or 0}\n")
        stdout.flush()


if __name__ == "__main__":
    sys.exit(serve() if sys.argv[1:2] == ["serve"] else main())
