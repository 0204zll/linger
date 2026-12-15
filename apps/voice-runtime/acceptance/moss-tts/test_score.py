import unittest

from score import flags, text_metrics


class ScoringTest(unittest.TestCase):
    complete = {"incomplete": False, "errors": 0, "audioMs": 10500}

    def test_intentional_refrain(self):
        text = "Come home. We went outside. Come home."
        result = text_metrics(text, text.lower())
        self.assertEqual(flags(self.complete, result, [0.75, 0.78]), [])

    def test_missing_middle_with_matching_end(self):
        result = text_metrics("First. Missing verse. Last.", "First. Last.")
        self.assertEqual(result["longest_loss"], 12)
        self.assertIn("omission", flags(self.complete, result, [0.76]))

    def test_unexpected_repeat_is_not_just_a_longer_recording(self):
        result = text_metrics("Part one. Part two.", "Part one. Part one. Part two.")
        self.assertIn("repetition", flags(self.complete, result, []))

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
