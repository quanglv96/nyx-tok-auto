"""Test lệnh `serve` (FEAT-027): OCR khởi tạo một lần, log/env tách từng lượt. Chạy: python -m unittest test_serve"""
import io
import json
import logging
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import main  # noqa: E402


class FakeOcr:
    count = 0

    def __init__(self, *a, **kw):
        FakeOcr.count += 1


class ServeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.saved = main.step_cover, main.ocrmod.Ocr, sys.modules.get("dotenv")
        self.saved_key = os.environ.pop("NTT_TRANSLATE_KEY", None)  # khoá sẵn có trên máy dev không được lẫn vào test
        main._OCR, FakeOcr.count = None, 0
        main.ocrmod.Ocr = FakeOcr
        sys.modules["dotenv"] = types.SimpleNamespace(load_dotenv=lambda *a, **kw: None)  # không đọc .env máy dev
        self.seen = []

        def fake_cover(job, args):
            main.get_ocr(job.cfg)
            main.log.info("cover %s", job.video.name)
            self.seen.append(os.getenv("NTT_TRANSLATE_KEY"))
            if job.video.stem == "boom":
                raise RuntimeError("lỗi giả")
            return main.NO_SUB

        main.step_cover = fake_cover

    def tearDown(self):
        main.step_cover, main.ocrmod.Ocr, dotenv = self.saved
        if dotenv is None:
            sys.modules.pop("dotenv", None)
        else:
            sys.modules["dotenv"] = dotenv
        for h in logging.root.handlers[:]:
            h.close()
            logging.root.removeHandler(h)
        os.environ.pop("NTT_TRANSLATE_KEY", None)
        if self.saved_key is not None:
            os.environ["NTT_TRANSLATE_KEY"] = self.saved_key
        self.tmp.cleanup()

    def serve(self, *reqs):
        out = io.StringIO()
        main.serve(io.StringIO("".join(json.dumps(r) + "\n" for r in reqs)), out)
        return out.getvalue().splitlines()

    def req(self, work, video, env=None):
        return {"argv": ["--work-dir", str(self.root / work), "cover", str(self.root / video)], "env": env or {}}

    def test_ocr_khoi_tao_mot_lan_cho_hai_lenh(self):  # TC-2
        self.assertEqual(self.serve(self.req("w", "a.mp4"), self.req("w", "b.mp4")),
                         ["@@SUBSWAP_DONE 3", "@@SUBSWAP_DONE 3"])
        self.assertEqual(FakeOcr.count, 1)

    def test_log_ghi_vao_dung_work_dir_tung_luot(self):  # TC-8
        self.serve(self.req("w1", "a.mp4"), self.req("w2", "b.mp4"))
        log1 = (self.root / "w1" / "subswap.log").read_text(encoding="utf-8")
        log2 = (self.root / "w2" / "subswap.log").read_text(encoding="utf-8")
        self.assertIn("cover a.mp4", log1)
        self.assertNotIn("cover b.mp4", log1)
        self.assertIn("cover b.mp4", log2)
        self.assertNotIn("cover a.mp4", log2)

    def test_khoa_dich_luot_truoc_khong_sang_luot_sau(self):  # TC-7 phía Python
        self.serve(self.req("w", "a.mp4", {"NTT_TRANSLATE_KEY": "k-1"}), self.req("w", "b.mp4"))
        self.assertEqual(self.seen, ["k-1", None])

    def test_loi_mot_luot_tra_ma_1_va_van_nhan_lenh_sau(self):  # TC-11
        self.assertEqual(self.serve(self.req("w", "boom.mp4"), self.req("w", "b.mp4")),
                         ["@@SUBSWAP_DONE 1", "@@SUBSWAP_DONE 3"])

    def test_sai_tham_so_tra_ma_argparse_va_van_song(self):
        lines = self.serve({"argv": ["khong-co-lenh"]}, self.req("w", "b.mp4"))
        self.assertEqual(lines, ["@@SUBSWAP_DONE 2", "@@SUBSWAP_DONE 3"])


if __name__ == "__main__":
    unittest.main()
