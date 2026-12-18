"""FEAT-025: chèn câu kêu gọi follow vào quãng nghỉ của giọng lồng tiếng (dub.py).
Chạy trong thư mục subswap: pytest -q test_dub.py  (hoặc python -m unittest test_dub)."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dub  # noqa: E402

SR = dub.SR
DC = {"vieneu_voice": "Mai Anh", "voice": "vi-VN-HoaiMyNeural", "bg_volume": 0.15}


def track_with(total, *voiced):
    """Track `total` giây, có giọng (0.5) trong các khoảng [a, b) giây."""
    x = np.zeros(int(total * SR), dtype=np.float32)
    for a, b in voiced:
        x[int(a * SR):int(b * SR)] = 0.5
    return x


class PickSecond:
    def choice(self, seq):
        return seq[1]


class FindGapsTest(unittest.TestCase):
    def test_tc10_gap_exactly_follow_plus_one_second_fits_and_shorter_does_not(self):
        need = SR  # câu follow 1s
        self.assertEqual(dub.find_gaps(track_with(20, (0, 6), (8, 20)), need), [int(6.5 * SR)])
        self.assertEqual(dub.find_gaps(track_with(20, (0, 6), (7.99, 20)), need), [])

    def test_tc11_gap_inside_first_5s_is_skipped_and_gap_crossing_5s_starts_at_5s(self):
        self.assertEqual(dub.find_gaps(track_with(20, (4.9, 20)), SR), [])
        self.assertEqual(dub.find_gaps(track_with(20, (0, 3), (12, 20)), SR), [5 * SR])

    def test_tc13_gap_at_video_end_ends_before_video_end(self):
        track = track_with(20, (0, 10))
        starts = dub.find_gaps(track, SR)
        self.assertEqual(starts, [int(10.5 * SR)])
        self.assertLessEqual(starts[0] + SR + int(0.5 * SR), len(track))
        self.assertEqual(dub.find_gaps(track_with(20, (0, 18.2)), SR), [])

    def test_tc12_track_full_of_voice_has_no_gap(self):
        self.assertEqual(dub.find_gaps(track_with(20, (0, 20)), SR), [])


class InsertFollowTest(unittest.TestCase):
    def setUp(self):
        self.st = dub.settings({**DC, "follow_text": "Hãy ủng hộ bằng 1 follow"})
        self.clips = tempfile.mkdtemp()
        self.decoded = []

    def run_insert(self, track, rng=None, synth=None, tempo=1.0):
        clip = np.full(SR, 0.3, dtype=np.float32)

        def decode(path, t=1.0):
            self.decoded.append(t)
            return clip

        synth = synth or (lambda texts, clips, st, progress=None: (
            {i: Path(clips) / "f.wav" for i in texts}, "vieneu:Mai Anh", 1.0))
        with mock.patch.object(dub, "synthesize", side_effect=synth) as s, mock.patch.object(dub, "decode", decode):
            return dub.insert_follow(track, self.st, tempo, self.clips, rng), s

    def test_tc9_two_gaps_inserts_once_into_gap_chosen_by_rng(self):
        track = track_with(20, (0, 6), (9, 10), (13, 20))
        out, _ = self.run_insert(track, PickSecond(), tempo=1.2)
        changed = np.flatnonzero(out != track)
        self.assertEqual((changed[0], changed[-1] + 1), (int(10.5 * SR), int(11.5 * SR)))
        self.assertEqual(self.decoded, [1.2])

    def test_tc12_no_gap_keeps_track_and_logs_reason(self):
        track = track_with(20, (0, 20))
        with self.assertLogs(dub.log, "INFO") as logs:
            out, _ = self.run_insert(track)
        self.assertTrue(np.array_equal(out, track))
        self.assertIn("không chèn câu follow", logs.output[0])

    def test_tc14_blank_follow_text_does_not_call_tts(self):
        self.st = dub.settings({**DC, "follow_text": "  \n "})
        self.assertEqual(self.st["follow_text"], "")
        track = track_with(20, (0, 3))
        out, synth = self.run_insert(track)
        self.assertIs(out, track)
        synth.assert_not_called()

    def test_tc16_tts_out_of_memory_keeps_track_logs_and_does_not_raise(self):
        def boom(*_a, **_k):
            raise MemoryError("bad allocation")

        track = track_with(20, (0, 3))
        with self.assertLogs(dub.log, "WARNING") as logs:
            out, _ = self.run_insert(track, synth=boom)
        self.assertIs(out, track)
        self.assertIn("bad allocation", logs.output[0])


class BuildTrackTempoTest(unittest.TestCase):
    def test_tc15_follow_uses_effective_tempo_including_fit_length_speedup(self):
        dc = {**DC, "max_speed": 1.0, "follow_text": "Follow nhé"}  # trần 1.0 → chỉ fit_length tăng tốc ×1.2
        seg = {"index": 0, "start": 0.0, "end": 1.0}
        synth = mock.Mock(return_value=({0: Path("c0.wav")}, "vieneu:Mai Anh", 1.0))
        decode = mock.Mock(side_effect=lambda path, tempo=1.0: np.full(int(SR * 1.2 / tempo), 0.5, dtype=np.float32))
        follow = mock.Mock(side_effect=lambda track, st, tempo, clips: track)
        with mock.patch.object(dub, "synthesize", synth), mock.patch.object(dub, "decode", decode), \
                mock.patch.object(dub, "fit_length", lambda t, d, w: np.zeros(int(d * SR), dtype=np.float32)), \
                mock.patch.object(dub, "insert_follow", follow):
            dub.build_track([seg], {0: "xin chào"}, 1.0, tempfile.mkdtemp(), dc)
        self.assertAlmostEqual(follow.call_args.args[2], 1.2, places=3)
        self.assertEqual(follow.call_args.args[1]["follow_text"], "Follow nhé.")


if __name__ == "__main__":
    unittest.main()
