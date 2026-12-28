"""Bước 6: lồng tiếng — đọc bản dịch (VieNeu-TTS chạy local, dự phòng edge-tts), đặt từng câu đúng mốc sub,
trộn với audio gốc đã hạ nhỏ."""
import asyncio
import gc
import hashlib
import logging
import os
import random
import subprocess
import wave
from pathlib import Path

import numpy as np

from video import FFMPEG, run

log = logging.getLogger(__name__)
SR = 24000  # track ghép: mọi clip được ffmpeg resample về 24 kHz mono


# Độ rõ chữ: lấy mẫu VieNeu bảo thủ hơn (temperature/top_k/top_p thấp → ít nuốt chữ, ít méo dấu) và hạn chế
# tăng tốc khi câu dài hơn khoảng trống (tăng tốc nhiều làm dính chữ). edge-tts không có lấy mẫu → chỉ áp max_speed.
CLARITY = {
    "natural": {"sampling": {"temperature": 0.8, "top_k": 25, "top_p": 0.95}, "max_speed": 1.5},
    "clear": {"sampling": {"temperature": 0.55, "top_k": 15, "top_p": 0.85}, "max_speed": 1.35},
    "very_clear": {"sampling": {"temperature": 0.35, "top_k": 8, "top_p": 0.8}, "max_speed": 1.3},
}


def settings(dc):
    """dub config → thông số đã giải: độ rõ chữ, tốc độ trần, ... (dùng chung cho chữ ký lồng tiếng)."""
    preset = CLARITY.get(dc.get("clarity") or "clear")
    if preset is None:
        raise SystemExit(f"dub.clarity phải là {' | '.join(CLARITY)}, nhận: {dc.get('clarity')}")
    speed = float(dc.get("speed") or 1.0)
    if not 0.7 <= speed <= 1.5:
        raise SystemExit(f"dub.speed phải trong 0.7–1.5, nhận: {speed}")
    return {"engine": dc.get("engine", "vieneu"), "vieneu_voice": dc["vieneu_voice"], "vieneu_model": dc.get("vieneu_model", ""),
            "voice": dc["voice"], "speed": speed, "sampling": preset["sampling"],
            "max_speed": float(dc.get("max_speed") or preset["max_speed"]),
            "bg_volume": float(dc["bg_volume"]), "voice_volume": float(dc.get("voice_volume", 1.0)),
            "skip_longer_than": dc.get("skip_longer_than", 10),
            "follow_text": prepare_text(dc.get("follow_text") or "")}


