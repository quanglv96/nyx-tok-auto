"""Bước 3–4: xuất file dịch, đọc/validate bản dịch, dịch qua API dịch của server (qua VPN)."""
import http.client
import json
import logging
import os
import re
import socket
import unicodedata
import urllib.error
import urllib.request

log = logging.getLogger(__name__)

API_PATH = "/internal/ai/subtitle-translate"
MAX_BATCH = 50  # server nhận tối đa 50 dòng/request (BR-5)
DEFAULT_TIMEOUT = 600  # giây; Gemini có thể xử lý 1 batch vài phút, không dùng timeout mặc định (AC-12)
KEY_ENV = "NTT_TRANSLATE_KEY"
URL_ENV = "NTT_TRANSLATE_URL"

# FEAT-031: dịch để lồng tiếng
PACE = {"vlog": 3.8, "product": 4.6}  # âm tiết/giây theo loại video (BR-3)
DEFAULT_STYLE = "vlog"
PERSONAS = ("mình", "tôi", "tớ", "tui", "bọn mình")  # khớp danh sách trong prompt của server
DEFAULT_PERSONA = "mình"
PRONOUN = re.compile(r"\b(?:bọn mình|mình|tôi|tớ|tui|cậu)\b")
NOT_PRONOUN = re.compile(r"\b(?:tự mình|một mình|tôi luyện)\b")


class TranslationError(ValueError):
    pass


def write_to_translate(segments, path):
    with open(path, "w", encoding="utf-8") as f:
        for s in segments:
            f.write(f"{s['index']}|{s['text'].replace(chr(10), ' ')}\n")


def parse_pipe_file(path):
    """index|text mỗi dòng → {index: text}. Lỗi định dạng / trùng index báo kèm số dòng."""
    out, errors = {}, []
    with open(path, encoding="utf-8-sig") as f:
        for n, line in enumerate(f, 1):
            line = line.rstrip("\r\n")
            if not line.strip():
                continue
            idx, sep, text = line.partition("|")
            if not sep or not idx.strip().isdigit():
                errors.append(f"dòng {n}: sai định dạng 'index|bản dịch': {line[:60]!r}")
                continue
            i = int(idx)
            if i in out:
                errors.append(f"dòng {n}: index {i} bị lặp")
            out[i] = text.strip()
    if errors:
        raise TranslationError(f"{path}:\n  " + "\n  ".join(errors))
    return out


def validate(translations, segments):
    want = {s["index"] for s in segments}
    have = set(translations)
    problems = []
    if missing := sorted(want - have):
        problems.append(f"thiếu {len(missing)} index: {_short(missing)}")
    if extra := sorted(have - want):
        problems.append(f"thừa {len(extra)} index: {_short(extra)}")
    if empty := sorted(i for i in want & have if not translations[i].strip()):
        problems.append(f"{len(empty)} dòng rỗng: {_short(empty)}")
    if problems:
        raise TranslationError("Bản dịch không khớp segments.json: " + "; ".join(problems))


def _short(xs):
    return ", ".join(map(str, xs[:20])) + (" ..." if len(xs) > 20 else "")


def _norm(text):
    return unicodedata.normalize("NFC", str(text or "")).strip().lower()


def max_syllables(seconds, style):
    """Số âm tiết tối đa của câu dài `seconds` giây, ít nhất 1 (BR-3)."""
    return max(int(round(seconds * PACE[style], 3)), 1)  # round: 4.9999999 do trừ số thực không bị tụt 1 âm tiết


def source_line(seg, style):
    """Đoạn sub → 1 dòng gửi API dịch."""
    return {"index": seg["index"], "text": seg["text"], "maxSyllables": max_syllables(seg["end"] - seg["start"], style)}


def wrong_pronoun(text, persona):
    """Câu có đại từ khác xưng hô đã chọn cho video không (BR-1)."""
    return any(p != persona for p in PRONOUN.findall(NOT_PRONOUN.sub(" ", _norm(text))))


def lost_verb(item):
    """Câu bị rút gọn mà động từ AI khai trống hoặc không có trong câu (BR-2). Server cũ không trả cờ → bình thường."""
    verb = _norm(item.get("verb"))
    return bool(item.get("trimmed")) and not (
        verb and re.search(rf"(?<!\w){re.escape(verb)}(?!\w)", _norm(item["text"])))


class FatalTranslationError(TranslationError):
    """Lỗi không nên thử lại (thiếu cấu hình, khoá sai, hết quota dịch…)."""


def _server_caller(server_url, key, target_lang, timeout=DEFAULT_TIMEOUT):
    """POST từng batch lên API dịch của server (qua VPN) → {"items": [{index, text}]}.

    400/401/503 → FatalTranslationError (không thử lại); mạng, quá thời gian, 502/5xx khác → TranslationError.
    Không bao giờ ghi khoá vào log/thông báo lỗi (BR-9)."""
    if not server_url:
        raise FatalTranslationError(f"Chưa cấu hình URL server dịch: đặt translate.server_url trong config.yaml "
                                    f"hoặc biến môi trường {URL_ENV}")
    if not key:
        raise FatalTranslationError(f"Thiếu khoá server dịch: đặt biến môi trường {KEY_ENV}")
    url = server_url.rstrip("/") + API_PATH
    headers = {"Content-Type": "application/json; charset=utf-8", "X-Internal-Key": key}

    def call(items, persona=None, context=None):
        payload = {"targetLang": target_lang, "items": items}
        if persona:
            payload["persona"] = persona
        if context:
            payload["context"] = context
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            detail = _error_detail(e)
            if e.code == 401:
                raise FatalTranslationError(f"Server dịch từ chối khoá (401): kiểm tra biến {KEY_ENV}")
            if e.code == 503:
                raise FatalTranslationError(f"Server dịch hết quota dịch (503): {detail}")
            if e.code == 400:
                raise FatalTranslationError(f"Server dịch từ chối request (400): {detail}")
            raise TranslationError(f"Server dịch lỗi HTTP {e.code}: {detail}")
        except urllib.error.URLError as e:
            if isinstance(e.reason, (TimeoutError, socket.timeout)):
                raise TranslationError(f"Server dịch quá thời gian {timeout}s không trả lời")
            raise TranslationError(f"Không gọi được server dịch {url} (VPN đã bật?): {e.reason!r}")
        except (TimeoutError, socket.timeout):
            raise TranslationError(f"Server dịch quá thời gian {timeout}s không trả lời")
        except (OSError, http.client.HTTPException) as e:
            raise TranslationError(f"Không gọi được server dịch {url}: {e!r}")

    return call


