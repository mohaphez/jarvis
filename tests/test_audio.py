import unittest
from math import sqrt
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np
from numpy.typing import NDArray

from jarvis import audio
from jarvis.config import VoiceOptions
from jarvis.contracts import FRAME_BYTES, FRAME_SAMPLES, AudioMode
from jarvis.processing import CaptureProcessor
from tests.audio_fixtures import pcm


class DuplexPlayoutTest(unittest.IsolatedAsyncioTestCase):
    async def test_100_ms_reserve_absorbs_a_gap_and_restarts_after_flush(self) -> None:
        frames = audio._Frames(
            AudioMode.CONVERSATION, VoiceOptions(buffer_ms=100), None
        )
        quiet = pcm(0)
        output = memoryview(bytearray(FRAME_BYTES))

        async def tick() -> bytes:
            frames.duplex(memoryview(quiet), output, FRAME_SAMPLES, None, None)
            _, reference = await frames.read()
            self.assertTrue(
                reference == output, "rendered reference differs from output"
            )
            return bytes(output)

        for sample in range(1, 6):
            frames.play(pcm(sample))
            self.assertTrue(await tick() == quiet, "playback started before 100 ms")

        for sample in range(1, 6):
            self.assertTrue(await tick() == pcm(sample), f"misordered frame {sample}")

        self.assertTrue(await tick() == quiet)
        frames.play(pcm(6))
        self.assertTrue(await tick() == quiet)
        frames.silence()
        frames.play(pcm(7))
        for _ in range(5):
            self.assertTrue(await tick() == quiet, "flush did not reset priming")
        self.assertTrue(await tick() == pcm(7), "flushed audio survived the restart")


class EchoCancellationTest(unittest.TestCase):
    def process_frames(
        self, speaker: NDArray[np.float64], microphone: NDArray[np.float64]
    ) -> NDArray[np.float64]:
        processor = CaptureProcessor(VoiceOptions(noise_suppression=False), None)
        played = np.rint(speaker).astype("<i2").reshape(-1, FRAME_SAMPLES)
        recorded = np.rint(microphone).astype("<i2").reshape(-1, FRAME_SAMPLES)
        filtered = [
            np.frombuffer(processor.process(capture.tobytes(), render.tobytes()), "<i2")
            for capture, render in zip(recorded, played, strict=True)
        ]
        result: NDArray[np.float64] = np.concatenate(filtered, dtype=np.float64)
        return result

    def rms(self, signal: NDArray[np.float64]) -> float:
        return sqrt(float(np.mean(np.square(signal))))

    def test_removes_two_delayed_paths_while_preserving_near_end_speech(self) -> None:
        rng = np.random.default_rng(42)
        samples = 32 * FRAME_SAMPLES
        speaker = rng.integers(-6000, 6001, samples).astype(np.float64)
        echo = np.zeros_like(speaker)
        echo[2880:] = 0.5 * speaker[:-2880]
        echo[5200:] += 0.25 * speaker[:-5200]
        speech_start = 24 * FRAME_SAMPLES
        time = np.arange(samples - speech_start)
        speech = np.rint(1600 * np.sin(time * 0.031) + 850 * np.sin(time * 0.083))
        microphone = echo.copy()
        microphone[speech_start:] += speech
        filtered = self.process_frames(speaker, microphone)

        self.assertLess(self.rms(filtered[10 * FRAME_SAMPLES : speech_start]), 10)
        self.assertLess(self.rms(filtered[speech_start:] - speech), 200)

    def test_acquires_a_delayed_path_in_broadband_noise(self) -> None:
        rng = np.random.default_rng(42)
        samples = 32 * FRAME_SAMPLES
        speaker = np.convolve(rng.normal(size=samples), np.hanning(96), mode="same")
        speaker = np.rint(speaker * (2200 / np.std(speaker)))
        noise = rng.normal(0, 150, size=samples)
        microphone = noise.copy()
        microphone[2880:] += 0.5 * speaker[:-2880]
        filtered = self.process_frames(speaker, microphone)

        self.assertLess(self.rms(filtered[10 * FRAME_SAMPLES :]), 200)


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
