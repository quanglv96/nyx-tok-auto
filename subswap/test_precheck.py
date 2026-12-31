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
        self.modules(numpy=mock.MagicMock())  # low_coverage nạp dub, dub cần numpy

    def modules(self, **fakes):
        p = mock.patch.dict(sys.modules, fakes)
        p.start()
        self.addCleanup(p.stop)

    def patch(self, target, name, **kw):
        p = mock.patch.object(target, name, **kw)
        self.addCleanup(p.stop)
        return p.start()

    def video(self, info, boxes=(), segs=(), scenes=()):
        """Video giả: thông tin, ô chữ frame mẫu, phụ đề, mốc chuyển cảnh."""
        self.patch(vid, "probe", return_value=info)
        self.sample = self.patch(main, "sample_text", return_value=[[("字幕", 0.99, b) for b in f] for f in boxes])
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
        self.video(meta(1280, 720), [[sub]] * 10, [self.seg(0, 10, 55), self.seg(10, 20, 55), self.seg(20, 27, 38)], range(7))
        self.assertIsNone(main.run_cmd(self.job, self.args))
        self.assertEqual((self.state()["result"], self.state()["score"]), ("PASS", 8.0))
        self.assertEqual(self.ocr.call_args[0][2], [0, 540, 1280, 106])  # quanh phụ đề đã dò
        self.assertEqual(pre.in_mask_band([line(box=sub)], 720, PC), [line(box=sub)])

    def test_dense_text_skips_before_extract(self):  # AC-5
        self.video(meta(), [[[0, 0, 720, 384]]] * 9 + [[]])
        self.assertEqual(main.run_cmd(self.job, self.args), 5)
        self.ocr.assert_not_called()

    def test_clean_vlog_passes_and_is_not_scored_again(self):  # AC-6, AC-9, TC-10
        self.video(meta(), [[[100, 1000, 500, 60]]] * 10,
                   [self.seg(0, 10, 55), self.seg(10, 20, 55), self.seg(20, 27, 38)], range(7))
        with self.assertLogs("subswap", "INFO") as logs:
            self.assertIsNone(main.run_cmd(self.job, self.args))
        self.assertEqual((self.state()["result"], self.state()["score"]), ("PASS", 8.0))
        self.assertIn("PASS – đạt, 8.0/10 điểm (metadata 2.0, chữ 3.0, thoại 1.0, cảnh 2.0)", logs.output[-2])
        self.assertTrue(self.ocr.call_args[0][-1])  # bật lọc ô che
        self.assertEqual(self.ocr.call_args[0][2], [0, 934, 720, 188])  # quanh phụ đề đã dò
        main.run_cmd(self.job, self.args)
        self.assertEqual(self.sample.call_count, 1)
        self.assertEqual(self.run_all.call_count, 2)

    def test_fast_product_is_flagged_or_skipped_with_mid_text(self):  # AC-7, AC-8
        self.cfg["translate"]["style"] = "product"
        for mid, code, score in ((0, 4, 5.0), (3, 5, 4.0)):
            sub = [100, 1000, 500, 60]
            self.video(meta(), [[[100, 600, 500, 60], sub]] * mid + [[sub]] * (10 - mid), [self.seg(0, 10, 90)],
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

    def captioned(self, seen, rois=([0, 200, 720, 100],)):
        """Video có caption Douyin, dải phía dưới không có sub; seen = đoạn OCR toàn khung."""
        caps = self.job.dir / "c.json"
        caps.write_text(json.dumps([{"start": 0, "end": 10, "text": "今天天气很好"},
                                    {"start": 10, "end": 20, "text": "我们出去玩吧"}]), encoding="utf-8")
        self.args.captions = str(caps)
        self.video(meta(), [[]])
        self.ocr.side_effect = lambda *a, **kw: [] if a[-1] is True else [dict(s) for s in seen]
        self.auto = self.patch(main, "auto_roi", return_value=list(rois))

    def test_caption_line_seen_outside_bottom_band_gets_covered(self):  # FEAT-051 AC-10
        self.captioned([{"start": 0.0, "end": 10.25, "text": "今天天气很好", "bbox": [100, 220, 500, 60]}])
        main.step_extract(self.job, smart_mask=True)
        first, second = self.job.segments()
        self.assertEqual((first["bbox"], first["start"], first["end"]), ([100, 220, 500, 60], 0.0, 10.0))
        self.assertIsNone(second["bbox"])
        self.assertEqual(self.spoken([first, second]), [1, 2])  # không vượt 10 giây → còn giọng đọc
        items = main.rendermod.covers([first, second], None, 720, 1280, CFG["render"])
        self.assertEqual(items, [([92, 212, 516, 76], 0, 10.25)])  # cover_extend che nốt phần dư

    def test_caption_without_text_on_screen_is_kept(self):  # FEAT-051 AC-11
        self.captioned([], rois=())
        main.step_extract(self.job, smart_mask=True)
        self.assertEqual([(s["text"], s["bbox"]) for s in self.job.segments()], [("今天天气很好", None), ("我们出去玩吧", None)])
        self.assertEqual(self.ocr.call_count, 1)

    def test_title_on_screen_does_not_replace_or_move_captions(self):  # FEAT-051 AC-12
        self.captioned([{"start": 0.0, "end": 30.0, "text": "厨房神器推荐", "bbox": [0, 210, 700, 80]}])
        main.step_extract(self.job, smart_mask=True)
        self.assertEqual([(s["text"], s["bbox"]) for s in self.job.segments()], [("今天天气很好", None), ("我们出去玩吧", None)])

    def spoken(self, segs):
        """→ index các dòng còn được lồng tiếng."""
        with mock.patch.dict(sys.modules, {"numpy": mock.MagicMock()}):
            import dub
            return [s["index"] for s, _, _ in dub.plan(segs, 60, CFG["dub"]["skip_longer_than"])]

    def test_fixed_title_inside_caption_text_changes_nothing(self):  # FEAT-051 AC-12
        title = {"start": 0.0, "end": 60.0, "text": "厨房神器", "bbox": [0, 100, 700, 80]}
        cap = {"index": 1, "start": 20.0, "end": 23.0, "text": "这个厨房神器真好用", "bbox": None}
        placed = vid.place_captions([cap], [title], 0.8, 10)
        self.assertEqual(placed, [cap])
        self.assertEqual(self.spoken(placed), [1])
        # ngưỡng lấy từ cấu hình lồng tiếng
        self.captioned([{**title, "text": "今天天气"}])
        main.step_extract(self.job, smart_mask=True)
        self.assertEqual([(s["start"], s["end"], s["bbox"]) for s in self.job.segments()], [(0, 10, None), (10, 20, None)])

    def test_real_subtitle_wins_over_fixed_title_with_same_words(self):  # FEAT-051 AC-10, AC-12
        title = {"start": 0.0, "end": 60.0, "text": "厨房神器", "bbox": [0, 100, 700, 80]}
        sub = {"start": 19.75, "end": 23.25, "text": "这个厨房神器真好用", "bbox": [100, 600, 500, 60]}
        cap = {"index": 1, "start": 20.0, "end": 23.0, "text": "这个厨房神器真好用", "bbox": None}
        self.assertEqual(vid.place_captions([cap], [title, sub], 0.8, 10), [{**cap, "start": 19.75, "end": 23.25, "bbox": sub["bbox"]}])

    def test_short_title_does_not_pull_caption_to_its_start(self):  # FEAT-051 AC-12
        title = {"start": 0.0, "end": 8.0, "text": "厨房神器", "bbox": [0, 100, 700, 80]}
        cap = {"index": 1, "start": 6.0, "end": 9.0, "text": "这个厨房神器真好用", "bbox": None}
        for skip in (10, 0):  # 0 = không lọc dòng dài
            placed = vid.place_captions([cap], [title], 0.8, skip)[0]
            self.assertEqual((placed["start"], placed["end"]), (5.0, 9.0))

    def test_neighbour_captions_never_overlap_after_placing(self):  # FEAT-051 AC-10
        caps = [{"index": 1, "start": 0.0, "end": 1.8, "text": "今天天气很好", "bbox": None},
                {"index": 2, "start": 2.2, "end": 4.0, "text": "我们出去玩", "bbox": None}]
        both = {"start": 0.0, "end": 4.25, "text": "今天天气很好 我们出去玩", "bbox": [0, 200, 700, 120]}
        a, b = vid.place_captions(caps, [both], 0.8, 10)
        self.assertEqual([(a["start"], a["end"]), (b["start"], b["end"])], [(0.0, 2.2), (2.2, 4.25)])
        # chữ gần giống (OCR sai 1 chữ) vẫn khớp; cùng lời nhưng khác lúc thì không
        typo = {"start": 0.5, "end": 1.5, "text": "今天天汽很好", "bbox": [0, 200, 700, 60]}
        self.assertEqual(vid.place_captions(caps, [typo], 0.8, 10)[0]["bbox"], [0, 200, 700, 60])
        self.assertIsNone(vid.place_captions(caps, [{**typo, "start": 9, "end": 10}], 0.8, 10)[0]["bbox"])

    def test_old_uncovered_result_is_extracted_again_once(self):  # FEAT-051 AC-13
        for precheck in (True, False):  # lịch đăng; Duyệt & Đăng
            self.captioned([{"start": 0.0, "end": 10.0, "text": "今天天气很好", "bbox": [100, 220, 500, 60]}])
            self.args.precheck = precheck
            old = self.job.dir / "translated.txt"
            old.write_text("1|cũ", encoding="utf-8")
            self.job.segments_path.write_text(json.dumps({"segments": [
                {"index": 1, "start": 0, "end": 10, "text": "今天天气很好", "bbox": None}]}), encoding="utf-8")
            self.job.state.pop("placed", None)
            self.job.state["band"] = None  # đã dò dải: chỉ còn lý do caption để trích lại
            self.job.state["precheck"] = {"result": "PASS" if precheck else "FLAG"}
            for step in ("extract", "translate", "render", "dub"):
                self.job.mark(step, meta=meta())
            main.run_cmd(self.job, self.args)
            self.assertEqual(self.job.state["done"], ["extract"])
            self.assertFalse(old.exists())
            self.assertEqual(self.job.segments()[0]["bbox"], [100, 220, 500, 60])
            main.run_cmd(self.job, self.args)  # lần sau dùng lại, không tìm nữa
            self.auto.assert_called_once()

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

    # ---------- BUG-013: tự dò dải phụ đề, chặn video dịch quá ít ----------

    def say(self, k):
        """Câu thoại thứ k: 6 chữ Hán, không trùng chữ với câu khác."""
        return "".join(chr(0x4E00 + k * 6 + j) for j in range(6))

    def screen(self, info, show):
        """Màn hình giả: show(giây) → [dòng theo khung gốc]; OCR chỉ thấy ô nằm trọn trong vùng cắt."""
        size = main.sample_size(info["width"], info["height"])
        f = size[0] / info["width"]

        def crop(video, out, fps, roi, duration, bar):
            self.roi = roi
            return [f"crop:{i / fps}" for i in range(int(duration * fps))]

        def imread(name):
            kind, t = name.split(":")
            return SimpleNamespace(shape=(size[1], size[0]), kind=kind, t=float(t))

        def read_angled(img):
            if img.kind == "full":
                return [(t, c, [v * f for v in b], a) for t, c, b, a in show(img.t)]
            x, y, _, h = self.roi
            return [(t, c, [b[0] - x, b[1] - y, b[2], b[3]], a) for t, c, b, a in show(img.t)
                    if b[1] >= y and b[1] + b[3] <= y + h]

        np, cv2 = mock.MagicMock(), mock.MagicMock()
        np.abs.return_value.mean.return_value = 99  # frame nào cũng khác frame trước
        cv2.imread.side_effect = imread
        self.modules(numpy=np, cv2=cv2)
        self.patch(vid, "probe", return_value=info)
        self.patch(vid, "sample_full_frames",
                   side_effect=lambda video, out, n, duration, size: [f"full:{i * duration / n}" for i in range(n)])
        self.patch(vid, "extract_frames", side_effect=crop)
        self.patch(vid, "scene_times", return_value=[])
        self.patch(ocrmod, "preprocess", side_effect=lambda img, mode: img)
        self.patch(main, "get_ocr", return_value=SimpleNamespace(
            read_angled=read_angled, read=lambda img: [x[:3] for x in read_angled(img)]))
        self.run_all = self.patch(main, "run_all")

    def texts(self):
        return [s["text"] for s in self.job.segments()]

    def test_every_subtitle_below_old_band_is_extracted(self):  # BUG-013 AC-1, AC-2
        low = [300, 650, 680, 40]  # đáy 690, mốc cũ 92% là 662
        self.assertEqual(pre.in_mask_band([line(box=low)], 720, PC), [])

        def show(t):
            k = int(t // 3)
            return [line(self.say(k), low if k else [300, 610, 680, 40])]
        self.screen(meta(1280, 720, 86.1), show)
        self.assertIsNone(main.run_cmd(self.job, self.args))
        self.assertEqual(self.texts(), [self.say(k) for k in range(29)])
        self.assertEqual(self.state()["result"], "PASS")
        self.assertEqual(self.roi[1] + self.roi[3], 720)
        self.run_all.assert_called_once()

    def test_crop_stays_inside_the_frame(self):  # BUG-013 AC-2
        info = meta(1280, 720)
        self.assertEqual(main.mask_roi(info, {**PC, "mask_top": 0.9, "mask_bottom": 1.0}), [0, 626, 1280, 94])
        self.assertEqual(main.mask_roi(info, {**PC, "mask_top": 0.0, "mask_bottom": 0.1}), [0, 0, 1280, 92])

    def test_subtitles_in_old_band_are_still_extracted(self):  # BUG-013 AC-3
        self.screen(meta(), lambda t: [line(self.say(int(t // 3)), [100, 1000, 500, 60])])
        self.assertIsNone(main.run_cmd(self.job, self.args))
        self.assertEqual(self.texts(), [self.say(k) for k in range(10)])

    def test_band_belongs_to_one_video(self):  # BUG-013 AC-3, AC-6
        self.job.state["band"] = [0.3, 0.5]
        self.assertEqual(main.band_cfg(self.job), {**PC, "mask_top": 0.3, "mask_bottom": 0.5})
        self.assertEqual(main.band_cfg(main.Job("v2.mp4", self.cfg)), PC)
        self.assertEqual((PC["mask_top"], PC["mask_bottom"]), (0.65, 0.92))

    def test_softsub_does_not_search_for_a_band(self):  # BUG-013 AC-11
        self.video({**meta(), "softsub": True})
        self.patch(vid, "extract_softsub", return_value=[])
        main.step_extract(self.job, smart_mask=True)
        self.assertIsNone(self.job.state["band"])
        self.sample.assert_not_called()

    def test_changing_subtitle_wins_over_fixed_title(self):  # BUG-013 AC-4
        def show(t):
            sub = [line(self.say(int(t // 3)), [100, 1000, 500, 60])] if t % 3 < 2 else []
            return [line("厨房神器推荐", [100, 100, 500, 80])] + sub
        self.screen(meta(), show)
        self.assertIsNone(main.run_cmd(self.job, self.args))
        self.assertEqual(self.texts(), [self.say(k) for k in range(10)])
        self.assertGreater(self.job.state["band"][0], 0.7)

    def test_lower_band_wins_a_tie(self):  # BUG-013 AC-4
        samples = [[(self.say(2 * i), 0.99, [100, 200, 500, 60]), (self.say(2 * i + 1), 0.99, [100, 1000, 500, 60])]
                   for i in range(10)]
        self.assertGreater(main.subtitle_band(self.job, meta(), samples)[0], 0.7)

    def test_drop_static_counts_similar_text(self):  # BUG-013 AC-4
        logo, typo = ("厨房神器推荐", 0.99, SUB), ("厨房神器推存", 0.99, SUB)
        frames = [[logo]] * 11 + [[typo]] * 10
        self.assertEqual(pre.drop_static(frames, 20), [[]] * 21)
        self.assertEqual(pre.drop_static(frames[1:], 20), frames[1:])  # đúng mức thì giữ
        self.assertEqual(pre.drop_static(frames, 0), frames)

    def test_product_text_inside_band_is_not_masked(self):  # BUG-013 AC-5
        cases = {
            "nghiêng": (lambda t: line("斜的包装", [100, 1000, 200, 60], 8.0), "bỏ 0 dòng trôi dọc, 120 dòng ngoài dải"),
            "nhỏ": (lambda t: line("小的包装", [100, 1020, 200, 20]), "bỏ 0 dòng trôi dọc, 120 dòng ngoài dải"),
            "trôi": (lambda t: line("漂的包装", [100, 980 + 2 * t, 200, 40]), "bỏ 120 dòng trôi dọc, 0 dòng ngoài dải"),
        }
        for name, (noise, dropped) in cases.items():
            with self.subTest(name):
                self.screen(meta(), lambda t: [line(self.say(int(t // 3)), [320, 1000, 300, 60]), noise(t)])
                with self.assertLogs("subswap", "INFO") as logs:
                    main.step_extract(self.job, smart_mask=True)
                self.assertEqual(self.texts(), [self.say(k) for k in range(10)])
                self.assertIn(f"giữ 120 dòng chữ, {dropped}", "\n".join(logs.output))

    def test_no_band_found_uses_old_band_and_checks_coverage(self):  # BUG-013 AC-6
        self.screen(meta(), lambda t: [line(self.say(int(t // 3)), [100, 1000, 500, 60])] if t < 4 else [])
        self.assertEqual(main.run_cmd(self.job, self.args), 5)
        self.assertIsNone(self.job.state["band"])
        self.assertEqual(self.roi, [0, 792, 720, 424])  # dải 62%–95%
        self.assertEqual(self.state()["reasons"], ["câu dịch chỉ phủ 13.3% thời lượng video, tối thiểu 30%"])

    def test_low_coverage_is_skipped_before_translating(self):  # BUG-013 AC-7, AC-9
        title = self.seg(0, 25, 6)  # hiện quá 10 giây: không được đọc
        for duration, segs, share in ((86.1, [self.seg(0, 1, 5)], "1.2%"), (30, [self.seg(0, 8.7, 20)], "29.0%"),
                                      (30, [title, self.seg(25, 27, 6)], "6.7%")):
            self.video(meta(duration=duration), [[]], segs)
            self.assertEqual(main.run_cmd(self.job, self.args), 5)
            self.assertEqual(self.state()["result"], "SKIP")
            self.assertEqual(self.state()["reasons"], [f"câu dịch chỉ phủ {share} thời lượng video, tối thiểu 30%"])
            self.run_all.assert_not_called()
        self.video(meta(), [[]], [self.seg(0, 9, 20)])  # đúng 30%
        self.assertIsNone(main.run_cmd(self.job, self.args))
        self.run_all.assert_called_once()

    def test_video_without_subtitles_is_skipped(self):  # BUG-013 AC-8
        self.video(meta(), [[]])
        self.assertEqual(main.run_cmd(self.job, self.args), 5)
        self.assertEqual(self.state()["reasons"], ["không tìm thấy phụ đề để dịch"])

    def old_job(self, result):
        """Video đã xử lý xong bằng bản chưa dò dải → file bản dịch cũ."""
        self.job.state = {"done": [], "precheck": {"result": result}}
        for step in ("extract", "translate", "render", "dub"):
            self.job.mark(step, meta=meta())
        old = self.job.dir / "translated.txt"
        old.write_text("1|cũ", encoding="utf-8")
        return old

    def test_old_result_is_extracted_again_once(self):  # BUG-013 AC-10
        for precheck, result in ((True, "PASS"), (False, "FLAG")):  # lịch đăng; Duyệt & Đăng
            old = self.old_job(result)
            self.args.precheck = precheck
            self.video(meta(), [[]], [self.seg(0, 10, 20)])
            self.assertIsNone(main.run_cmd(self.job, self.args))
            self.assertFalse(old.exists())
            self.assertEqual(self.job.state["done"], ["extract"])
            main.run_cmd(self.job, self.args)
            self.ocr.assert_called_once()

    def test_approving_low_coverage_video_is_blocked(self):  # BUG-013 AC-10
        self.old_job("FLAG")
        self.args.precheck = False
        self.video(meta(), [[]], [self.seg(0, 1, 5)])
        for _ in range(2):  # bấm Duyệt lần nữa vẫn chặn
            self.assertEqual(main.run_cmd(self.job, self.args), 5)
        self.assertEqual(self.state()["result"], "SKIP")
        self.ocr.assert_called_once()
        self.run_all.assert_not_called()

    def test_manual_run_is_not_blocked_by_coverage(self):  # BUG-013 AC-11
        self.args.precheck = False
        self.video(meta(), [[]], [self.seg(0, 1, 5)])
        self.patch(main, "auto_roi", return_value=[[0, 1000, 720, 100]])
        self.assertIsNone(main.run_cmd(self.job, self.args))
        self.run_all.assert_called_once()
        self.sample.assert_not_called()
        self.assertNotIn("band", self.job.state)

    def test_subtitle_in_the_middle_is_not_foreign_text(self):  # BUG-013 AC-12
        def sub(t):
            return line(self.say(int(t // 3)), [100, 600, 500, 60])
        self.screen(meta(), lambda t: [sub(t)])
        self.assertIsNone(main.run_cmd(self.job, self.args))
        self.assertEqual(self.state()["result"], "PASS")
        self.assertEqual(self.texts(), [self.say(k) for k in range(10)])
        self.job.state = {"done": []}
        self.screen(meta(), lambda t: [sub(t), line("厨房神器推荐", [100, 400, 500, 60])])  # chữ ngoài dải vẫn bị tính
        self.assertEqual(main.run_cmd(self.job, self.args), 4)
        self.assertIn("100% frame có chữ lớn ở giữa khung", self.state()["reasons"][0])


if __name__ == "__main__":
    unittest.main()
