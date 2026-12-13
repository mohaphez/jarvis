import math

import numpy as np
from numpy.typing import NDArray

from .config import VoiceOptions
from .contracts import FRAME_BYTES, FRAME_SAMPLES, SAMPLE_RATE
from .metrics import VoiceMetrics

_PCM16 = np.dtype("<i2")
_SILENCE = bytes(FRAME_BYTES)
_MAX_DELAY = SAMPLE_RATE // 4
_REFERENCE_SAMPLES = _MAX_DELAY + FRAME_SAMPLES
_REFERENCE_FRAMES = math.ceil(_REFERENCE_SAMPLES / FRAME_SAMPLES)
_CORRELATION_SIZE = 1 << (_REFERENCE_SAMPLES - 1).bit_length()
_MIN_REFERENCE_ENERGY = FRAME_SAMPLES * 16**2
_PREEMPHASIS = 0.95
_ACQUIRE_CORRELATION = 0.90
_MIN_PATH_CORRELATION = 0.55
_SINGLE_PATH_CORRELATION = 0.99
_CORRELATION_TIE = 0.001
_DELAY_TOLERANCE = 2
_MIN_REFLECTION_DELAY = SAMPLE_RATE // 4_000
_TRACK_CORRELATION = 0.20
_MAX_ECHO_GAIN = 0.95
_MIN_FIT_IMPROVEMENT = FRAME_SAMPLES * 16**2
_MIN_NOISE_ENERGY = FRAME_SAMPLES * 8**2
_MAX_NOISE_ENERGY = FRAME_SAMPLES * 700**2
_NOISE_FLATNESS = 0.35
_NOISE_FRAMES = 3
_NOISE_GAIN = 0.35

_EchoModel = tuple[tuple[int, float], ...]


def _preemphasize(samples: NDArray[np.float64]) -> NDArray[np.float64]:
    return samples[1:] - _PREEMPHASIS * samples[:-1]


def _energy(samples: NDArray[np.float64]) -> float:
    return float(np.dot(samples, samples))


def _broadband(samples: NDArray[np.float64]) -> bool:
    power = np.square(np.abs(np.fft.rfft(samples))) + 1.0
    return bool(np.exp(np.mean(np.log(power))) >= _NOISE_FLATNESS * np.mean(power))


def _reference_spectrum(
    reference: NDArray[np.float64], window_size: int
) -> tuple[NDArray[np.complex128], NDArray[np.float64]]:
    spectrum: NDArray[np.complex128] = np.fft.rfft(reference, _CORRELATION_SIZE)
    cumulative = np.empty(reference.size + 1, dtype=np.float64)
    cumulative[0] = 0
    np.cumsum(np.square(reference), out=cumulative[1:])
    power = np.maximum(
        cumulative[window_size:] - cumulative[:-window_size],
        _MIN_REFERENCE_ENERGY,
    )
    return spectrum, power


def _delay_correlations(
    capture: NDArray[np.float64],
    reference_fft: NDArray[np.complex128],
    reference_power: NDArray[np.float64],
) -> NDArray[np.float64]:
    """Return absolute normalized correlations for all causal sample offsets."""
    spectrum = reference_fft * np.fft.rfft(capture, _CORRELATION_SIZE).conj()
    correlation: NDArray[np.float64] = np.fft.irfft(spectrum, _CORRELATION_SIZE)[
        : _MAX_DELAY + 1
    ]
    scale = np.sqrt(reference_power * max(_energy(capture), 1.0))
    scores: NDArray[np.float64] = np.abs(correlation) / scale
    return scores


def _fit_echo(
    capture: NDArray[np.float64],
    reference: NDArray[np.float64],
    offsets: tuple[int, ...],
) -> tuple[NDArray[np.float64], NDArray[np.float64]]:
    windows = np.column_stack(
        [reference[start : start + capture.size] for start in offsets]
    )
    gains: NDArray[np.float64] = np.linalg.lstsq(windows, capture, rcond=None)[0]
    return gains, windows @ gains