def _error_detail(e):
    try:
        return json.loads(e.read().decode("utf-8")).get("message") or e.reason
    except (OSError, ValueError, AttributeError):
        return e.reason


def rewrite(lines, persona, target_lang="tiếng Việt", server_url=None, timeout=DEFAULT_TIMEOUT):
    """Viết lại các câu Việt `draft` theo xưng hô và maxSyllables → {index: dòng kết quả}.
    Mỗi lượt ≤ 50 dòng gọi đúng một lần; lỗi → giữ câu cũ và ghi cảnh báo (D-7)."""
    out = {ln["index"]: {"index": ln["index"], "text": ln["draft"]} for ln in lines}
    for start in range(0, len(lines), MAX_BATCH):
        batch = lines[start:start + MAX_BATCH]
        try:
            call = _server_caller(os.getenv(URL_ENV) or server_url, os.getenv(KEY_ENV), target_lang, timeout)
            got = {it["index"]: it for it in call(batch, persona)["items"]}
            validate({i: it["text"] for i, it in got.items()}, batch)
            out.update(got)
        except (ValueError, KeyError, TypeError, AttributeError) as e:  # gồm TranslationError, JSON hỏng
            log.warning("Viết lại %d câu lỗi → giữ câu cũ: %s", len(batch), e)
    return out


def _fix_lines(segments, result, persona, style, **server):
    """BR-5: sửa một lượt các câu lệch xưng hô hoặc mất động từ; vẫn lỗi thì dùng luôn câu đó."""
    def bad(s):
        item = result[s["index"]]
        return wrong_pronoun(item["text"], persona) or lost_verb(item)

    todo = [s for s in segments if bad(s)]
    if not todo:
        return
    log.info("Sửa %d câu lệch xưng hô hoặc mất động từ", len(todo))
    result.update(rewrite([{**source_line(s, style), "draft": result[s["index"]]["text"]} for s in todo], persona, **server))
    if still := [s["index"] for s in todo if bad(s)]:
        log.warning("%d câu sửa rồi vẫn lệch xưng hô hoặc mất động từ, dùng luôn: %s", len(still), _short(still))


def translate_auto(segments, target_lang="tiếng Việt", batch_size=50, retries=3, progress=None,
                   server_url=None, timeout=DEFAULT_TIMEOUT, style=DEFAULT_STYLE):
    """Dịch qua API dịch của server (ai-integration-service, Gemini), từng batch ≤ 50 dòng (BR-1).
    → ({index: bản dịch}, xưng hô của cả video; "" khi server cũ chưa hỗ trợ xưng hô)."""
    server_url = os.getenv(URL_ENV) or server_url
    call = _server_caller(server_url, os.getenv(KEY_ENV), target_lang, timeout)
    log.info("Dịch qua server: %s", server_url)
    batch_size = min(batch_size, MAX_BATCH)

    result, persona = {}, ""
    for start in range(0, len(segments), batch_size):
        batch = segments[start:start + batch_size]
        want = {s["index"] for s in batch}
        items = [source_line(s, style) for s in batch]
        context = [result[s["index"]]["text"] for s in segments[max(start - 2, 0):start]]
        for attempt in range(1, retries + 1):
            try:
                reply = call(items, persona or "auto", context)
                got = {it["index"]: it for it in reply["items"]}
                validate({i: it["text"] for i, it in got.items()}, batch)
                result.update(got)
                if not persona and "persona" in reply:  # server cũ không trả persona → không sửa, không rút gọn thêm
                    persona = _norm(reply["persona"])
                    persona = persona if persona in PERSONAS else DEFAULT_PERSONA
                break
            except FatalTranslationError:
                raise
            except (TranslationError, json.JSONDecodeError, StopIteration, KeyError, TypeError) as e:
                log.warning("Batch %d-%d lần %d lỗi: %s", min(want), max(want), attempt, e)
                if attempt == retries:
                    raise TranslationError(f"Dịch batch index {min(want)}-{max(want)} thất bại sau {retries} lần: {e}")
        if progress:
            progress.update(len(batch))
    if persona:
        _fix_lines(segments, result, persona, style, target_lang=target_lang, server_url=server_url, timeout=timeout)
    return {i: it["text"] for i, it in result.items()}, persona


def write_pipe_file(translations, path):
    with open(path, "w", encoding="utf-8") as f:
        for i in sorted(translations):
            # bản dịch có xuống dòng → nối bằng dấu cách, giữ 1 dòng index|bản dịch (TC-20)
            text = re.sub(r"\s*[\r\n]+\s*", " ", translations[i]).strip()
            f.write(f"{i}|{text}\n")