def signature(dc):
    """Chữ ký cấu hình lồng tiếng: đổi giọng/tốc độ/độ rõ… → phải lồng tiếng lại."""
    import json
    return hashlib.sha1(json.dumps({**settings(dc), "algo": 4}, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()[:12]


def prepare_text(text, close=True):
    """Câu dịch → câu đọc: gộp xuống dòng thành dấu phẩy, bỏ ký tự trang trí.
    close: chốt dấu câu để TTS ngắt giọng tròn câu; False = giữ dấu của bản dịch (câu có thể vắt sang dòng sau)."""
    import re
    t = re.sub(r"\s*\n\s*", ", ", text.strip())
    t = re.sub(r"[#*_~^|<>\[\]{}【】「」『』]+", " ", t)
    t = re.sub(r"\s+", " ", t).strip(" ,")
    if close and t and t[-1] not in ".!?…":
        t += "."
    return t


def clip_name(index, text, engine, voice, extra):
    h = hashlib.sha1(f"{engine}|{voice}|{extra}|{text}".encode("utf-8")).hexdigest()[:10]
    return f"{index:04d}_{h}.{'wav' if engine == 'vieneu' else 'mp3'}"


# ---------- VieNeu-TTS (giống sbok-tunnel/python/tts_runner.py) ----------

def _hf_real_files():
    """ONNX Runtime chặn file .data ngoài thư mục model khi theo symlink của HF cache → dùng file thật."""
    import shutil
    import huggingface_hub.file_download as hf_download
    from huggingface_hub.constants import HF_HUB_CACHE
    hf_download.are_symlinks_supported = lambda *_a, **_k: False
    if not os.path.isdir(HF_HUB_CACHE):
        return
    for repo in os.listdir(HF_HUB_CACHE):
        for root, _dirs, files in os.walk(os.path.join(HF_HUB_CACHE, repo, "snapshots")):
            for name in files:
                link = os.path.join(root, name)
                target = os.path.realpath(link)
                if os.path.islink(link) and os.path.isfile(target):
                    shutil.copyfile(target, link + ".tmp")
                    os.replace(link + ".tmp", link)


def _disable_codec_arena(tts):
    """vieneu 3.8.4 bật arena CPU cho codec decoder → đầu vào dài ngắn khác nhau làm arena nới dần tới `bad allocation`."""
    try:
        import onnxruntime as ort
        level = [tts]
        for _ in range(3):
            for obj in level:
                old, so = getattr(obj, "sess_codec_dec", None), getattr(obj, "_so", None)
                if old is not None and so is not None:
                    so.enable_cpu_mem_arena = False
                    obj.sess_codec_dec = ort.InferenceSession(old._model_path, so, providers=old.get_providers())
                    return
            level = [v for o in level for v in getattr(o, "__dict__", {}).values() if hasattr(v, "__dict__")]
    except Exception as e:
        log.warning("Không tắt được arena codec VieNeu: %s", e)


def load_vieneu(model=""):
    """→ đối tượng Vieneu; lỗi import (chưa cài / Smart App Control chặn DLL) → ném ImportError."""
    try:
        from vieneu import Vieneu
    except Exception as e:  # ImportError, OSError do DLL bị chặn
        raise ImportError(f"Không nạp được VieNeu-TTS: {e}") from e
    _hf_real_files()
    log.info("Nạp model VieNeu-TTS%s (lần đầu tải model từ huggingface.co)...", f" {model}" if model else "")
    tts = Vieneu(mode=model) if model else Vieneu()
    _disable_codec_arena(tts)
    return tts


def _vieneu_all(tts, jobs, voice, sampling, progress=None):
    names = [n for _label, n in tts.list_preset_voices()]
    if voice not in names:
        raise SystemExit(f"dub.vieneu_voice '{voice}' không có trong giọng VieNeu. Hợp lệ: {', '.join(names)}")
    for text, path in jobs:
        try:
            audio = tts.infer(text, voice=voice, **sampling)
        except Exception as e:
            if not (isinstance(e, MemoryError) or "bad allocation" in str(e).lower()):
                raise
            gc.collect()
            audio = tts.infer(text, voice=voice, **sampling)
        tmp = path.with_suffix(".part.wav")
        tts.save(np.asarray(audio, dtype=np.float32), str(tmp))
        tmp.replace(path)
        if progress:
            progress.update(1)


# ---------- edge-tts ----------


# edge-tts hay đóng kết nối ngẫu nhiên (close code 1006) kể cả với cùng 1 câu → thử lại nhiều lần, giãn dần
async def _tts_all(jobs, voice, rate, concurrency=2, retries=8, progress=None):
    import edge_tts
    sem = asyncio.Semaphore(concurrency)

    async def one(text, path):
        async with sem:
            for attempt in range(1, retries + 1):
                try:
                    tmp = path.with_suffix(".part")
                    await edge_tts.Communicate(text, voice, rate=rate).save(str(tmp))
                    tmp.replace(path)
                    break
                except Exception as e:  # mạng chập chờn / edge-tts từ chối
                    if attempt == retries:
                        raise RuntimeError(f"edge-tts lỗi câu \"{text[:40]}\": {e}")
                    log.warning("edge-tts lần %d lỗi: %s", attempt, str(e)[:120])
                    await asyncio.sleep(min(1.5 * attempt, 6))
            if progress:
                progress.update(1)

    await asyncio.gather(*(one(t, p) for t, p in jobs))


def decode(path, tempo=1.0):
    """mp3/wav → float32 mono SR Hz; tempo > 1 = đọc nhanh hơn (atempo giữ cao độ)."""
    tempo = max(tempo, 0.5)  # không cho chậm hơn ×0.5
    af = []
    while tempo > 2.0:  # ffmpeg cũ giới hạn atempo 0.5–2 mỗi bộ lọc
        af.append("atempo=2.0")
        tempo /= 2.0
    if abs(tempo - 1.0) > 1e-3:
        af.append(f"atempo={tempo:.4f}")
    cmd = [FFMPEG, "-v", "error", "-i", str(path), *(["-af", ",".join(af)] if af else []),
           "-f", "s16le", "-ac", "1", "-ar", str(SR), "-"]
    raw = subprocess.run(cmd, capture_output=True, check=True,
                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
    return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0


def trim_silence(x, thresh=0.01):
    """edge-tts chèn ~0.1–0.3s lặng 2 đầu → cắt bớt để câu khớp mốc sub hơn."""
    idx = np.flatnonzero(np.abs(x) > thresh)
    if not len(idx):
        return x
    pad = int(0.03 * SR)
    return x[max(idx[0] - pad, 0):idx[-1] + pad]


def plan(segments, duration, skip_longer_than):
    """→ [(seg, mốc bắt đầu, hạn kết thúc nên xong trước)]: bỏ dòng hiển thị quá lâu (tiêu đề cố định)."""
    segs = [s for s in sorted(segments, key=lambda s: s["start"])
            if not skip_longer_than or s["end"] - s["start"] <= skip_longer_than]
    out = []
    for i, s in enumerate(segs):
        nxt = segs[i + 1]["start"] if i + 1 < len(segs) else duration
        out.append((s, s["start"], max(nxt, s["end"])))
    return out


def synthesize(texts, clips, st, progress=None):
    """texts {index: câu dịch} → ({index: clip}, "engine:giọng", tempo nền áp bằng atempo khi ghép).
    engine vieneu không nạp được (chưa cài / Windows Smart App Control chặn DLL) → tự chuyển edge-tts."""
    engine, tts = st["engine"], None
    if engine == "vieneu":
        try:
            tts = load_vieneu(st["vieneu_model"])
        except ImportError as e:
            log.warning("%s → dùng edge-tts", e)
            engine = "edge"
    if engine == "vieneu":
        voice, extra, tempo = st["vieneu_voice"], f"{st['vieneu_model']}|{sorted(st['sampling'].items())}", st["speed"]
    else:  # edge-tts tự đọc nhanh/chậm theo rate → không cần atempo nền
        voice, extra, tempo = st["voice"], f"{round((st['speed'] - 1) * 100):+d}%", 1.0
    texts = {i: p for i, t in texts.items() if (p := prepare_text(t, close=False))}
    if texts:  # chỉ câu cuối được chốt dấu chấm (FEAT-032 BR-2)
        texts[max(texts)] = prepare_text(texts[max(texts)])
    paths = {i: clips / clip_name(i, t, engine, voice, extra) for i, t in texts.items()}
    todo = [(texts[i], p) for i, p in paths.items() if not p.exists()]
    if progress:
        progress.total = len(todo)
        progress.refresh()
    if todo and engine == "vieneu":
        _vieneu_all(tts, todo, voice, st["sampling"], progress)
    elif todo:
        asyncio.run(_tts_all(todo, voice, extra, progress=progress))
    return paths, f"{engine}:{voice}", tempo


def say(text, out, dc):
    """Nghe thử: 1 câu với cấu hình lồng tiếng hiện tại → out (.wav). → "engine:giọng"."""
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    paths, used, tempo = synthesize({0: text}, out.parent, settings(dc))
    if not paths:
        raise SystemExit("Câu nghe thử rỗng")
    write_wav(trim_silence(decode(paths[0], tempo)), out)
    paths[0].unlink(missing_ok=True)
    return used


def _ratio(x, seg):
    """Giọng đọc dài gấp mấy lần thời lượng hiện sub của câu (D-5)."""
    return round(len(x) / SR / max(seg["end"] - seg["start"], 0.05), 3)


def measure(segments, translations, workdir, dc, progress=None):
    """Đọc thử → {index: tỉ lệ giọng / thời lượng câu}; clip lưu cùng chỗ để build_track dùng lại."""
    st = settings(dc)
    clips = Path(workdir) / "dub"
    clips.mkdir(exist_ok=True)
    segs = {s["index"]: s for s, _, _ in plan(segments, 0, st["skip_longer_than"])}
    paths, _used, base = synthesize({i: translations[i] for i in segs}, clips, st, progress)
    return {i: _ratio(trim_silence(decode(p, base)), segs[i]) for i, p in paths.items()}


PACE = {"vlog": (1.15, 1.08), "product": (1.12, 1.10)}  # loại video → (tỉ lệ còn đọc thường, tốc độ khi quá)


def pace(ratio, cap, style):
    """Tốc độ đọc của câu theo tỉ lệ giọng / thời lượng câu, không quá trần (FEAT-032 BR-9 đến BR-11)."""
    limit, fast = PACE[style]
    return min(fast, cap) if ratio > limit else 1.0


def build_track(segments, translations, duration, workdir, dc, progress=None, style="vlog"):
    """→ (mảng float32 giọng Việt dài bằng video, số câu phải tràn sang câu sau, engine:giọng)."""
    st = settings(dc)
    clips = Path(workdir) / "dub"
    clips.mkdir(exist_ok=True)
    items = plan(segments, duration, st["skip_longer_than"])
    paths, used, base = synthesize({s["index"]: translations[s["index"]] for s, _, _ in items}, clips, st, progress)
    items = [it for it in items if it[0]["index"] in paths]
    raw = {s["index"]: trim_silence(decode(paths[s["index"]], base)) for s, _, _ in items}
    n = int(duration * SR)
    if not items:
        return np.zeros(n, dtype=np.float32), 0, used
    # chỗ cho phần tràn quá cuối video (câu đọc trễ) → không cắt cụt, nén lại sau
    track = np.zeros(n + sum(len(x) for x in raw.values()) + SR, dtype=np.float32)
    cap = max(st["max_speed"], base) / base  # tempo tổng không vượt trần

    cursor, late, spoken = 0.0, 0, 0
    for s, start, _ in items:
        x = raw[s["index"]]
        # câu trước đọc xong sớm → được vào sớm tối đa LEAD giây; còn đang đọc → lùi lại, không đọc chồng
        t0 = max(start - LEAD, cursor, 0.0)
        speed = pace(_ratio(x, s), cap, style)
        if t0 - start > LATE:  # trễ thì chỉ đếm, không đọc nhanh thêm (FEAT-032 BR-12)
            late += 1
        if speed > 1.0:
            x = trim_silence(decode(paths[s["index"]], base * speed))
        spoken += len(x)
        a = int(t0 * SR)
        x = x[:max(len(track) - a, 0)]
        track[a:a + len(x)] += x * st["voice_volume"]
        cursor = t0 + len(x) / SR
    track = np.clip(track[:max(int(cursor * SR), n)], -1, 1)
    f = max(len(track) / max(n, 1), 1.0)  # hệ số fit_length tăng tốc cả track → tốc độ thực tế của giọng (BR-7)
    mean = sum(len(x) for x in raw.values()) / max(spoken, 1)  # tốc độ trung bình các câu → câu follow nghe đều với giọng
    track = fit_length(track, duration, clips)
    if not has_voice(track):  # FEAT-042 BR-1: chỉ có câu follow thì vẫn là không lồng tiếng
        return track, late, used
    return insert_follow(track, st, base * mean * f, clips), late, used


def fit_length(track, duration, workdir):
    """Giọng dài hơn video → tăng tốc cả track (atempo, giữ cao độ) cho vừa đúng video; video gốc không đổi."""
    n = int(duration * SR)
    if len(track) > n:
        f = len(track) / n
        log.info("Giọng Việt dài %.1fs > video %.1fs → đọc nhanh ×%.3f cho khớp", len(track) / SR, duration, f)
        tmp = Path(workdir) / "track.part.wav"
        write_wav(track, tmp)
        track = decode(tmp, f)
        tmp.unlink(missing_ok=True)
    return np.pad(track[:n], (0, max(n - len(track), 0)))


FOLLOW_INDEX = 99999  # số thứ tự clip câu follow trong thư mục dub (không trùng câu sub)
FOLLOW_MIN_START = 5.0  # BR-9: không chèn câu follow trong 5s đầu
FOLLOW_PAD = 0.5  # BR-8: đệm lặng mỗi đầu câu follow (giây)
VOICE_THRESH = 0.01  # |mẫu| > ngưỡng = có giọng (như trim_silence)


def has_voice(track):
    return bool((np.abs(track) > VOICE_THRESH).any())


def find_gaps(track, need, min_start=FOLLOW_MIN_START):
    """→ các mẫu bắt đầu chèn được `need` mẫu: trong quãng không có giọng, đệm FOLLOW_PAD mỗi đầu,
    bắt đầu từ min_start giây, kết thúc trước hết track (BR-8, BR-9)."""
    voiced = np.flatnonzero(np.abs(track) > VOICE_THRESH)
    edges = np.concatenate(([-1], voiced, [len(track)]))
    pad, first = int(FOLLOW_PAD * SR), int(min_start * SR)
    starts = []
    for k in np.flatnonzero(np.diff(edges) > 1):
        gap_start, gap_end = int(edges[k]) + 1, int(edges[k + 1])
        a = max(gap_start + pad, first)
        if a + need + pad <= gap_end:
            starts.append(a)
    return starts


def insert_follow(track, st, tempo, clips, rng=None):
    """BR-6..BR-11: đọc câu follow bằng giọng lồng tiếng ở tốc độ thực tế `tempo`, chèn 1 lần vào một quãng
    nghỉ ngẫu nhiên. Câu trống, TTS lỗi hoặc không có quãng → giữ nguyên track (vẫn đăng video)."""
    text = st.get("follow_text")
    if not text:
        return track
    try:
        paths, _used, _base = synthesize({FOLLOW_INDEX: text}, Path(clips), st)
        x = trim_silence(decode(paths[FOLLOW_INDEX], tempo))
    except Exception as e:  # gồm MemoryError / "bad allocation" của VieNeu
        log.warning("Không tạo được audio câu follow → không chèn: %s", e)
        return track
    starts = find_gaps(track, len(x)) if len(x) else []
    if not starts:
        log.info("Không có quãng nghỉ ≥ %.1fs sau giây %d → không chèn câu follow",
                 len(x) / SR + 2 * FOLLOW_PAD, FOLLOW_MIN_START)
        return track
    a = (rng or random.Random()).choice(starts)
    out = track.copy()
    out[a:a + len(x)] += x * st["voice_volume"]
    log.info("Chèn câu follow ở %.1fs (%.1fs, tốc độ ×%.3f)", a / SR, len(x) / SR, tempo)
    return np.clip(out, -1, 1)


LEAD = 0.3  # giây được đọc trước mốc sub
LATE = 0.5  # câu bắt đầu trễ hơn mốc sub quá mức này → đếm là lệch


def write_wav(x, path):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((x * 32767).astype(np.int16).tobytes())


def mux(rendered, original, voice_wav, out, has_audio, bg_volume):
    """Hình của bản đã render + (audio gốc × bg_volume) + giọng Việt → out."""
    if has_audio and bg_volume > 0:
        graph = f"[1:a]volume={bg_volume}[bg];[bg][2:a]amix=inputs=2:duration=first:normalize=0[a]"
        inputs = ["-i", original, "-i", voice_wav]
        amap = "[a]"
    else:
        graph, inputs, amap = None, ["-i", voice_wav], "1:a"
    cmd = [FFMPEG, "-y", "-v", "error", "-i", rendered, *inputs,
           *(["-filter_complex", graph] if graph else []),
           "-map", "0:v", "-map", amap, "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
           "-movflags", "+faststart", out]
    run(cmd)
