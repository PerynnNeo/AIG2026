"""Test cache ownership, temporal context and padding without model weights."""

import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from cached_vsr import CUT, FEATURES, IncrementalVSR, normalized_video


class TemporalFrontend:
    # Five position-dependent coefficients make missing context observable.
    def run(self, outputs, inputs):
        samples = inputs["video"][0, 0, :, 0, 0]
        padded = np.pad(samples, 2)
        values = np.convolve(padded, np.array([1, 2, 4, 8, 16], dtype=np.float32), "valid")
        return [np.repeat(values[:, None], FEATURES, axis=1)[None, ...]]


class GlobalEncoder:
    def run(self, outputs, inputs):
        features = inputs[CUT][0]
        return [features - features.mean(0)]


class CacheTest(unittest.TestCase):
    def setUp(self):
        self.reader = IncrementalVSR.__new__(IncrementalVSR)
        self.reader.front, self.reader.suffix = TemporalFrontend(), GlobalEncoder()
        self.reader.clear()
        rng = np.random.default_rng(19)
        self.video = rng.integers(0, 256, (50, 88, 88), np.uint8)

    def compare(self, crops, key):
        features, = self.reader.front.run([], {"video": normalized_video(crops)})
        expected, = self.reader.suffix.run([], {CUT: features})
        np.testing.assert_array_equal(self.reader.run(crops, key), expected)
        return self.reader.last_stats

    def test_append_slide_and_trim_padded_ends(self):
        self.assertEqual(self.compare(self.video[:30], "A")["reusedFrames"], 0)
        self.assertEqual(self.compare(self.video[:40], "A")["reusedFrames"], 28)
        self.assertEqual(self.compare(self.video[4:44], "A")["reusedFrames"], 32)
        self.assertEqual(self.compare(self.video[4:43], "A")["reusedFrames"], 37)
        self.assertEqual(self.compare(self.video[4:43], "A")["evaluatedFrontFrames"], 0)

    def test_interior_change_recomputes_its_neighborhood(self):
        self.compare(self.video, "A")
        amended = self.video.copy()
        amended[15] ^= 255
        amended[28] ^= 255
        self.assertEqual(self.compare(amended, "A")["reusedFrames"], len(amended) - 10)

    def test_session_isolation_clear_and_short_sequences(self):
        for length in [1, 2, 3, 4, 5, 50]:
            self.compare(self.video[:length], "A")
        self.assertEqual(self.compare(self.video, "B")["reusedFrames"], 0)
        self.reader.clear()
        self.assertEqual(self.compare(self.video, "B")["reusedFrames"], 0)
        for key in [None, None, "", "", "x" * 129, "x" * 129]:
            self.assertEqual(self.compare(self.video, key)["reusedFrames"], 0)

    def test_disjoint_and_repeated_image_content(self):
        self.compare(self.video[:20], "A")
        self.assertEqual(self.compare(self.video[30:], "A")["reusedFrames"], 0)
        still = np.repeat(self.video[:1], 20, axis=0)
        self.compare(still, "A")
        self.compare(still[5:10], "A")


if __name__ == "__main__":
    unittest.main()
