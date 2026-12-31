"""FEAT-033: lọc ô chữ được che và chấm điểm video trước khi dịch (PASS / FLAG / SKIP).

Hàm thuần, không đọc video. `pc` là mục `precheck` của config.yaml; ô chữ là [x, y, w, h] theo khung gốc.
"""
from ocr import HAN, similar

EPS = 1e-6


def center_y(box):
    return box[1] + box[3] / 2


# ---------- Lọc ô che ----------

def in_mask_band(lines, height, pc):
    """lines: [(text, conf, box, góc)] của 1 frame → dòng nằm trọn trong dải phụ đề, không nghiêng, đủ cao (BR-3, BR-4)."""
    top, bottom = pc["mask_top"] * height, pc["mask_bottom"] * height
    return [line for line in lines
            if line[2][1] >= top - EPS and line[2][1] + line[2][3] <= bottom + EPS
            and line[3] <= pc["max_angle"] + EPS
            and line[2][3] >= pc["min_char_height"] * height - EPS]


def drop_drifting(frames, height, pc, sim=0.8):
    """frames: [[dòng] mỗi frame liên tiếp] → bỏ cả chuỗi ô cùng nội dung bị trôi dọc (BR-4)."""
    limit = pc["max_drift"] * height + EPS
    tracks = []  # chuỗi ô cùng nội dung còn nối tiếp tới frame trước
    drifting = set()  # (frame, thứ tự dòng) bị bỏ
    for i, lines in enumerate(frames):
        current = []
        for j, line in enumerate(lines):
            y = center_y(line[2])
            same = [t for t in tracks if similar(line[0], t["text"]) >= sim]
            if same:
                track = min(same, key=lambda t: abs(t["y"] - y))
                tracks.remove(track)
            else:
                track = {"text": line[0], "start": y, "run": 0, "bad": False, "members": []}
            track["y"] = y
            track["members"].append((i, j))
            track["run"] = track["run"] + 1 if abs(y - track["start"]) > limit else 0
            track["bad"] = track["bad"] or track["run"] >= pc["drift_frames"]
            if track["bad"]:
                drifting.update(track["members"])
            current.append(track)
        tracks = current
    return [[line for j, line in enumerate(lines) if (i, j) not in drifting] for i, lines in enumerate(frames)]


def drop_static(frames, max_frames, sim=0.8):
    """frames: [[(text, conf, box)] mỗi frame mẫu] → bỏ chữ giống nhau có ở hơn max_frames frame (logo, tiêu đề); 0 = không bỏ."""
    if not max_frames:
        return frames
    seen = {}  # chữ → tập frame có chữ đó, các chữ giống nhau dùng chung một tập
    for i, lines in enumerate(frames):
        for text, _, _ in lines:
            if text not in seen:
                seen[text] = next((found for other, found in seen.items() if similar(text, other) >= sim), set())
            seen[text].add(i)
    return [[line for line in lines if len(seen[line[0]]) <= max_frames] for lines in frames]


# ---------- Chấm điểm ----------

def hard_gate(meta, pc):
    """→ danh sách lý do loại ngay; rỗng là đạt (BR-2)."""
    w, h, duration = meta["width"], meta["height"], meta["duration"]
    reasons = []
    if duration < pc["min_duration"]:
        reasons.append(f"dài {duration:.1f} giây, tối thiểu {pc['min_duration']} giây")
    if min(w, h) < pc["min_short_side"]:
        reasons.append(f"độ phân giải {w}x{h}, cạnh ngắn tối thiểu {pc['min_short_side']}")
    return reasons


def mid_text_share(frames, height, pc):
    """frames: [[ô chữ Hán] mỗi frame mẫu] → tỷ lệ frame có chữ lớn, tâm ở vùng giữa (BR-5)."""
    top, bottom = pc["mid_top"] * height, pc["mask_top"] * height
    hits = sum(any(b[3] >= pc["min_char_height"] * height - EPS and top <= center_y(b) < bottom for b in boxes)
               for boxes in frames)
    return hits / max(len(frames), 1)


