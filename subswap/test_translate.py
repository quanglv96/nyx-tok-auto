"""FEAT-018: dịch sub qua API server (server HTTP giả cục bộ). Chạy: python -m unittest test_translate (trong subswap/)."""
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import translate as tr  # noqa: E402

KEY = "test-key-9f3a"


class FakeServer:
    """Server dịch giả: mỗi request lấy 1 hành vi trong `script` (hành vi cuối dùng lại), ghi lại request."""

    def __init__(self, *script):
        self.script = list(script) or [("ok",)]
        self.requests = []
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])).decode("utf-8"))
                fake.requests.append({"path": self.path, "key": self.headers.get("X-Internal-Key"), "body": body})
                step = fake.script[min(len(fake.requests), len(fake.script)) - 1]
                kind = step[0]
                if kind == "sleep":
                    time.sleep(step[1])
                    kind = "ok"
                if kind == "ok":
                    items = [{"index": it["index"], "text": "VI " + it["text"]} for it in body["items"]]
                    self._send(200, {"items": items})
                elif kind == "items":
                    self._send(200, {"items": step[1]})
                else:
                    self._send(kind, {"error": "X", "message": step[1] if len(step) > 1 else "lỗi"})

            def _send(self, code, payload):
                data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                try:
                    self.send_response(code)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:
                    pass  # client đã cắt kết nối (ca quá thời gian)

            def log_message(self, *args):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.httpd.server_port}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def segs(n, start=1):
    return [{"index": i, "text": f"你好{i}", "start": i * 2.0, "end": i * 2.0 + 2} for i in range(start, start + n)]


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class TranslateViaServerTest(unittest.TestCase):
    def setUp(self):
        env = {k: v for k, v in os.environ.items() if k not in (tr.KEY_ENV, tr.URL_ENV)}
        env[tr.KEY_ENV] = KEY
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def server(self, *script):
        s = FakeServer(*script)
        self.addCleanup(s.close)
        return s

    def counting_urlopen(self):
        return mock.patch("translate.urllib.request.urlopen", wraps=urllib.request.urlopen)

    # TC-1, TC-2
    def test_120_lines_are_sent_in_3_batches_with_key_and_target_lang_and_key_never_logged(self):
        s = self.server()
        with self.assertLogs("translate", level="DEBUG") as logs:
            res, *_ = tr.translate_auto(segs(120), "tiếng Việt", 50, 3, server_url=s.url)
        self.assertEqual([len(r["body"]["items"]) for r in s.requests], [50, 50, 20])
        self.assertEqual(sorted(res), list(range(1, 121)))
        self.assertEqual(res[7], "VI 你好7")
        for r in s.requests:
            self.assertEqual(r["path"], tr.API_PATH)
            self.assertEqual(r["key"], KEY)
            self.assertEqual(r["body"]["targetLang"], "tiếng Việt")
        self.assertNotIn(KEY, "\n".join(logs.output))

    def test_batch_size_above_server_limit_is_capped_at_50(self):
        s = self.server()
        tr.translate_auto(segs(60), batch_size=200, server_url=s.url)
        self.assertEqual([len(r["body"]["items"]) for r in s.requests], [50, 10])

    def test_env_url_overrides_config_url(self):
        s = self.server()
        with mock.patch.dict(os.environ, {tr.URL_ENV: s.url}):
            tr.translate_auto(segs(1), server_url="http://127.0.0.1:1")
        self.assertEqual(len(s.requests), 1)

    # TC-3
    def test_translates_without_claude_cli_in_path(self):
        s = self.server()
        with mock.patch.dict(os.environ, {"PATH": "", "CLAUDE_BIN": ""}):
            res, *_ = tr.translate_auto(segs(3), server_url=s.url)
        self.assertEqual(len(res), 3)

    # TC-6
    def test_connection_refused_every_time_retries_then_raises(self):
        url = f"http://127.0.0.1:{free_port()}"
        with self.counting_urlopen() as urlopen, self.assertLogs("translate", level="WARNING") as logs:
            with self.assertRaises(tr.TranslationError) as ctx:
                tr.translate_auto(segs(2), retries=3, server_url=url)
        self.assertNotIsInstance(ctx.exception, tr.FatalTranslationError)
        self.assertEqual(urlopen.call_count, 3)
        self.assertIn("Không gọi được server dịch", str(ctx.exception))
        self.assertIn("index 1-2", str(ctx.exception))
        self.assertIn("ConnectionRefusedError", "\n".join(logs.output))  # giữ nguyên nhân gốc

    # TC-7
    def test_network_error_then_success_completes_batch(self):
        s = self.server()
        real = urllib.request.urlopen
        calls = []

        def flaky(*a, **kw):
            calls.append(1)
            if len(calls) == 1:
                raise urllib.error.URLError(ConnectionResetError(10054, "reset"))
            return real(*a, **kw)

        with mock.patch("translate.urllib.request.urlopen", side_effect=flaky):
            res, *_ = tr.translate_auto(segs(2), retries=3, server_url=s.url)
        self.assertEqual(len(calls), 2)
        self.assertEqual(sorted(res), [1, 2])

    # TC-8
    def test_missing_server_url_fails_before_any_network_call(self):
        with self.counting_urlopen() as urlopen:
            with self.assertRaises(tr.FatalTranslationError) as ctx:
                tr.translate_auto(segs(2), server_url="")
        self.assertIn("server_url", str(ctx.exception))
        urlopen.assert_not_called()

    # TC-10
    def test_wrong_key_401_calls_once_and_stops(self):
        s = self.server((401,))
        with self.assertRaises(tr.FatalTranslationError) as ctx:
            tr.translate_auto(segs(2), retries=3, server_url=s.url)
        self.assertEqual(len(s.requests), 1)
        self.assertIn(tr.KEY_ENV, str(ctx.exception))
        self.assertNotIn(KEY, str(ctx.exception))

    # TC-11
    def test_missing_key_env_fails_before_any_network_call(self):
        s = self.server()
        del os.environ[tr.KEY_ENV]
        with self.assertRaises(tr.FatalTranslationError) as ctx:
            tr.translate_auto(segs(2), server_url=s.url)
        self.assertIn(tr.KEY_ENV, str(ctx.exception))
        self.assertEqual(s.requests, [])

    def test_bad_request_400_stops_without_retry(self):
        s = self.server((400, "items must have at most 50 lines"))
        with self.assertRaises(tr.FatalTranslationError) as ctx:
            tr.translate_auto(segs(2), retries=3, server_url=s.url)
        self.assertEqual(len(s.requests), 1)
        self.assertIn("at most 50", str(ctx.exception))

    # TC-16
    def test_extra_index_or_blank_line_is_retried_then_reports_index_range(self):
        s = self.server(("items", [{"index": 5, "text": "a"}, {"index": 6, "text": "b"}, {"index": 99, "text": "c"}]),
                        ("items", [{"index": 5, "text": "a"}, {"index": 6, "text": " "}]))
        with self.assertRaises(tr.TranslationError) as ctx:
            tr.translate_auto(segs(2, start=5), retries=3, server_url=s.url)
        self.assertEqual(len(s.requests), 3)
        self.assertIn("index 5-6", str(ctx.exception))
        self.assertIn("rỗng", str(ctx.exception))

    def test_502_bad_gemini_result_is_retried_then_succeeds(self):
        s = self.server((502, "Gemini result mismatch: missing=[2]"), ("ok",))
        res, *_ = tr.translate_auto(segs(2), retries=3, server_url=s.url)
        self.assertEqual(len(s.requests), 2)
        self.assertEqual(sorted(res), [1, 2])

    # TC-17
    def test_quota_exhausted_503_calls_once_and_reports_quota(self):
        s = self.server((503, "all keys exhausted"))
        with self.assertRaises(tr.FatalTranslationError) as ctx:
            tr.translate_auto(segs(2), retries=3, server_url=s.url)
        self.assertEqual(len(s.requests), 1)
        self.assertIn("hết quota dịch", str(ctx.exception))

    # TC-18 (thu nhỏ: chờ 0,5 s với timeout 3 s)
    def test_slow_response_within_timeout_is_received(self):
        s = self.server(("sleep", 0.5))
        res, *_ = tr.translate_auto(segs(2), retries=1, server_url=s.url, timeout=3)
        self.assertEqual(sorted(res), [1, 2])

    # TC-19 (thu nhỏ: chờ 1,5 s với timeout 0,3 s)
    def test_response_slower_than_timeout_is_retried_then_reports_timeout(self):
        s = self.server(("sleep", 1.5))
        with self.assertRaises(tr.TranslationError) as ctx:
            tr.translate_auto(segs(1), retries=2, server_url=s.url, timeout=0.3)
        self.assertEqual(len(s.requests), 2)
        self.assertIn("quá thời gian", str(ctx.exception))

    def test_default_timeout_is_600_seconds(self):
        self.assertEqual(tr.DEFAULT_TIMEOUT, 600)


