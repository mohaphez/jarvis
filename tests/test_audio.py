import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np

from jarvis import audio
from tests.audio_fixtures import pcm


class WakeDetectorTest(unittest.TestCase):
    def test_clear_erases_partial_and_backing_samples_before_reuse(self) -> None:
        model = Mock()
        model.predict.return_value = {"wake": 0.0}
        with patch.object(audio, "_load_wake_model", return_value=(model, "wake")):
            detector = audio.WakeDetector(Path("synthetic-model"))

        for _ in range(4):
            detector.detect(pcm(1200))
        self.assertEqual(model.predict.call_count, 1)
        self.assertGreater(np.count_nonzero(model.predict.call_args.args[0]), 0)
        detector.detect(pcm(1500))
        self.assertTrue(detector._window)
        self.assertGreater(np.count_nonzero(detector._filter_state), 0)

        detector.clear()
        model.reset.assert_called_once_with()
        self.assertEqual(len(detector._window), 0)
        state = detector._filter_state
        storage = state if state.base is None else state.base
        self.assertEqual(np.count_nonzero(storage), 0)

        model.predict.reset_mock()
        for _ in range(3):
            detector.detect(pcm(0))
        model.predict.assert_not_called()
        detector.detect(pcm(0))
        self.assertEqual(np.count_nonzero(model.predict.call_args.args[0]), 0)