def dense_text_share(frames, width, height, pc):
    """→ tỷ lệ frame có chữ phủ từ ngưỡng diện tích (BR-6)."""
    # ponytail: cộng diện tích các ô, không trừ phần chồng nhau (ô PaddleOCR hiếm khi chồng)
    need = pc["dense_area"] * width * height - EPS
    return sum(sum(b[2] * b[3] for b in boxes) >= need for boxes in frames) / max(len(frames), 1)


def count_rows(boxes):
    """Số dòng chữ: ô có tâm dọc gần nhau là cùng một dòng (OCR hay tách 1 dòng thành nhiều ô)."""
    rows = []
    for b in sorted(boxes, key=center_y):
        if not rows or center_y(b) - rows[-1] >= b[3] / 2:
            rows.append(center_y(b))
    return len(rows)


def score_text(frames, height, mid_share, pc):
    """→ 0–3 điểm độ sạch chữ (BR-8)."""
    top, bottom = pc["mask_top"] * height, pc["mask_bottom"] * height
    tidy = sum(count_rows([b for b in boxes if top <= center_y(b) <= bottom]) <= pc["max_lines"] for boxes in frames)
    score = 1.0 if tidy >= pc["tidy_frames"] * len(frames) - EPS else 0.0
    if mid_share <= pc["mid_clean"] + EPS:
        return score + 2
    return score + 1 if mid_share <= pc["mid_flag"] + EPS else score


def speech_stats(segs, duration):
    """→ (chữ Hán/giây, tỷ lệ khoảng lặng) tính từ phụ đề (BR-11)."""
    spoken, last = 0.0, 0.0
    for s in sorted(segs, key=lambda s: s["start"]):  # câu chồng giờ nhau chỉ tính thời gian một lần
        spoken += max(s["end"] - max(s["start"], last), 0)
        last = max(last, s["end"])
    han = sum(len(HAN.findall(s["text"])) for s in segs)
    return (han / spoken if spoken else 0.0), max(1 - spoken / duration, 0.0)


def score_speech(cps, silence, kind, pc):
    """→ 0–3 điểm tốc độ thoại: sản phẩm theo BR-9, vlog theo BR-10."""
    good, fair = pc["cps"][kind]
    level = 0 if cps <= good + EPS else 1 if cps <= fair + EPS else 2
    if kind == "product":
        return (3.0, 1.5, 0.0)[level]
    return (2.0, 1.0, 0.0)[level] + (1.0 if silence >= pc["min_silence"] - EPS else 0.0)


def scene_peak(times, pc):
    """→ số lần chuyển cảnh nhiều nhất trong một cửa sổ (10 giây) bất kỳ."""
    return max((sum(t <= u < t + pc["scene_window"] for u in times) for t in times), default=0)


def score_scenes(times, pc):
    """→ 0–2 điểm nhịp chuyển cảnh (BR-12)."""
    peak = scene_peak(times, pc)
    good, fair = pc["scene_limits"]
    if peak <= good:
        return 2.0
    return 1.0 if peak <= fair else 0.0


def decide(scores, mid_share, pc):
    """scores: {tiêu chí: điểm} → (kết quả, tổng điểm, [lý do]) theo BR-13."""
    total = sum(scores.values())
    reasons = []
    if mid_share > pc["mid_flag"] + EPS:
        reasons.append(f"{mid_share:.0%} frame có chữ lớn ở giữa khung (tối đa {pc['mid_flag']:.0%})")
    if total < pc["pass_score"]:
        reasons.append(f"tổng {total:.1f} điểm, dưới {pc['pass_score']:.1f}")
    if not reasons:
        return "PASS", total, [f"tổng {total:.1f} điểm, đạt từ {pc['pass_score']:.1f}"]
    if mid_share > pc["mid_flag"] + EPS or total >= pc["flag_score"]:
        return "FLAG", total, reasons
    return "SKIP", total, reasons
