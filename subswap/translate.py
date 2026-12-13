"""Bước 3–4: xuất file dịch, đọc/validate bản dịch, dịch tự động bằng Claude."""
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

log = logging.getLogger(__name__)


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


SCHEMA = {
    "type": "object",
    "properties": {"items": {"type": "array", "items": {
        "type": "object",
        "properties": {"index": {"type": "integer"}, "text": {"type": "string"}},
        "required": ["index", "text"], "additionalProperties": False}}},
    "required": ["items"], "additionalProperties": False,
}


def system_prompt(target_lang):
    # BR-12: dịch đủ ý, không tóm tắt/rút gọn
    return (f"Bạn dịch phụ đề video ngắn từ tiếng Trung sang {target_lang}, tự nhiên, dịch sát nghĩa, đủ ý, "
            "không tóm tắt, không rút gọn, không bỏ chi tiết. "
            "Mỗi phần tử đầu vào là 1 câu sub độc lập kèm index. Trả về đúng từng index đã nhận, "
            "không gộp, không tách, không bỏ dòng, không thêm dòng. Text OCR có thể sai vài chữ — đoán theo ngữ cảnh.")


class FatalTranslationError(TranslationError):
    """Lỗi không nên thử lại (key sai, hết credit, chưa đăng nhập…)."""


def claude_cli():
    """Đường dẫn Claude Code CLI (`claude`) — CLAUDE_BIN ghi đè; None nếu không tìm thấy."""
    found = os.getenv("CLAUDE_BIN") or shutil.which("claude")
    if found:
        return found
    local = Path.home() / ".local" / "bin" / ("claude.exe" if os.name == "nt" else "claude")
    return str(local) if local.exists() else None


def _cli_caller(system, model, exe):
    """Claude Code CLI đã đăng nhập (`claude` → /login) — dùng gói Claude của máy, không cần API key."""
    base = [exe, "-p", "--output-format", "json", "--model", model, "--tools", "",
            "--no-session-persistence", "--setting-sources", "",
            "--system-prompt", system, "--json-schema", json.dumps(SCHEMA)]
    env = {k: v for k, v in os.environ.items() if k not in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")}

    def call(payload):
        try:
            p = subprocess.run(base, input=payload, capture_output=True, text=True, encoding="utf-8",
                               timeout=600, env=env, cwd=tempfile.gettempdir(),
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except subprocess.TimeoutExpired:
            raise TranslationError("Claude CLI quá 10 phút không trả lời")
        try:
            out = json.loads(p.stdout)
        except json.JSONDecodeError:
            msg = (p.stderr or p.stdout).strip()[-500:]
            if re.search(r"log ?in|auth|credential", msg, re.I):
                raise FatalTranslationError(f"Claude CLI chưa đăng nhập — mở terminal chạy `claude` rồi /login. ({msg})")
            raise TranslationError(f"Claude CLI lỗi (exit {p.returncode}): {msg}")
        if out.get("is_error") or out.get("subtype") != "success":
            msg = str(out.get("result") or out.get("subtype"))
            if re.search(r"log ?in|auth|credential|usage limit|limit reached", msg, re.I):
                raise FatalTranslationError(f"Claude CLI: {msg}")
            raise TranslationError(f"Claude CLI: {msg}")
        if out.get("structured_output") is not None:
            return out["structured_output"]
        return json.loads(out["result"])

    return call


def translate_auto(segments, target_lang="tiếng Việt", batch_size=50, retries=3, progress=None):
    # Luôn dịch bằng Claude Code CLI đã đăng nhập trên máy — không dùng API key
    exe = claude_cli()
    if not exe:
        raise TranslationError("Không tìm thấy Claude Code CLI (`claude`) — cài Claude Code rồi chạy `claude` → /login")
    call = _cli_caller(system_prompt(target_lang), os.getenv("LLM_MODEL", "opus"), exe)
    log.info("Dịch bằng Claude Code CLI: %s", exe)

    result = {}
    for start in range(0, len(segments), batch_size):
        batch = segments[start:start + batch_size]
        want = {s["index"] for s in batch}
        payload = json.dumps([{"index": s["index"], "text": s["text"]} for s in batch], ensure_ascii=False)
        for attempt in range(1, retries + 1):
            try:
                got = {it["index"]: it["text"] for it in call(payload)["items"]}
                validate(got, batch)
                result.update(got)
                break
            except FatalTranslationError:
                raise
            except (TranslationError, json.JSONDecodeError, StopIteration, KeyError, TypeError) as e:
                log.warning("Batch %d-%d lần %d lỗi: %s", min(want), max(want), attempt, e)
                if attempt == retries:
                    raise TranslationError(f"Dịch batch index {min(want)}-{max(want)} thất bại sau {retries} lần: {e}")
        if progress:
            progress.update(len(batch))
    return result


def write_pipe_file(translations, path):
    with open(path, "w", encoding="utf-8") as f:
        for i in sorted(translations):
            f.write(f"{i}|{translations[i]}\n")
