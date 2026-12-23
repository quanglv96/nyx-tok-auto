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

    def __call__(self, _url, _key, _lang, _timeout, style=None, fallback=None):
        def call(items, persona=None, context=None, video_context=None):
            self.calls.append({"items": items, "persona": persona, "context": context, "style": style,
                               "fallback": fallback, "video_context": video_context})
            return self.replies[min(len(self.calls), len(self.replies)) - 1](items, persona)
        return call


def reply(text, persona="mình", **flags):
    return lambda items, _p: {"persona": persona, "items": [
        {"index": it["index"], "text": text(it) if callable(text) else text, **flags} for it in items]}


def audited(relation=None, consistent=None, text="Mình đi."):
    """Reply của server mới, kèm quan hệ nhận ra và cờ nhất quán."""
    return lambda items, p: {**reply(text)(items, p), "detectedRelation": relation, "pronounConsistent": consistent}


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
        self.assertFalse(tr.wrong_pronoun("Tụi mình đi chợ", "tụi mình"))
        self.assertTrue(tr.wrong_pronoun("Tôi đi chợ", "mẹ"))

    def test_ac3_tc9_tc10_lost_verb(self):
        self.assertTrue(tr.lost_verb({"text": "Nồi chiên không dầu.", "trimmed": True, "verb": ""}))
        self.assertTrue(tr.lost_verb({"text": "\"Nồi chiên không dầu.\"", "trimmed": True, "verb": "mua"}))
        self.assertTrue(tr.lost_verb({"text": "Việc làm!", "trimmed": True, "verb": "là"}))
        self.assertFalse(tr.lost_verb({"text": "Mình mua nồi.", "trimmed": True, "verb": "Mua"}))
        self.assertFalse(tr.lost_verb({"text": "Nồi chiên không dầu.", "trimmed": False, "verb": ""}))
        self.assertFalse(tr.lost_verb({"text": "Nồi chiên không dầu."}))

    def test_feat032_tc9_run_on_line_is_not_a_cut_sentence(self):
        self.assertFalse(tr.lost_verb({"text": "Nồi chiên không dầu", "trimmed": True, "verb": ""}))

    def test_feat032_tc5_tc6_excess_commas(self):
        self.assertTrue(tr.excess_commas("Hôm nay, mình về, nấu một bát mì."))  # 8 từ
        self.assertTrue(tr.excess_commas("Một, hai, ba bốn năm sáu bảy tám chín."))  # 9 từ
        self.assertFalse(tr.excess_commas("Một, hai, ba bốn năm sáu bảy tám chín mười."))  # 10 từ
        self.assertFalse(tr.excess_commas("Một, hai ba bốn năm sáu bảy tám chín."))
        self.assertFalse(tr.excess_commas("Nặng 1,5 kg, dài 2,5 m"))

    def test_feat032_tc19_tc24_valid_persona(self):
        for value, want in (("Mẹ", "mẹ"), ("bọn mình", "bọn mình"), ("trẫm", "trẫm"), ("", ""), (None, ""), ("auto", ""),
                            ("vợ/chồng", ""), ("mình là người kể", ""), ("a" * 21, "")):
            self.assertEqual(tr.valid_persona(value), want, value)


