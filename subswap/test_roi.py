"""Test dò ROI trên frame thu nhỏ (FEAT-027 LOGIC-01). Chạy: python -m unittest test_roi"""
import logging
import sys
import tempfile
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import main  # noqa: E402

N = 4
CFG = {"ocr": {"min_confidence": 0.5, "use_gpu": False, "model": "x"}, "extract": {"auto_roi_samples": N}}


class RoiTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = main.vid.run, main.ocrmod.Ocr, main.time, sys.modules.get("cv2")
        sys.modules["cv2"] = types.SimpleNamespace(imread=lambda p: p)
        self.clock = [0.0]
        main.time = types.SimpleNamespace(monotonic=lambda: self.clock[0])
        self.cmds = []
        self.lines = []  # kết quả Ocr.read giả cho mỗi frame

        def fake_run(cmd, **kw):
            self.cmds.append(list(map(str, cmd)))
            out = Path(cmd[-1]).parent
            for i in range(int(cmd[cmd.index("-frames:v") + 1])):
                (out / f"{i + 1:04d}.jpg").write_bytes(b"")
            return ""

        test = self

        class FakeOcr:
            def __init__(self, *a, **kw):
                test.clock[0] += 100  # khởi tạo PaddleOCR chậm

            def read(self, img):
                test.clock[0] += 0.5
                return test.lines

        main.vid.run = fake_run
        main.ocrmod.Ocr = FakeOcr
        main._OCR = None

    def tearDown(self):
        main.vid.run, main.ocrmod.Ocr, main.time, cv2 = self.saved
        if cv2 is None:
            sys.modules.pop("cv2", None)
        else:
            sys.modules["cv2"] = cv2
        main._OCR = None
        self.tmp.cleanup()

    def auto(self, w, h):
        job = types.SimpleNamespace(cfg=CFG, video="v.mp4", dir=Path(self.tmp.name))
        return main.auto_roi(job, {"width": w, "height": h, "duration": 10})

    def vf(self):
        cmd = self.cmds[-1]
        return cmd[cmd.index("-vf") + 1]

    def test_portrait_samples_at_half_size_and_returns_roi_in_full_frame_coords(self):
        self.lines = [("你好", 0.9, [10, 800, 500, 40])]
        roi = self.auto(1080, 1920)
        self.assertTrue(self.vf().endswith(",scale=540:960"))
        self.assertEqual(roi, main.vid.detect_roi([[[20, 1600, 1000, 80]]] * N, 1080, 1920))

    def test_landscape_scales_long_side_to_960(self):
        self.auto(1920, 1080)
        self.assertTrue(self.vf().endswith(",scale=960:540"))

    def test_small_video_is_not_scaled_and_boxes_unchanged(self):
        self.lines = [("你好", 0.9, [10, 700, 400, 40])]
        roi = self.auto(480, 854)
        self.assertNotIn("scale", self.vf())
        self.assertEqual(roi, main.vid.detect_roi([[[10, 700, 400, 40]]] * N, 480, 854))

    def test_odd_size_gets_even_scale_and_roi_inside_frame(self):
        self.lines = [("你好", 0.9, [0, 900, 540, 60])]
        roi = self.auto(1081, 1921)
        sw, sh = map(int, self.vf().split("scale=")[1].split(":"))
        self.assertEqual((sw % 2, sh % 2), (0, 0))
        self.assertTrue(roi)
        for x, y, w, h in roi:
            self.assertTrue(x >= 0 and y >= 0 and x + w <= 1081 and y + h <= 1921)

    def test_no_han_text_falls_back_to_full_frame(self):
        self.lines = [("hello", 0.9, [0, 900, 540, 60])]
        job = types.SimpleNamespace(cfg=CFG, video="v.mp4", dir=Path(self.tmp.name))
        self.assertEqual(main.resolve_roi(job, {"width": 1080, "height": 1920, "duration": 10}, "auto"),
                         [[0, 0, 1080, 1920]])

    def test_log_reports_roi_seconds_without_ocr_init_time(self):
        with self.assertLogs("subswap", logging.INFO) as cm:
            self.auto(1080, 1920)
        line = next(m for m in cm.output if "ROI tự dò" in m)
        self.assertIn("2.0s", line)  # 4 frame × 0.5s, không gồm 100s khởi tạo


if __name__ == "__main__":
    unittest.main()
