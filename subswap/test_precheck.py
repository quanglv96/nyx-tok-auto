"""FEAT-033: lọc ô che và chấm điểm video. Chạy: python -m unittest test_precheck (trong subswap/)."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import main  # noqa: E402
import ocr as ocrmod  # noqa: E402
import precheck as pre  # noqa: E402
import video as vid  # noqa: E402

CFG = main.load_config(Path(__file__).parent / "config.yaml")
PC = CFG["precheck"]
W, H = 1000, 2000  # số tròn để tính ngưỡng; hard_gate dùng cỡ thật
SUB = [100, 1600, 800, 80]  # phụ đề ở 80%


def line(text="你好世界", box=SUB, angle=0.0):
    return text, 0.99, list(box), angle


def at(y, h=80):
    return [100, y, 800, h]


def meta(w=720, h=1280, duration=30.0):
    return {"width": w, "height": h, "duration": duration, "softsub": False, "fps": 30.0, "audio": True}


class MaskFilter(unittest.TestCase):
    def kept(self, *lines):
        return pre.in_mask_band(list(lines), H, PC)

    def test_only_subtitle_band_is_masked(self):  # AC-2, TC-3
        self.assertEqual(self.kept(line(box=at(900)), line(box=at(200)), line()), [line()])
        self.assertEqual(len(self.kept(line(box=at(1300)), line(box=at(1760)))), 2)  # sát 65% và 92%
        self.assertEqual(self.kept(line(box=at(1299)), line(box=at(1761))), [])

    def test_tilted_or_small_text_is_not_masked(self):  # AC-3, TC-4
        self.assertEqual(len(self.kept(line(angle=5.0))), 1)
        self.assertEqual(self.kept(line(angle=5.1), line(angle=8)), [])
        self.assertEqual(len(self.kept(line(box=at(1600, 50)))), 1)
        self.assertEqual(self.kept(line(box=at(1600, 40))), [])

    def drift(self, *ys):
        return [len(f) for f in pre.drop_drifting([[line(box=at(y))] for y in ys], H, PC)]

    def test_drifting_text_is_dropped_from_three_frames(self):  # AC-3, TC-5
        self.assertEqual(self.drift(1500, 1561, 1561, 1500), [1, 1, 1, 1])
        self.assertEqual(self.drift(1500, 1561, 1580, 1600, 1500), [0, 0, 0, 0, 0])
        self.assertEqual(self.drift(1500, 1560, 1560, 1560), [1, 1, 1, 1])  # đúng 3%

    def test_different_subtitles_at_two_heights_are_kept(self):  # TC-11
        a, b = line("今天天气很好", at(1400)), line("我们一起出去玩", at(1650))
        frames = [[a]] * 4 + [[b]] * 4
        self.assertEqual(pre.drop_drifting(frames, H, PC), frames)


class Angle(unittest.TestCase):
    def test_read_angled_gives_tilt_and_read_keeps_three_values(self):  # AC-14
        engine = SimpleNamespace(predict=lambda img: [{
            "rec_texts": ["平", "斜"], "rec_scores": [0.9, 0.8], "rec_boxes": [[0, 0, 100, 20], [0, 0, 100, 30]],
            "rec_polys": [[[0, 0], [100, 0], [100, 20], [0, 20]], [[0, 10], [100, 0], [100, 20], [0, 30]]]}])
        reader = ocrmod.Ocr.__new__(ocrmod.Ocr)
        reader.engine = engine
        with mock.patch.dict(sys.modules, {"numpy": mock.MagicMock()}):
            flat, tilted = reader.read_angled(SimpleNamespace(ndim=3))
            self.assertEqual(flat, ("平", 0.9, [0, 0, 100, 20], 0.0))
            self.assertAlmostEqual(tilted[3], 5.71, places=2)
            self.assertEqual(reader.read(SimpleNamespace(ndim=3)), [flat[:3], tilted[:3]])


class Scoring(unittest.TestCase):
    def test_hard_gate(self):  # AC-1, AC-18, AC-19, TC-1, TC-2, TC-25, TC-26
        for ok in (meta(duration=15.0), meta(duration=90.1), meta(duration=300), meta(duration=1800), meta(1080, 1920),
                   meta(1280, 720), meta(1080, 1080), meta(720, 960)):
            self.assertEqual(pre.hard_gate(ok, PC), [], ok)
        for bad in (meta(duration=14.9), meta(576, 1024), meta(1024, 576)):
            self.assertTrue(pre.hard_gate(bad, PC), bad)

    def test_resolution_is_checked_by_short_side_in_any_orientation(self):  # AC-1, AC-19, PMO #35
        self.assertEqual(pre.hard_gate(meta(1280, 720, 166.8), PC), [])
        self.assertEqual(pre.hard_gate(meta(576, 1024), PC), ["độ phân giải 576x1024, cạnh ngắn tối thiểu 720"])

    def test_mid_text_share_counts_big_text_centered_in_the_middle(self):  # BR-5
        frames = [[at(900)], [at(900, 40)], [at(100)], [SUB], []]
        self.assertEqual(pre.mid_text_share(frames, H, PC), 0.2)

    def test_dense_text_needs_both_area_and_frames(self):  # AC-5, TC-7
        full, clean = [[0, 0, 1000, 600]], []
        self.assertEqual(pre.dense_text_share([full] * 79 + [clean] * 21, W, H, PC), 0.79)
        self.assertEqual(pre.dense_text_share([[[0, 0, 1000, 499]]], W, H, PC), 0)

    def test_text_score(self):  # BR-8
        for mid, want in ((0.1, 3), (0.3, 2), (0.4, 2), (0.41, 1)):
            self.assertEqual(pre.score_text([[SUB]] * 10, H, mid, PC), want, mid)
        three = [at(1400), at(1500), at(1600)]
        self.assertEqual(pre.score_text([three] * 2 + [[SUB]] * 8, H, 0, PC), 2)
        self.assertEqual(pre.score_text([[[0, 1600, 300, 80], [400, 1605, 300, 80], [700, 1598, 200, 80]]], H, 0, PC), 3)

    def test_speech_stats(self):  # BR-11, TC-8
        self.assertEqual(pre.speech_stats([], 30), (0.0, 1.0))
        segs = [{"start": 0, "end": 4, "text": "你好世界,ok"}, {"start": 2, "end": 8, "text": "今天天气"}]
        self.assertEqual(pre.speech_stats(segs, 10), (1.0, 0.19999999999999996))

    def test_speech_score_by_kind(self):  # BR-9, BR-10
        for cps, want in ((7, 3), (8.4, 1.5), (8.5, 0)):
            self.assertEqual(pre.score_speech(cps, 0, "product", PC), want, cps)
        for cps, silence, want in ((5, 0.2, 3), (5, 0.1, 2), (6, 0.1, 1), (6.1, 0.2, 1), (0, 1, 3)):
            self.assertEqual(pre.score_speech(cps, silence, "vlog", PC), want, (cps, silence))

    def test_scene_score_uses_busiest_window(self):  # BR-12, TC-12
        for n, want in ((0, 2), (7, 2), (8, 1), (10, 1), (11, 0)):
            self.assertEqual(pre.score_scenes([20 + i * 0.5 for i in range(n)], PC), want, n)
        self.assertEqual(pre.score_scenes([i * 2 for i in range(30)], PC), 2)  # 30 cảnh rải đều

    def test_decide(self):  # AC-4, AC-6, AC-7, AC-8, TC-6, TC-9
        def verdict(total, mid=0.0):
            return pre.decide({"x": total}, mid, PC)[0]
        self.assertEqual([verdict(t) for t in (8, 7, 6.5, 5, 4.5)], ["PASS", "PASS", "FLAG", "FLAG", "SKIP"])
        self.assertEqual(verdict(8, 0.4), "PASS")
        self.assertEqual(verdict(8, 0.45), "FLAG")
        self.assertEqual(verdict(4, 0.45), "FLAG")  # BR-5 thắng điểm số

    def test_scene_times_reads_ffmpeg_metadata(self):
        out = "frame:0    pts:100     pts_time:3.2\nlavfi.scene_score=0.5\nframe:1 pts:200 pts_time:10\n"
        with mock.patch.object(vid, "run", return_value=out) as run:
            self.assertEqual(vid.scene_times("a.mp4", 0.35), [3.2, 10.0])
        self.assertIn("select='gt(scene,0.35)',metadata=print:file=-", run.call_args[0][0])


class Flow(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cfg = {**CFG, "work_dir": Path(tmp.name), "translate": {**CFG["translate"], "style": "vlog"}}
        self.job = main.Job("v.mp4", self.cfg)
        self.args = SimpleNamespace(captions=None, roi=None, fps=None, precheck=True)

    def patch(self, target, name, **kw):
        p = mock.patch.object(target, name, **kw)
        self.addCleanup(p.stop)
        return p.start()

    def video(self, info, boxes=(), segs=(), scenes=()):
        """Video giả: thông tin, ô chữ frame mẫu, phụ đề, mốc chuyển cảnh."""
        self.patch(vid, "probe", return_value=info)
        self.sample = self.patch(main, "sample_text", return_value=[list(b) for b in boxes])
        self.ocr = self.patch(main, "ocr_video", return_value=[dict(s) for s in segs])
        self.patch(vid, "scene_times", return_value=list(scenes))
        self.run_all = self.patch(main, "run_all")

    def state(self):
        return json.loads(self.job.state_path.read_text(encoding="utf-8"))["precheck"]

    def seg(self, start, end, han):
        return {"start": start, "end": end, "text": "字" * han, "bbox": [100, 1000, 500, 60]}

    def test_bad_metadata_skips_before_ocr_and_logs_reason_only(self):  # AC-1, AC-9, TC-13
        self.video(meta(576, 1024, 14))
        with self.assertLogs("subswap", "INFO") as logs:
            self.assertEqual(main.run_cmd(self.job, self.args), 5)
        self.sample.assert_not_called()
        self.ocr.assert_not_called()
        self.run_all.assert_not_called()
        self.assertIsNone(self.state()["score"])
        # PMO trả về #24: kết quả một dòng, mỗi lý do một dòng
        self.assertEqual([m.split("] ", 1)[1] for m in logs.output[-3:]], [
            "Kiểm video: SKIP – loại",
            "Lý do 1/2: dài 14.0 giây, tối thiểu 15 giây",
            "Lý do 2/2: độ phân giải 576x1024, cạnh ngắn tối thiểu 720"])

    def test_landscape_video_is_scored_like_portrait(self):  # AC-19, TC-27
        sub = [300, 576, 680, 36]  # phụ đề ở 80% khung 1280x720
        self.video(meta(1280, 720), [[sub]] * 10, [self.seg(0, 20, 110), self.seg(20, 27, 38)], range(7))
        self.assertIsNone(main.run_cmd(self.job, self.args))
        self.assertEqual((self.state()["result"], self.state()["score"]), ("PASS", 8.0))
        self.assertEqual(self.ocr.call_args[0][2], [0, 446, 1280, 238])  # dải 62%–95%
        self.assertEqual(pre.in_mask_band([line(box=sub)], 720, PC), [line(box=sub)])

    def test_dense_text_skips_before_extract(self):  # AC-5
        self.video(meta(), [[[0, 0, 720, 384]]] * 9 + [[]])
        self.assertEqual(main.run_cmd(self.job, self.args), 5)
        self.ocr.assert_not_called()

    def test_clean_vlog_passes_and_is_not_scored_again(self):  # AC-6, AC-9, TC-10
        self.video(meta(), [[[100, 1000, 500, 60]]] * 10, [self.seg(0, 20, 110), self.seg(20, 27, 38)],
                   range(7))
        with self.assertLogs("subswap", "INFO") as logs:
            self.assertIsNone(main.run_cmd(self.job, self.args))
        self.assertEqual((self.state()["result"], self.state()["score"]), ("PASS", 8.0))
        self.assertIn("PASS – đạt, 8.0/10 điểm (metadata 2.0, chữ 3.0, thoại 1.0, cảnh 2.0)", logs.output[-2])
        self.assertTrue(self.ocr.call_args[0][-1])  # bật lọc ô che
        self.assertEqual(self.ocr.call_args[0][2], [0, 792, 720, 424])  # dải 62%–95%
        main.run_cmd(self.job, self.args)
        self.assertEqual(self.sample.call_count, 1)
        self.assertEqual(self.run_all.call_count, 2)

    def test_fast_product_is_flagged_or_skipped_with_mid_text(self):  # AC-7, AC-8
        self.cfg["translate"]["style"] = "product"
        for mid, code, score in ((0, 4, 5.0), (3, 5, 4.0)):
            self.video(meta(), [[[100, 600, 500, 60]]] * mid + [[]] * (10 - mid), [self.seg(0, 10, 90)],
                       [i * 0.5 for i in range(12)])
            self.assertEqual(main.run_cmd(self.job, self.args), code)
            self.assertEqual(self.state()["score"], score)
            self.run_all.assert_not_called()

    def test_data_from_old_version_is_processed_again(self):  # AC-13, TC-20
        old = self.job.dir / "translated.txt"
        old.write_text("1|cũ", encoding="utf-8")
        for step in ("extract", "translate", "render", "dub"):
            self.job.mark(step)
        self.video(meta(), [[]], [self.seg(0, 10, 20)])
        main.run_cmd(self.job, self.args)
        self.assertEqual(self.job.state["done"], ["extract"])
        self.assertFalse(old.exists())
        self.ocr.assert_called_once()

    def test_cover_still_masks_every_region(self):  # AC-14, TC-21
        self.video(meta(), segs=[self.seg(0, 5, 4)])
        rois = [[0, 100, 720, 100], [0, 1000, 720, 100]]
        self.patch(main, "auto_roi", return_value=rois)
        render = self.patch(main.rendermod, "render", return_value="nosub.mp4")
        self.assertIsNone(main.step_cover(self.job, self.args))
        self.assertEqual([c[0][2] for c in self.ocr.call_args_list], rois)
        self.assertEqual([c[0][-1] for c in self.ocr.call_args_list], [False, False])
        self.assertEqual(len(render.call_args[0][2]), 2)
        self.sample.assert_not_called()

    def test_ocr_video_filters_only_with_smart_mask(self):  # AC-2, AC-3, AC-14
        lines = [line("包装文字", [0, 10, 300, 60]), line("这是字幕", [0, 200, 300, 60]), line("斜的文字", [0, 300, 300, 60], 8.0)]
        reader = SimpleNamespace(read_angled=lambda img: lines, read=lambda img: [x[:3] for x in lines])
        np = mock.MagicMock()
        np.abs.return_value.mean.return_value = 99  # frame nào cũng khác frame trước
        cv2 = mock.MagicMock()
        cv2.imread.return_value = SimpleNamespace(shape=(424, 720))
        self.patch(main, "get_ocr", return_value=reader)
        self.patch(vid, "extract_frames", return_value=["1.jpg"] * 8)
        self.patch(ocrmod, "preprocess", side_effect=lambda img, mode: img)
        with mock.patch.dict(sys.modules, {"cv2": cv2, "numpy": np}):
            def texts(**kw):
                return [s["text"] for s in main.ocr_video(self.job, meta(), [0, 792, 720, 424], 4, CFG["extract"], CFG["ocr"], **kw)]
            self.assertEqual(texts(smart_mask=True), ["这是字幕"])
            self.assertEqual(texts(), ["包装文字 这是字幕 斜的文字"])


if __name__ == "__main__":
    unittest.main()
