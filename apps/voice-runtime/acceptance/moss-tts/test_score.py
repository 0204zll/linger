import json
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import MagicMock

from score import analyze, flags, text_metrics


class ScoringTest(unittest.TestCase):
    complete = {"incomplete": False, "errors": 0, "audioMs": 10500}

    def test_intentional_refrain(self):
        text = "Come home. We went outside. Come home."
        result = text_metrics(text, text.lower())
        self.assertEqual(flags(self.complete, result, [0.75, 0.78]), [])

    def test_short_missing_tail_after_initials_even_with_low_global_error(self):
        lead = "A longer heading with two abbreviations, API and SDK "
        result = text_metrics(lead + "\u3042\u3044\u3046\u3048", lead)
        self.assertLess(result["cer"], 0.15)
        self.assertEqual(flags(self.complete, result, []), ["omission"])
        self.assertEqual(flags(self.complete, text_metrics(lead + "tail", lead), []), [])

    def test_gap_costing_a_frame_is_reported_separately(self):
        text = text_metrics("Ready", "Ready")
        self.assertEqual(flags(dict(self.complete, maxGapMs=19), text, []), [])
        self.assertEqual(flags(dict(self.complete, maxGapMs=20), text, []), ["playback_gap"])

    def test_missing_middle_with_matching_end(self):
        result = text_metrics("First. Missing verse. Last.", "First. Last.")
        self.assertEqual(result["longest_loss"], 12)
        self.assertIn("omission", flags(self.complete, result, [0.76]))

    def test_unexpected_repeat_is_not_just_a_longer_recording(self):
        result = text_metrics("Part one. Part two.", "Part one. Part one. Part two.")
        self.assertIn("repetition", flags(self.complete, result, []))

    def test_short_repeated_verse(self):
        verse = "\u7ea2\u8c46\u751f\u5357\u56fd"
        reference = "A short verse with a long introduction. " + verse
        text = text_metrics(reference, reference + verse)
        self.assertEqual(flags(self.complete, text, []), ["repetition"])
        intended = reference + verse
        self.assertEqual(flags(self.complete, text_metrics(intended, intended), []), [])

    def test_short_segment_preserves_last_measurable_speaker(self):
        np, recognizer, speaker = MagicMock(), MagicMock(), MagicMock()
        pcm = np.frombuffer.return_value
        pcm.__len__.return_value = 28800

        def slice_pcm(bounds):
            raw = MagicMock()
            scaled = raw.astype.return_value.__truediv__.return_value
            scaled.__len__.return_value = bounds.stop - bounds.start
            return raw

        pcm.__getitem__.side_effect = slice_pcm
        np.max.return_value = np.linalg.norm.return_value = 1.0
        embedding = np.asarray.return_value.__truediv__.return_value
        embedding.__matmul__.return_value = 0.42
        recognizer.create_stream.return_value.result.text = "hello"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "playback.json"
            run = dict(self.complete, starts=[0, 12000, 16800], reference="hello " * 3)
            path.write_text(json.dumps(run), encoding="utf-8")
            with wave.open(str(path.with_suffix(".wav")), "wb") as wav:
                wav.setparams((1, 2, 24000, 0, "NONE", ""))
                wav.writeframes(bytes(28800 * 2))
            result = analyze(path, recognizer, speaker, np)
        self.assertEqual(result["adjacent"], [None, 0.42])
        self.assertEqual(result["issues"], ["speaker_review"])

    def test_truncated_delivery_always_fails(self):
        result = text_metrics("Opening", "Opening")
        self.assertIn(
            "incomplete", flags(dict(self.complete, incomplete=True), result, [])
        )

    def test_voice_review_is_independent_of_transcription(self):
        result = text_metrics(
            "First verse. Second verse.", "First verse. Second verse."
        )
        self.assertEqual(flags(self.complete, result, [None, 0.45]), ["speaker_review"])

    def test_drop_from_a_stable_voice_above_absolute_floor(self):
        result = text_metrics("Words", "Words")
        self.assertEqual(
            flags(self.complete, result, [0.9, 0.82, 0.56]), ["speaker_review"]
        )
        self.assertEqual(flags(self.complete, result, [0.9, 0.82, 0.79]), [])
        self.assertEqual(
            flags(self.complete, result, [0.90, None, 0.63]), ["speaker_review"]
        )

    def test_inserted_words_are_not_necessarily_repeats(self):
        result = text_metrics("Just once.", "Just another time once.")
        self.assertIn("insertion", flags(self.complete, result, []))
        self.assertNotIn("repetition", flags(self.complete, result, []))

    def test_normalization_and_substitution(self):
        result = text_metrics("Abc, DEF! \u3042", "abcdeX\u3042")
        self.assertAlmostEqual(result["cer"], 1 / 7, places=4)
        self.assertEqual(flags(self.complete, result, []), [])


if __name__ == "__main__":
    unittest.main()
