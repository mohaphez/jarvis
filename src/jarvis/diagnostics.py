import asyncio
import os
import sys
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from functools import partial
from math import log10, sqrt
from pathlib import Path
from select import POLLOUT, poll
from struct import Struct
from threading import Event, Thread

from ._terminal import write_notice
from ._worker import SerialWorker
from .audio import Audio, WakeDetector, _sounddevice
from .config import VoiceOptions
from .contracts import FRAME_BYTES, FRAME_MS, FRAME_SAMPLES, AudioMode
from .control import ControlError
from .metrics import VoiceMetrics

_METRICS_INTERVAL = 5.0
_PCM = Struct(f"<{FRAME_SAMPLES}h")
_FULL_SCALE = 32768
_WAKE_DEADLINE = 5.0
_WAKE_ERROR = "Cannot test the wake model. Check the model files with `jarvis doctor`."
_AUDIO_ERROR = (
    "Cannot check audio. Run `jarvis audio devices` and check the selected devices "
    "and microphone permissions."
)


def _write_metrics(fd: int, metrics: VoiceMetrics, stopped: Event) -> None:
    try:
        writable = poll()
        writable.register(fd, POLLOUT)
        while not stopped.wait(_METRICS_INTERVAL):
            if not writable.poll(0):
                continue
            line = (
                f"jarvis diagnostics capture_drops={metrics.capture_drops:d} "
                f"playback_drops={metrics.playback_drops:d} underruns={metrics.underruns:d} "
                f"device_overflows={metrics.device_overflows:d} "
                f"device_underflows={metrics.device_underflows:d} "
                f"buffered_ms={metrics.buffered_ms:d} target_ms={metrics.target_ms:d} "
                f"receive_gap_ms={metrics.receive_gap_ms:d} send_drops={metrics.send_drops:d} "
                f"interruptions={metrics.interruptions:d} echo_frames={metrics.echo_frames:d} "
                f"wake_score={metrics.wake_score:.3f} "
                f"reply_latency_ms={metrics.reply_latency_ms:d} "
                f"reply_wait_ms={metrics.reply_wait_ms:d} "
                f"playback_hold_ms={metrics.playback_hold_ms:d}\n"
            )
            os.write(fd, line.encode("ascii"))
    except OSError:
        pass
    finally:
        os.close(fd)


@contextmanager
def report_metrics(metrics: VoiceMetrics) -> Iterator[None]:
    try:
        fd = os.dup(sys.stderr.fileno())
    except (OSError, ValueError):
        yield
        return
    stopped = Event()
    try:
        Thread(target=_write_metrics, args=(fd, metrics, stopped), daemon=True).start()
    except RuntimeError:
        os.close(fd)
    try:
        yield
    finally:
        stopped.set()


def list_devices() -> str:
    try:
        backend = _sounddevice()
        devices = backend.query_devices()
        defaults = backend.default.device
        default_input, default_output = defaults[0], defaults[1]
        lines: list[str] = []
        for device in devices:
            index, name, inputs, outputs = (
                device["index"],
                device["name"],
                device["max_input_channels"],
                device["max_output_channels"],
            )
            if (
                type(index) is not int
                or index < 0
                or not isinstance(name, str)
                or type(inputs) is not int
                or inputs < 0
                or type(outputs) is not int
                or outputs < 0
            ):
                raise ValueError
            name = "".join(char for char in name[:120] if char.isprintable()).strip()
            roles = []
            if inputs:
                roles.append("default input" if index == default_input else "input")
            if outputs:
                roles.append("default output" if index == default_output else "output")
            capability = ", ".join(roles) or "no input or output"
            lines.append(f"{index}  {name or 'Unnamed device'} ({capability})")
    except Exception:
        raise ControlError(
            "Cannot list audio devices. Check PortAudio and the desktop audio session."
        ) from None
    return (
        "\n".join(lines) or "No audio devices found. Check the desktop audio settings."
    )


def _dbfs(amplitude: float) -> float:
    return 20 * log10(max(amplitude, 0.5) / _FULL_SCALE)


@dataclass(slots=True)
class _Levels:
    frames: int = 0
    energy: int = 0
    peak: int = 0
    wake_score: float = 0.0
    detected: bool = False

    def observe(self, pcm: bytes) -> None:
        if len(pcm) != FRAME_BYTES:
            raise ControlError(_AUDIO_ERROR)
        samples = _PCM.unpack(pcm)
        self.frames += 1
        self.energy += sum(sample * sample for sample in samples)
        self.peak = max(self.peak, -min(samples), max(samples))

    @property
    def rms_dbfs(self) -> float:
        return _dbfs(sqrt(self.energy / (self.frames * FRAME_SAMPLES)))

    def summary(self) -> str:
        return (
            f"Input level {self.rms_dbfs:.1f} dBFS RMS, "
            f"peak {_dbfs(self.peak):.1f} dBFS over {self.frames} frames."
        )


