"""FEAT-031: xưng hô, số âm tiết, đọc thử và tốc độ từng câu. Chạy trong subswap: python -m unittest test_fit"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dub  # noqa: E402
import main  # noqa: E402
import test_translate as tt  # noqa: E402
import translate as tr  # noqa: E402

DC = {"enabled": True, "vieneu_voice": "Mai Anh", "voice": "vi-VN-HoaiMyNeural", "bg_volume": 0.15}


def seg(index, start=0.0, end=2.0, text="你好"):
    return {"index": index, "text": text, "start": start, "end": end}


class FakeApi:
    """Thay _server_caller: mỗi lần gọi lấy 1 hàm (items, persona) → reply hoặc ném lỗi; hàm cuối dùng lại."""

    def __init__(self, *replies):
        self.replies, self.calls = replies, []

    def __call__(self, *_a, **_k):
        def call(items, persona=None, context=None):
            self.calls.append({"items": items, "persona": persona, "context": context})
            return self.replies[min(len(self.calls), len(self.replies)) - 1](items, persona)
        return call


def reply(text, persona="mình", **flags):
    return lambda items, _p: {"persona": persona, "items": [
        {"index": it["index"], "text": text(it) if callable(text) else text, **flags} for it in items]}


def fail(*_a):
    raise tr.FatalTranslationError("hết quota")


class RulesTest(unittest.TestCase):
    def test_tc1_tc2_max_syllables_follow_style_and_never_below_one(self):
        self.assertEqual(tr.max_syllables(2, "vlog"), 7)
        self.assertEqual(tr.max_syllables(2, "product"), 9)
        self.assertEqual(tr.max_syllables(0.2, "vlog"), 1)
        self.assertEqual(tr.max_syllables(4.999999999, "vlog"), 19)

    def test_ac2_tc3_only_other_pronouns_are_reported(self):
        for text in ("Tôi đi chợ", "Bọn mình đi", "Cậu xem này"):
            self.assertTrue(tr.wrong_pronoun(text, "mình"), text)
        for text in ("Mình ăn tối", "Thép tôi luyện", "Bạn và em cùng xem"):
            self.assertFalse(tr.wrong_pronoun(text, "mình"), text)
        for text in ("Tôi tự mình làm", "Tôi ở một mình"):
            self.assertFalse(tr.wrong_pronoun(text, "tôi"), text)
        self.assertTrue(tr.wrong_pronoun("Tôi thấy mình vui", "tôi"))

    def test_ac3_tc9_tc10_lost_verb(self):
        self.assertTrue(tr.lost_verb({"text": "Nồi chiên không dầu", "trimmed": True, "verb": ""}))
        self.assertTrue(tr.lost_verb({"text": "Nồi chiên không dầu", "trimmed": True, "verb": "mua"}))
        self.assertTrue(tr.lost_verb({"text": "Việc làm", "trimmed": True, "verb": "là"}))
        self.assertFalse(tr.lost_verb({"text": "Mình mua nồi", "trimmed": True, "verb": "Mua"}))
        self.assertFalse(tr.lost_verb({"text": "Nồi chiên không dầu", "trimmed": False, "verb": ""}))
        self.assertFalse(tr.lost_verb({"text": "Nồi chiên không dầu"}))


class TranslateTest(unittest.TestCase):
    def translate(self, api, segments, **kw):
        with mock.patch.object(tr, "_server_caller", api):
            return tr.translate_auto(segments, server_url="http://x", **kw)

    def test_ac1_request_carries_max_syllables_of_style(self):
        for style, want in (("vlog", 7), ("product", 9)):
            api = FakeApi(reply("Chào"))
            self.translate(api, [seg(1)], style=style)
            self.assertEqual(api.calls[0]["items"][0]["maxSyllables"], want)

    def test_ac7_second_batch_keeps_persona_and_last_two_lines(self):
        api = FakeApi(reply(lambda it: f"Câu {it['index']}", persona="tôi"))
        _res, persona = self.translate(api, [seg(i, i * 2.0, i * 2.0 + 2) for i in range(1, 61)])
        self.assertEqual(persona, "tôi")
        self.assertEqual([(c["persona"], c["context"]) for c in api.calls],
                         [("auto", []), ("tôi", ["Câu 49", "Câu 50"])])

    def test_tc11_blank_or_unknown_persona_becomes_minh(self):
        for value in ("", None, "trẫm"):
            self.assertEqual(self.translate(FakeApi(reply("Chào", persona=value)), [seg(1)])[1], "mình")

    def test_ac2_wrong_pronoun_is_rewritten_once(self):
        api = FakeApi(reply(lambda it: "Tôi đi" if it["index"] == 1 else "Mình về"), reply("Mình đi"))
        res, _ = self.translate(api, [seg(1), seg(2)])
        self.assertEqual(res, {1: "Mình đi", 2: "Mình về"})
        self.assertEqual(len(api.calls), 2)
        self.assertEqual(api.calls[1]["persona"], "mình")
        self.assertEqual(api.calls[1]["items"], [{"index": 1, "text": "你好", "maxSyllables": 7, "draft": "Tôi đi"}])

    def test_ac3_line_without_verb_is_rewritten(self):
        api = FakeApi(reply("Nồi chiên không dầu", trimmed=True, verb=""), reply("Mình mua nồi", trimmed=True, verb="mua"))
        self.assertEqual(self.translate(api, [seg(1)])[0], {1: "Mình mua nồi"})

    def test_tc4_still_wrong_after_rewrite_warns_and_is_used(self):
        api = FakeApi(reply("Tôi đi"), reply("Tôi đi rồi"))
        with self.assertLogs("translate", "WARNING") as logs:
            res, _ = self.translate(api, [seg(1)])
        self.assertEqual((res, len(api.calls)), ({1: "Tôi đi rồi"}, 2))
        self.assertIn("vẫn lệch", logs.output[0])

    def test_tc7_rewrite_error_keeps_first_translation(self):
        with self.assertLogs("translate", "WARNING"):
            self.assertEqual(self.translate(FakeApi(reply("Tôi đi"), fail), [seg(1)])[0], {1: "Tôi đi"})

    def test_rewrite_splits_into_batches_of_50(self):
        api = FakeApi(reply("Mình đi"))
        with mock.patch.object(tr, "_server_caller", api):
            out = tr.rewrite([{"index": i, "text": "好", "draft": "Tôi đi", "maxSyllables": 3} for i in range(60)], "mình")
        self.assertEqual([len(c["items"]) for c in api.calls], [50, 10])
        self.assertEqual(len(out), 60)

    def test_tc8_old_server_without_persona_translates_and_skips_rewrite(self):
        server = tt.FakeServer(("items", [{"index": 1, "text": "Tôi đi"}]))
        self.addCleanup(server.close)
        with mock.patch.dict(os.environ, {tr.KEY_ENV: "k", tr.URL_ENV: server.url}):
            self.assertEqual(tr.translate_auto([seg(1)]), ({1: "Tôi đi"}, ""))
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(server.requests[0]["body"]["persona"], "auto")
        self.assertNotIn("context", server.requests[0]["body"])


class PaceTest(unittest.TestCase):
    def test_ac5_ac8_tc6_tc16_pace_by_ratio(self):
        for ratio, cap, want in ((1.0, 1.35, 1), (1.08, 1.35, 1), (1.15, 1.35, 1.08), (1.2, 1.35, 1.08),
                                 (1.3, 1.35, 1.3), (1.6, 1.35, 1.35), (1.6, 1.3, 1.3)):
            self.assertEqual(dub.pace(ratio, cap), want, ratio)

    def tempos(self, ratios, seconds=2.0, **dc):
        """Ghép các câu liền nhau có tỉ lệ cho trước → tốc độ đã đọc từng câu."""
        segs = [seg(i, i * seconds, (i + 1) * seconds) for i in range(len(ratios))]
        used = {i: 1.0 for i in range(len(ratios))}

        def decode(path, tempo=1.0):
            i = int(Path(path).stem)
            used[i] = tempo
            return np.full(int(ratios[i] * seconds * dub.SR / tempo), 0.5, dtype=np.float32)

        def synth(texts, clips, st, progress=None):
            return {i: Path(f"{i}.wav") for i in texts}, "vieneu:Mai Anh", 1.0

        with mock.patch.object(dub, "synthesize", synth), mock.patch.object(dub, "decode", decode):
            dub.build_track(segs, {i: "a" for i in used}, len(ratios) * seconds + 5, tempfile.mkdtemp(), {**DC, **dc})
        return list(used.values())

    def test_ac5_ac8_tc16_track_uses_pace_of_each_line(self):
        self.assertEqual(self.tempos([1.15]), [1.08])
        self.assertEqual(self.tempos([1.0, 1.3]), [1.0, 1.3])
        self.assertEqual(self.tempos([1.6]), [1.35])
        self.assertEqual(self.tempos([1.6], clarity="very_clear"), [1.3])

    def test_tc17_late_voice_reads_faster_than_108_within_cap(self):
        got = self.tempos([1.15] * 12)
        self.assertEqual(got[0], 1.08)
        self.assertGreater(max(got), 1.08)
        self.assertLessEqual(max(got), 1.35)

    def test_measure_returns_ratio_and_skips_long_titles(self):
        synth = mock.Mock(side_effect=lambda texts, *_a: ({i: Path(f"{i}.wav") for i in texts}, "x", 1.0))
        with mock.patch.object(dub, "synthesize", synth), \
                mock.patch.object(dub, "decode", lambda *_a: np.full(int(2.6 * dub.SR), 0.5, dtype=np.float32)):
            got = dub.measure([seg(1), seg(2, 0, 30)], {1: "a", 2: "b"}, tempfile.mkdtemp(), DC)
        self.assertEqual(got, {1: 1.3})


class FitTest(unittest.TestCase):
    DRAFT = "Mình rất là thích cái nồi này lắm luôn"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        cfg = {"work_dir": Path(self.tmp.name), "dub": dict(DC),
               "translate": {"target_lang": "tiếng Việt", "style": "vlog"}}
        self.job = main.Job("clip.mp4", cfg)
        self.job.segments_path.write_text(main.json.dumps({"segments": [seg(1, 0, 2.7)]}), encoding="utf-8")  # tối đa 10
        self.path = self.job.dir / "translated.txt"
        tr.write_pipe_file({1: self.DRAFT}, self.path)
        self.job.state["persona"] = "mình"
        self.job.state["done"] = ["extract", "translate"]
        self.rendered, self.render_error = [], None

    def run_all(self, api, ratio=1.3, **args):
        def render(job, *_a):
            if self.render_error:
                raise self.render_error
            self.rendered.append(tr.parse_pipe_file(self.path)[1])
            job.mark("render")

        self.measure = mock.Mock(return_value={1: ratio})
        self.dub_step = mock.Mock()
        with mock.patch.object(tr, "_server_caller", api), mock.patch.object(dub, "measure", self.measure), \
                mock.patch.object(main, "step_render", render), mock.patch.object(main, "step_dub", self.dub_step):
            main.run_all(self.job, main.argparse.Namespace(**args))

    def test_ac4_ac9_long_line_is_shortened_once_before_render(self):
        api = FakeApi(reply("Mình thích nồi này", trimmed=True, verb="thích"))
        self.run_all(api)
        self.assertEqual(len(api.calls), 1)
        self.assertEqual(api.calls[0]["items"][0]["maxSyllables"], 8)
        self.assertEqual(api.calls[0]["items"][0]["draft"], self.DRAFT)
        self.assertEqual(self.rendered, ["Mình thích nồi này"])
        self.dub_step.assert_called_once()

    def test_tc5_ac5_ratio_at_limit_is_not_shortened(self):
        for ratio in (1.25, 1.15):
            self.job.state.pop("fit", None)
            self.job.state["done"] = ["extract", "translate"]
            api = FakeApi(fail)
            self.run_all(api, ratio)
            self.assertEqual(api.calls, [])

    def test_tc7_tc12_error_longer_wrong_pronoun_or_lost_verb_keeps_old_line(self):
        for bad in (fail, reply(self.DRAFT + " nhé"), reply("Tôi thích nồi"), reply("Nồi này", trimmed=True, verb="")):
            self.job.state.pop("fit", None)
            self.job.state["done"] = ["extract", "translate"]
            self.run_all(FakeApi(bad))
            self.assertEqual(self.rendered.pop(), self.DRAFT)

    def test_tc13_render_failure_then_rerun_does_not_shorten_again(self):
        api = FakeApi(reply("Mình thích nồi này"))
        self.render_error = RuntimeError("render hỏng")
        with self.assertRaises(RuntimeError):
            self.run_all(api)
        self.render_error = None
        self.job = main.Job("clip.mp4", self.job.cfg)  # mở lại từ state.json
        self.job.state["done"] = ["extract", "translate"]
        self.run_all(api)
        self.assertEqual(len(api.calls), 1)
        self.measure.assert_not_called()
        self.assertEqual(self.rendered, ["Mình thích nồi này"])

    def test_tc14_dubbing_off_does_not_measure(self):
        self.run_all(FakeApi(fail), no_dub=True)
        self.measure.assert_not_called()
        self.assertEqual(self.rendered, [self.DRAFT])

    def test_tc15_rendered_video_with_new_voice_only_redubs(self):
        self.job.state.update(done=["extract", "translate", "render", "dub"], dub_sig="cũ")
        self.run_all(FakeApi(fail))
        self.measure.assert_not_called()
        self.dub_step.assert_called_once()
        self.assertEqual(tr.parse_pipe_file(self.path), {1: self.DRAFT})

    def test_translation_without_persona_is_not_measured(self):
        self.job.state["persona"] = ""
        self.run_all(FakeApi(fail))
        self.measure.assert_not_called()

    def test_new_translation_saves_persona_and_clears_fit(self):
        self.path.unlink()
        self.job.state["fit"] = True
        self.job.cfg["translate"].update(batch_size=50, retries=1)
        with mock.patch.object(tr, "_server_caller", FakeApi(reply("Tớ đi", persona="tớ"))):
            main.step_translate(self.job)
        state = main.json.loads(self.job.state_path.read_text(encoding="utf-8"))
        self.assertEqual(state["persona"], "tớ")
        self.assertNotIn("fit", state)


if __name__ == "__main__":
    unittest.main()