class PipeFileTest(unittest.TestCase):
    # TC-20
    def test_translation_with_pipe_and_newline_round_trips_as_one_line(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "translated.txt"
            tr.write_pipe_file({2: "Dòng một\r\nDòng hai", 1: "A | B"}, path)
            self.assertEqual(path.read_text(encoding="utf-8"), "1|A | B\n2|Dòng một Dòng hai\n")
            self.assertEqual(tr.parse_pipe_file(path), {1: "A | B", 2: "Dòng một Dòng hai"})

    def test_plain_translation_is_unchanged(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "translated.txt"
            tr.write_pipe_file({1: "Xin chào, bạn khỏe không?"}, path)
            self.assertEqual(path.read_text(encoding="utf-8"), "1|Xin chào, bạn khỏe không?\n")


try:
    import main as mainmod  # cần yaml, tqdm (requirements.txt của subswap)
except ImportError:
    mainmod = None


class FakeJob:
    def __init__(self, d, segments, mode="auto"):
        self.dir = Path(d)
        self.video = self.dir / "v.mp4"
        self.cfg = {"translate": {"mode": mode, "batch_size": 50, "retries": 3, "target_lang": "tiếng Việt",
                                  "server_url": "http://srv", "timeout": 600}}
        self._segments = segments
        self.state = {}
        self.marked = []

    def segments(self):
        return self._segments

    def mark(self, step):
        self.marked.append(step)


@unittest.skipIf(mainmod is None, "thiếu yaml/tqdm")
class StepTranslateTest(unittest.TestCase):
    def run_step(self, segments, existing=None, mode=None, cfg_mode="auto"):
        with tempfile.TemporaryDirectory() as d:
            job = FakeJob(d, segments, cfg_mode)
            if existing is not None:
                (job.dir / "translated.txt").write_text(existing, encoding="utf-8")
            with mock.patch.object(mainmod.tr, "translate_auto",
                                   side_effect=lambda s, *a, **k: (
                                       {x["index"]: "VI" for x in s}, "mình", {"relation": "", "consistent": None})) as auto:
                mainmod.step_translate(job, mode)
            return job, auto, (job.dir / "translated.txt").read_text(encoding="utf-8")

    # TC-1 (main)
    def test_missing_translated_file_is_translated_via_server_and_marked(self):
        job, auto, text = self.run_step(segs(2))
        auto.assert_called_once()
        self.assertEqual(auto.call_args.args[5:], ("http://srv", 600))
        self.assertEqual(text, "1|VI\n2|VI\n")
        self.assertEqual(job.marked, ["translate"])

    # TC-4
    def test_existing_translated_file_is_only_validated(self):
        job, auto, _ = self.run_step(segs(2), existing="1|Một\n2|Hai\n")
        auto.assert_not_called()
        self.assertEqual(job.marked, ["translate"])

    def test_existing_invalid_file_still_fails_validation(self):
        with self.assertRaises(tr.TranslationError):
            self.run_step(segs(2), existing="1|Một\n")

    # TC-5
    def test_job_without_sub_writes_empty_file_without_calling_server(self):
        job, auto, text = self.run_step([])
        auto.assert_not_called()
        self.assertEqual(text, "")
        self.assertEqual(job.marked, ["translate"])

    # D-4: mode manual không còn chờ dịch tay
    def test_manual_mode_also_translates_via_server(self):
        job, auto, _ = self.run_step(segs(1), mode="manual", cfg_mode="manual")
        auto.assert_called_once()
        self.assertEqual(job.marked, ["translate"])

    # TC-6 (main): lỗi dịch nổi lên, job chưa mark translate
    def test_translation_error_propagates_and_step_is_not_marked(self):
        with tempfile.TemporaryDirectory() as d:
            job = FakeJob(d, segs(1))
            with mock.patch.object(mainmod.tr, "translate_auto", side_effect=tr.TranslationError("Không gọi được")):
                with self.assertRaises(tr.TranslationError):
                    mainmod.step_translate(job)
            self.assertEqual(job.marked, [])
            self.assertFalse((job.dir / "translated.txt").exists())


if __name__ == "__main__":
    unittest.main()
