"""Cohere response adaptation tests without model files or hardware."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from cohere_v2_asr_worker import requested_language, timestamped_window


class CohereWordTimingTests(unittest.TestCase):
    def test_offsets_model_timestamps_to_the_recording_clock(self):
        row = timestamped_window("First word.", {"chunks": [
            {"text": "First", "timestamp": (0.1, 0.5)},
            {"text": "word.", "timestamp": (0.6, 0.8)},
        ]}, 20, 1)
        self.assertEqual(row["timestampSource"], "model-word-timestamps")
        self.assertEqual(row["speakerAttribution"], "unresolved")
        self.assertEqual((row["start"], row["end"]), (20.1, 20.8))
        self.assertEqual(row["words"][1], {"start": 20.6, "end": 20.8, "word": "word."})

    def test_incomplete_alignment_keeps_all_transcript_text_and_uses_audio_bounds(self):
        cases = [
            {"chunks": [], "alignment_error": "Too short"},
            {"chunks": [{"text": "First", "timestamp": (0, 0.5)}], "unaligned_words": [{"text": "word"}]},
            {"chunks": [{"text": "First", "timestamp": (0.1, 1.01)}]},
            {"chunks": [{"text": "First", "timestamp": (0, 0.6)}, {"text": "word", "timestamp": (0.3, 0.6)}]},
            {"chunks": [{"text": "First", "timestamp": (0, float("nan"))}]},
        ]
        for alignment in cases:
            with self.subTest(alignment=alignment):
                row = timestamped_window("First word", alignment, 20, 1)
                self.assertEqual((row["start"], row["end"], row["text"]), (20, 21, "First word"))
                self.assertEqual(row["timestampSource"], "audio-window")
                self.assertNotIn("words", row)

    def test_empty_text_has_no_segment(self):
        self.assertIsNone(timestamped_window("  ", {"chunks": []}, 0, 2))

    def test_supports_auto_and_normalizes_supported_language_tags(self):
        self.assertIsNone(requested_language("auto"))
        self.assertEqual(requested_language("es-AR"), "es")
        self.assertEqual(requested_language("zh_CN"), "zh")
        with self.assertRaises(ValueError):
            requested_language("ru")


if __name__ == "__main__":
    unittest.main()