@asynccontextmanager
async def _capture(options: VoiceOptions, mode: AudioMode) -> AsyncIterator[Audio]:
    try:
        device = Audio(options=options)
        try:
            await device.open(mode)
            yield device
        finally:
            await device.close()
    except ControlError:
        raise
    except (RuntimeError, OSError):
        raise ControlError(_AUDIO_ERROR) from None


async def _measure(
    device: Audio,
    seconds: int,
    prompt: str,
    detect: Callable[[bytes], Awaitable[tuple[bool, float]]] | None = None,
) -> _Levels:
    levels = _Levels()
    deadline = asyncio.timeout(seconds)
    try:
        async with deadline:
            Thread(target=write_notice, args=(sys.stdout, prompt), daemon=True).start()
            for _ in range(seconds * 1000 // FRAME_MS):
                pcm = await device.read()
                levels.observe(pcm)
                if detect is not None:
                    levels.detected, score = await detect(pcm)
                    levels.wake_score = max(levels.wake_score, score)
                    if levels.detected:
                        break
    except TimeoutError:
        if not deadline.expired():
            raise
    if levels.frames == 0:
        raise ControlError(_AUDIO_ERROR)
    return levels


async def test_audio(options: VoiceOptions, seconds: int) -> str:
    async with _capture(options, AudioMode.CONVERSATION) as device:
        levels = await _measure(
            device, seconds, "Speak normally to check the microphone level."
        )
    if levels.peak >= 0.98 * _FULL_SCALE:
        advice = "The input is near clipping. Lower the microphone gain and try again."
    elif levels.rms_dbfs < -45:
        advice = "Input is quiet. Check the microphone selection, mute and gain."
    else:
        advice = (
            "The input and output stream opened and the microphone picked up sound."
        )
    return f"{levels.summary()}\n{advice}"


async def calibrate_audio(options: VoiceOptions, seconds: int) -> str:
    async with _capture(options, AudioMode.DETECTION) as device:
        levels = await _measure(
            device, seconds, "Stay quiet to measure the room's noise level."
        )
    if levels.rms_dbfs >= -35:
        advice = "Background sound is high. Reduce nearby noise or lower microphone gain, then retry."
    else:
        advice = "Background sound is low. Run `jarvis audio test` and speak at your usual distance."
    return f"{levels.summary()}\n{advice}"


@asynccontextmanager
async def _local_wake(
    model_dir: Path, threshold: float
) -> AsyncIterator[Callable[[bytes], Awaitable[tuple[bool, float]]]]:
    worker = SerialWorker("jarvis-wake-test")
    detector: WakeDetector | None = None
    try:
        async with asyncio.timeout(_WAKE_DEADLINE):
            detector = await worker.submit(
                partial(WakeDetector, model_dir, threshold=threshold),
                failure=_WAKE_ERROR,
            )
        predict = detector.detect

        async def detect(pcm: bytes) -> tuple[bool, float]:
            try:
                async with asyncio.timeout(0.5):
                    detected = await worker.submit(
                        partial(predict, pcm), failure=_WAKE_ERROR
                    )
            except (RuntimeError, TimeoutError):
                raise ControlError(_WAKE_ERROR) from None
            return detected, detector.last_score

        yield detect
    except ControlError:
        raise
    except (RuntimeError, TimeoutError):
        raise ControlError(_WAKE_ERROR) from None
    finally:
        try:
            async with asyncio.timeout(_WAKE_DEADLINE):
                await worker.finish(
                    detector.clear if detector is not None else lambda: None,
                    failure=_WAKE_ERROR,
                )
        except (RuntimeError, TimeoutError):
            raise ControlError(_WAKE_ERROR) from None


async def test_wake(model_dir: Path, options: VoiceOptions, seconds: int) -> str:
    threshold = options.wake_threshold
    async with _local_wake(model_dir, threshold) as detect:
        async with _capture(options, AudioMode.DETECTION) as device:
            levels = await _measure(device, seconds, 'Say "Hey Jarvis" now.', detect)
    if levels.detected:
        advice = "Wake phrase detected."
    elif levels.wake_score >= threshold - 0.1 and levels.wake_score > 0:
        advice = (
            "The score was close. Move closer and repeat the phrase at a normal volume."
        )
    else:
        advice = (
            "Wake phrase missed. Check the microphone with `jarvis audio test`, "
            "then repeat the phrase in a quieter room."
        )
    return (
        f"{levels.summary()}\n"
        f"Highest wake score {levels.wake_score:.3f}, threshold {threshold:.3f}.\n"
        f"{advice}"
    )