class TranslateTest(unittest.TestCase):
    def translate(self, api, segments, **kw):
        with mock.patch.object(tr, "_server_caller", api):
            return tr.translate_auto(segments, server_url="http://x", **kw)

    def test_feat032_tc13_style_is_sent_and_only_product_limits_length(self):
        for style, want in (("vlog", None), ("product", 9)):
            api = FakeApi(reply("Chào"))
            self.translate(api, [seg(1, 0.123, 2.123)], style=style)
            self.assertEqual(api.calls[0]["style"], style)
            item = api.calls[0]["items"][0]
            self.assertEqual((item.get("maxSyllables"), item["start"], item["end"]), (want, 0.12, 2.12))

    def test_feat032_tc5_tc7_excess_commas_are_rewritten_once_then_kept_with_warning(self):
        text = "Hôm nay, mình về, nấu mì."
        for second in (reply(text), fail):
            api = FakeApi(reply(text), second)
            with self.assertLogs("translate", "WARNING") as logs:
                self.assertEqual(self.translate(api, [seg(1)])[0], {1: text})
            self.assertEqual((len(api.calls), api.calls[1]["style"]), (2, "vlog"))
            self.assertIn("thừa dấu phẩy", logs.output[-1])

    def test_feat032_tc20_tc22_tc23_dialogue_keeps_role_pronoun(self):
        lines = {1: ("Mình về nhà.", False), 2: ("Tôi yêu mẹ.", True), 3: ("Mình nấu cơm.", False)}

        def translated(items, _p):
            return {"persona": "mình", "items": [
                {"index": i["index"], "text": lines[i["index"]][0], "dialogue": lines[i["index"]][1]} for i in items]}

        api = FakeApi(translated)
        self.translate(api, [seg(1), seg(2), seg(3)])
        self.assertEqual(len(api.calls), 1)
        for flags in ({"dialogue": False}, {}):  # câu kể, hoặc server cũ không báo → kiểm như cũ
            api = FakeApi(reply("Tôi yêu mẹ.", **flags), reply("Mình yêu mẹ.", **flags))
            self.assertEqual(self.translate(api, [seg(1)])[0], {1: "Mình yêu mẹ."})

    def test_feat032_tc19_tc25_tc26_fallback_pronoun(self):
        for fallback, chosen, sent, want in (("Tớ", "", "tớ", "tớ"), ("tớ", "em", "tớ", "em"), ("", "vợ/chồng", "", "mình"),
                                             (None, "mẹ", "", "mẹ"), ("x" * 21, "", "", "mình")):
            api = FakeApi(reply("Chào", persona=chosen))
            self.assertEqual(self.translate(api, [seg(1)], fallback=fallback)[1], want)
            self.assertEqual(api.calls[0]["fallback"], sent)

    def test_feat032_tc18_tc30_relation_and_persona_carry_over_batches_and_rewrite(self):
        many = [seg(i, i * 2.0, i * 2.0 + 2) for i in range(1, 121)]
        api = FakeApi(audited("couple: em gọi\nanh", True), audited("", True), audited(None, True, text="Tôi đi."), reply("Mình đi."))
        _res, _persona, audit = self.translate(api, many)
        self.assertEqual([c["persona"] for c in api.calls], ["auto", "mình", "mình", "mình"])
        self.assertEqual([c["video_context"] for c in api.calls], [""] + ["couple: em gọi anh"] * 3)
        self.assertEqual(audit, {"relation": "couple: em gọi anh", "consistent": True})

    def test_feat032_tc27_tc28_audit_flag_merges_all_batches(self):
        many = [seg(i, i * 2.0, i * 2.0 + 2) for i in range(1, 121)]
        with self.assertLogs("translate", "WARNING") as logs:
            audit = self.translate(FakeApi(audited("x", True), audited("x", False), audited("x", True)), many)[2]
        self.assertIs(audit["consistent"], False)
        self.assertIn("chưa nhất quán", logs.output[-1])
        with mock.patch.object(tr.log, "warning") as warning:
            self.assertEqual(self.translate(FakeApi(reply("Chào")), many)[2], {"relation": "", "consistent": None})
        warning.assert_not_called()

    def test_feat032_tc29_long_relation_is_cut_and_empty_hints_are_not_sent(self):
        server = tt.FakeServer()
        self.addCleanup(server.close)
        tr._server_caller(server.url, "k", "tiếng Việt", 5, "vlog", "mình")([{"index": 1, "text": "好"}], "em", [], "a" * 400)
        tr._server_caller(server.url, "k", "tiếng Việt", 5)([{"index": 1, "text": "好"}])
        full, bare = (r["body"] for r in server.requests)
        self.assertEqual((full["videoContext"], full["channelFallbackPronoun"], full["style"]), ("a" * 300, "mình", "vlog"))
        self.assertEqual(set(bare), {"targetLang", "items"})

    def test_ac7_second_batch_keeps_persona_and_last_two_lines(self):
        api = FakeApi(reply(lambda it: f"Câu {it['index']}", persona="tôi"))
        _res, persona, _audit = self.translate(api, [seg(i, i * 2.0, i * 2.0 + 2) for i in range(1, 61)])
        self.assertEqual(persona, "tôi")
        self.assertEqual([(c["persona"], c["context"]) for c in api.calls],
                         [("auto", []), ("tôi", ["Câu 49", "Câu 50"])])

    def test_tc11_blank_or_invalid_persona_becomes_minh(self):
        for value in ("", None, "vợ/chồng"):
            self.assertEqual(self.translate(FakeApi(reply("Chào", persona=value)), [seg(1)])[1], "mình")

    def test_ac2_wrong_pronoun_is_rewritten_once(self):
        api = FakeApi(reply(lambda it: "Tôi đi" if it["index"] == 1 else "Mình về"), reply("Mình đi"))
        res, *_ = self.translate(api, [seg(1), seg(2)])
        self.assertEqual(res, {1: "Mình đi", 2: "Mình về"})
        self.assertEqual(len(api.calls), 2)
        self.assertEqual(api.calls[1]["persona"], "mình")
        self.assertEqual(api.calls[1]["items"], [{"index": 1, "text": "你好", "start": 0.0, "end": 2.0, "draft": "Tôi đi"}])

    def test_ac3_line_without_verb_is_rewritten(self):
        api = FakeApi(reply("Nồi chiên không dầu.", trimmed=True, verb=""), reply("Mình mua nồi", trimmed=True, verb="mua"))
        self.assertEqual(self.translate(api, [seg(1)])[0], {1: "Mình mua nồi"})

    def test_tc4_still_wrong_after_rewrite_warns_and_is_used(self):
        api = FakeApi(reply("Tôi đi"), reply("Tôi đi rồi"))
        with self.assertLogs("translate", "WARNING") as logs:
            res, *_ = self.translate(api, [seg(1)])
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
            self.assertEqual(tr.translate_auto([seg(1)]), ({1: "Tôi đi"}, "", {"relation": "", "consistent": None}))
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(server.requests[0]["body"]["persona"], "auto")
        self.assertNotIn("context", server.requests[0]["body"])