class CaptureProcessor:
    """Process paired microphone and rendered PCM16 frames for one capture lifetime."""

    def __init__(self, options: VoiceOptions, metrics: VoiceMetrics | None) -> None:
        self._options = options
        self._metrics = metrics
        self._reference = np.zeros(_REFERENCE_SAMPLES, dtype=np.float64)
        self.clear()

    def clear(self) -> None:
        """Erase retained playback samples and reset estimates before reuse."""
        self._clear_reference()
        self._noise_energy = 0.0
        self._noise_frames = 0

    def _clear_reference(self) -> None:
        self._reference.fill(0)
        self._reference_frames = 0
        self._candidate_offsets: tuple[int, ...] = ()
        self._echo_model: _EchoModel = ()

    def process(self, capture: bytes, rendered: bytes) -> bytes:
        if len(capture) != FRAME_BYTES or len(rendered) != FRAME_BYTES:
            raise ValueError("Capture processing requires two complete PCM16 frames.")
        has_reference = self._options.echo_cancellation and self._record(rendered)
        if not has_reference and not self._options.noise_suppression:
            return capture

        samples = np.frombuffer(capture, dtype=_PCM16).astype(np.float64)
        energy = _energy(samples)
        cancelled = has_reference and self._subtract_echo(samples, energy)
        if cancelled:
            if self._metrics is not None:
                self._metrics.echo_frames += 1
            energy = _energy(samples)
        suppressed = self._options.noise_suppression and self._stationary_noise(
            samples, energy
        )
        if suppressed:
            samples *= _NOISE_GAIN
        if not cancelled and not suppressed:
            return capture

        np.rint(samples, out=samples)
        np.clip(samples, -32768, 32767, out=samples)
        return samples.astype(_PCM16).tobytes()

    def _record(self, rendered: bytes) -> bool:
        if rendered != _SILENCE:
            self._reference_frames = _REFERENCE_FRAMES
        elif self._reference_frames == 0:
            return False
        else:
            self._reference_frames -= 1
            if self._reference_frames == 0:
                self._clear_reference()
                return False

        self._reference[:-FRAME_SAMPLES] = self._reference[FRAME_SAMPLES:]
        self._reference[-FRAME_SAMPLES:] = np.frombuffer(rendered, dtype=_PCM16)
        return True

    def _subtract_echo(self, samples: NDArray[np.float64], energy: float) -> bool:
        """Confirm echo paths across frames and reuse the fit during double talk."""
        if energy == 0:
            self._candidate_offsets = ()
            return False

        capture = _preemphasize(samples)
        echo = self._tracked_echo(samples, capture)
        residual_energy = energy if echo is None else _energy(samples - echo)
        if echo is not None and residual_energy <= _MIN_FIT_IMPROVEMENT:
            self._candidate_offsets = ()
            samples -= echo
            return True

        emphasized_offsets = self._echo_offsets(capture)
        offsets = emphasized_offsets or self._raw_echo_offsets(samples)
        previous = self._candidate_offsets
        self._candidate_offsets = offsets
        if (
            offsets
            and len(offsets) == len(previous)
            and all(
                abs(start - last) <= _DELAY_TOLERANCE
                for start, last in zip(offsets, previous, strict=True)
            )
        ):
            gains, estimate = _fit_echo(samples, self._reference, offsets)
            residual = samples - estimate
            fit_energy = _energy(residual)
            if (
                np.linalg.norm(gains) <= _MAX_ECHO_GAIN
                and fit_energy + _MIN_FIT_IMPROVEMENT < residual_energy
                and (
                    (
                        emphasized_offsets
                        and fit_energy <= (1 - _SINGLE_PATH_CORRELATION**2) * energy
                    )
                    or (fit_energy <= _MAX_NOISE_ENERGY and _broadband(residual))
                )
            ):
                self._echo_model = tuple(zip(offsets, map(float, gains), strict=True))
                echo = estimate

        if echo is None:
            return False
        samples -= echo
        return True

    def _tracked_echo(
        self, samples: NDArray[np.float64], capture: NDArray[np.float64]
    ) -> NDArray[np.float64] | None:
        if not self._echo_model:
            return None
        echo = np.zeros_like(samples)
        for start, gain in self._echo_model:
            echo += gain * self._reference[start : start + FRAME_SAMPLES]
        emphasized = _preemphasize(echo)
        correlation = float(np.dot(capture, emphasized))
        if correlation <= _TRACK_CORRELATION * math.sqrt(
            _energy(capture) * _energy(emphasized)
        ):
            return None
        projection = float(np.dot(samples, echo))
        if projection <= 0:
            return None
        echo *= min(projection / _energy(echo), 1.0)
        return echo

    def _peak(self, scores: NDArray[np.float64]) -> int:
        peak = int(np.argmax(scores))
        if len(self._candidate_offsets) == 1:
            previous = self._candidate_offsets[0]
            if scores[previous] >= scores[peak] - _CORRELATION_TIE:
                return previous
        return peak

    def _raw_echo_offsets(self, samples: NDArray[np.float64]) -> tuple[int, ...]:
        """Propose a lag even when pre-emphasis amplifies broadband noise."""
        spectrum, power = _reference_spectrum(self._reference, samples.size)
        scores = _delay_correlations(samples, spectrum, power)
        start = self._peak(scores)
        return (start,) if scores[start] >= _ACQUIRE_CORRELATION else ()

    def _echo_offsets(self, capture: NDArray[np.float64]) -> tuple[int, ...]:
        """Fit a dominant path and look for a reflection in its residual."""
        reference = _preemphasize(self._reference)
        reference_fft, power = _reference_spectrum(reference, capture.size)
        scores = _delay_correlations(capture, reference_fft, power)
        primary = self._peak(scores)
        strength = scores[primary]
        if strength >= _SINGLE_PATH_CORRELATION:
            return (primary,)
        if strength < _MIN_PATH_CORRELATION:
            return ()

        window = reference[primary : primary + capture.size]
        gain = float(np.dot(capture, window)) / power[primary]
        residual = capture - gain * window
        reflections = _delay_correlations(residual, reference_fft, power)
        nearby_start = max(primary - _MIN_REFLECTION_DELAY + 1, 0)
        reflections[nearby_start : primary + _MIN_REFLECTION_DELAY] = 0.0
        secondary = int(np.argmax(reflections))
        if reflections[secondary] >= _MIN_PATH_CORRELATION:
            offsets = (min(primary, secondary), max(primary, secondary))
            _, estimate = _fit_echo(capture, reference, offsets)
            if _energy(capture - estimate) <= (1 - _ACQUIRE_CORRELATION**2) * _energy(
                capture
            ):
                return offsets
        return (primary,) if strength >= _ACQUIRE_CORRELATION else ()

    def _stationary_noise(self, samples: NDArray[np.float64], energy: float) -> bool:
        if _MIN_NOISE_ENERGY <= energy <= _MAX_NOISE_ENERGY and _broadband(samples):
            if 0.8 * self._noise_energy <= energy <= 1.25 * self._noise_energy:
                self._noise_frames = min(self._noise_frames + 1, _NOISE_FRAMES)
            else:
                self._noise_frames = 1
            self._noise_energy = energy
            return self._noise_frames == _NOISE_FRAMES

        self._noise_energy = 0.0
        self._noise_frames = 0
        return False