class PaceTest(unittest.TestCase):
    def test_feat032_tc11_tc14_pace_by_ratio_and_style(self):
        for style, ratio, cap, want in (("vlog", 1.1, 1.35, 1), ("vlog", 1.15, 1.35, 1), ("vlog", 1.16, 1.35, 1.08),
                                        ("vlog", 1.6, 1.35, 1.08), ("product", 1.12, 1.35, 1), ("product", 1.2, 1.35, 1.1),
                                        ("product", 1.6, 1.35, 1.1), ("product", 1.6, 1.05, 1.05)):
            self.assertEqual(dub.pace(ratio, cap, style), want, (style, ratio))

    def tempos(self, ratios, seconds=2.0, style="vlog", **dc):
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
            self.track, self.late, _ = dub.build_track(segs, {i: "a" for i in used}, len(ratios) * seconds + 5,
                                                       tempfile.mkdtemp(), {**DC, **dc}, style=style)
        return list(used.values())

    def test_ac5_ac8_tc16_track_uses_pace_of_each_line(self):
        self.assertEqual(self.tempos([1.15]), [1.0])
        self.assertEqual(self.tempos([1.0, 1.3]), [1.0, 1.08])
        self.assertEqual(self.tempos([1.12, 1.2], style="product"), [1.0, 1.1])
        self.assertEqual(self.tempos([1.6], max_speed=1.05), [1.05])

    def test_feat032_tc16_late_lines_keep_style_pace_and_do_not_overlap(self):
        for style, want in (("vlog", 1.08), ("product", 1.1)):
            self.assertEqual(self.tempos([1.3] * 6, style=style), [want] * 6)
            self.assertGreater(self.late, 0)
            # đọc chồng thì cộng thành 1.0; cho phép lệch 1 mẫu mỗi chỗ nối do làm tròn
            self.assertLess(np.count_nonzero(self.track > 0.6), 6)

    def test_feat032_tc17_voice_longer_than_video_is_sped_up_as_a_whole(self):
        decode = mock.Mock(side_effect=lambda _p, f: np.full(int(12 * dub.SR / f), 0.5, dtype=np.float32))
        with mock.patch.object(dub, "decode", decode):
            out = dub.fit_length(np.full(12 * dub.SR, 0.5, dtype=np.float32), 10, tempfile.mkdtemp())
        self.assertAlmostEqual(decode.call_args.args[1], 1.2)
        self.assertEqual(len(out), 10 * dub.SR)
        self.assertGreater(out[-10], 0)  # câu cuối còn nguyên

    def spoken(self, texts):
        """Câu thật sự gửi TTS theo thứ tự."""
        with mock.patch.object(dub, "load_vieneu"), mock.patch.object(dub, "_vieneu_all") as tts:
            dub.synthesize(texts, Path(tempfile.mkdtemp()), dub.settings(DC))
        return [text for text, _path in tts.call_args.args[1]]

    def test_feat032_tc2_tc3_tc4_only_last_line_gets_closing_period(self):
        self.assertEqual(self.spoken({1: "Hôm nay tan làm về", 2: "thì mình nấu mì!", 3: "Ngon lắm"}),
                         ["Hôm nay tan làm về", "thì mình nấu mì!", "Ngon lắm."])
        self.assertEqual(self.spoken({0: "Câu nghe thử"}), ["Câu nghe thử."])
        self.assertEqual(self.spoken({dub.FOLLOW_INDEX: "Follow nhé"}), ["Follow nhé."])
        self.assertEqual(self.spoken({1: "Xong chưa?"}), ["Xong chưa?"])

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

    def run_all(self, api, ratio=1.4, **args):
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
        self.assertEqual(api.calls[0]["items"][0]["maxSyllables"], 10)  # vlog: cả mức 3,8 âm tiết/giây (D-7)
        self.assertEqual(api.calls[0]["items"][0]["draft"], self.DRAFT)
        self.assertEqual(api.calls[0]["style"], "vlog")
        self.assertEqual(self.rendered, ["Mình thích nồi này"])
        self.dub_step.assert_called_once()

    def test_feat032_tc10_tc11_only_ratio_above_style_limit_is_shortened(self):
        for style, ratio, want in (("vlog", 1.35, []), ("vlog", 1.36, [10]), ("product", 1.25, []), ("product", 1.26, [9])):
            self.job.state.pop("fit", None)
            self.job.state["done"] = ["extract", "translate"]
            self.job.cfg["translate"]["style"] = style
            api = FakeApi(reply(self.DRAFT))
            self.run_all(api, ratio)
            self.assertEqual([c["items"][0]["maxSyllables"] for c in api.calls], want, (style, ratio))

    def test_feat032_tc21_tc32_short_dialogue_with_role_pronoun_is_accepted_and_relation_is_sent(self):
        self.job.state["detected_relation"] = "couple: vợ xưng em gọi anh"
        api = FakeApi(reply("Tôi thích nồi này.", dialogue=True))
        self.run_all(api)
        self.assertEqual(self.rendered, ["Tôi thích nồi này."])
        self.assertEqual(api.calls[0]["video_context"], "couple: vợ xưng em gọi anh")

    def test_tc7_tc12_error_longer_wrong_pronoun_or_lost_verb_keeps_old_line(self):
        for bad in (fail, reply(self.DRAFT + " nhé"), reply("Tôi thích nồi"), reply("Nồi này.", trimmed=True, verb="")):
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
        self.job.cfg["translate"].update(batch_size=50, retries=1, fallback_pronoun="tớ")
        api = FakeApi(lambda items, p: {**audited("mẹ con", False, text="Tớ đi")(items, p), "persona": ""})
        with mock.patch.object(tr, "_server_caller", api):
            main.step_translate(self.job)
        state = main.json.loads(self.job.state_path.read_text(encoding="utf-8"))
        self.assertEqual(api.calls[0]["fallback"], "tớ")
        self.assertEqual((state["persona"], state["detected_relation"], state["pronoun_consistent"]), ("tớ", "mẹ con", False))
        self.assertNotIn("fit", state)


if __name__ == "__main__":
    unittest.main()
