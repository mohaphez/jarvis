import asyncio
import os
import sys
from atexit import unregister
from collections import deque
from collections.abc import Callable, Mapping
from contextlib import ExitStack
from hashlib import sha256
from importlib import import_module
from pathlib import Path
from stat import S_ISREG
from tempfile import TemporaryFile
from threading import Lock
from types import ModuleType
from typing import Protocol, cast

import numpy as np
from numpy.typing import NDArray

from ._worker import SerialWorker
from .config import VoiceOptions
from .contracts import FRAME_BYTES, FRAME_MS, FRAME_SAMPLES, SAMPLE_RATE, AudioMode
from .metrics import VoiceMetrics
from .playout import SILENCE, PlayoutBuffer
from .processing import CaptureProcessor

_CAPTURE_FRAMES = 5
_CALLBACK_TIMEOUT = 0.5
_DEVICE_TIMEOUT = 3.0
_DEVICE_STOPPED = "The audio stream stopped. Check the audio devices."
_DEVICE_CLOSED = "The audio stream is closed."
_WAKE_RATE = 16_000
_WAKE_FRAME_COUNT = 80 // FRAME_MS
_DOWNSAMPLE = SAMPLE_RATE // _WAKE_RATE
_FILTER_TAPS = 61
_WAKE_MODEL = "hey_jarvis_v0.1.onnx"
_MEL_MODEL = "melspectrogram.onnx"
_EMBEDDING_MODEL = "embedding_model.onnx"
_MODEL_HASHES = {
    _WAKE_MODEL: "94a13cfe60075b132f6a472e7e462e8123ee70861bc3fb58434a73712ee0d2cb",
    _MEL_MODEL: "ba2b0e0f8b7b875369a2c89cb13360ff53bac436f2895cced9f479fa65eb176f",
    _EMBEDDING_MODEL: "70d164290c1d095d1d4ee149bc5e00543250a7316b59f31d056cff7bd3075c1f",
}
_MODEL_SIZE_LIMIT = 2 * 1024 * 1024


class _RawStream(Protocol):
    def start(self) -> None: ...

    def close(self, *, ignore_errors: bool) -> None: ...


class _Frames:
    def __init__(
        self, mode: AudioMode, options: VoiceOptions, metrics: VoiceMetrics | None
    ) -> None:
        self.mode = mode
        self._loop = asyncio.get_running_loop()
        self._lock = Lock()
        self._ready = asyncio.Event()
        self._notifying = False
        self._stopped: str | None = None
        self._input: deque[tuple[bytes, bytes]] = deque(maxlen=_CAPTURE_FRAMES)
        self._metrics = metrics
        self._playout = (
            PlayoutBuffer(options, metrics) if mode is AudioMode.CONVERSATION else None
        )

    def _notify(self) -> None:
        with self._lock:
            self._notifying = False
            self._ready.set()

    def _signal_locked(self) -> None:
        if not self._notifying and not self._loop.is_closed():
            self._notifying = True
            try:
                self._loop.call_soon_threadsafe(self._notify)
            except RuntimeError:
                self._notifying = False

    def stop(self, reason: str) -> None:
        with self._lock:
            self._stop_locked(reason)

    def _stop_locked(self, reason: str) -> None:
        if self._stopped is None:
            self._stopped = reason
            self._input.clear()
            if self._playout is not None:
                self._playout.clear()
                if self._metrics is not None:
                    self._metrics.target_ms = 0
            self._signal_locked()

    def stopped(self) -> str | None:
        with self._lock:
            return self._stopped

    def finished(self) -> None:
        self.stop(_DEVICE_STOPPED)

    def capture(
        self, indata: memoryview, frames: int, _time: object, status: object
    ) -> None:
        self._exchange(indata, frames, status, outdata=None)

    def duplex(
        self,
        indata: memoryview,
        outdata: memoryview,
        frames: int,
        _time: object,
        status: object,
    ) -> None:
        if not self._exchange(indata, frames, status, outdata=outdata):
            outdata[:] = SILENCE if len(outdata) == FRAME_BYTES else bytes(len(outdata))

    def _exchange(
        self,
        indata: memoryview,
        frames: int,
        status: object,
        *,
        outdata: memoryview | None,
    ) -> bool:
        if self._stopped is not None:
            return False
        metrics = self._metrics
        if metrics is not None and status:
            metrics.device_overflows += bool(
                getattr(status, "input_overflow", False)
                or getattr(status, "output_overflow", False)
            )
            metrics.device_underflows += bool(
                getattr(status, "input_underflow", False)
                or getattr(status, "output_underflow", False)
            )
        if not self._lock.acquire(blocking=False):
            if metrics is not None:
                metrics.capture_drops += 1
            return False
        try:
            if self._stopped is not None:
                return False
            if (
                frames != FRAME_SAMPLES
                or len(indata) != FRAME_BYTES
                or (outdata is not None and len(outdata) != FRAME_BYTES)
            ):
                self._stop_locked("The audio device returned an unexpected frame size.")
                return False
            rendered = SILENCE
            if outdata is not None:
                if self._playout is not None:
                    rendered = self._playout.render()
                outdata[:] = rendered
            was_empty = not self._input
            if metrics is not None and len(self._input) == _CAPTURE_FRAMES:
                metrics.capture_drops += 1
            self._input.append((bytes(indata), rendered))
            if was_empty:
                self._signal_locked()
            return True
        finally:
            self._lock.release()

    async def read(self) -> tuple[bytes, bytes]:
        async with asyncio.timeout(_CALLBACK_TIMEOUT):
            while True:
                with self._lock:
                    if self._stopped is not None:
                        raise RuntimeError(self._stopped)
                    if self._input:
                        return self._input.popleft()
                    self._ready.clear()
                await self._ready.wait()

    def play(self, pcm: bytes) -> None:
        with self._lock:
            if self._stopped is None and self._playout is not None:
                self._playout.write(pcm)

    def silence(self) -> None:
        with self._lock:
            if self._stopped is None and self._playout is not None:
                self._playout.clear()


def _sounddevice() -> ModuleType:
    if sys.byteorder != "little":
        raise RuntimeError("Audio requires a little-endian Linux system.")
    try:
        return import_module("sounddevice")
    except Exception:
        raise RuntimeError(
            "Audio is unavailable. Install PortAudio and check the audio session."
        ) from None


def _skip_portaudio_exit() -> None:
    """Keep sounddevice from reentering the native driver at exit after failed cleanup."""
    handler = getattr(sys.modules.get("sounddevice"), "_exit_handler", None)
    if callable(handler):
        unregister(handler)


def _create_stream(frames: _Frames, options: VoiceOptions) -> _RawStream:
    device = _sounddevice()
    reason = frames.stopped()
    if reason is not None:
        raise RuntimeError(reason)
    callback: Callable[..., None]
    selected_device: int | tuple[int | None, int | None] | None = options.input_device
    if frames.mode is AudioMode.DETECTION:
        stream_type = device.RawInputStream
        callback = frames.capture
    else:
        stream_type = device.RawStream
        callback = frames.duplex
        selected_device = (options.input_device, options.output_device)

    return cast(
        _RawStream,
        stream_type(
            device=selected_device,
            samplerate=SAMPLE_RATE,
            blocksize=FRAME_SAMPLES,
            channels=1,
            dtype="int16",
            latency="low",
            callback=callback,
            finished_callback=frames.finished,
        ),
    )


class _Capture:
    def __init__(
        self, mode: AudioMode, options: VoiceOptions, metrics: VoiceMetrics | None
    ) -> None:
        self.processor = (
            CaptureProcessor(options, metrics)
            if mode is AudioMode.CONVERSATION
            else None
        )
        self.frames = _Frames(mode, options, metrics)
        self._options = options
        self._stream: _RawStream | None = None
        self._worker = SerialWorker("jarvis-audio")
        self.opening = self._worker.submit(
            self._open,
            failure="Cannot open the audio device. Check audio settings and permissions.",
        )

    def _open(self) -> None:
        if self.frames.stopped() is not None:
            return
        stream = self._stream = _create_stream(self.frames, self._options)
        if self.frames.stopped() is None:
            try:
                stream.start()
            except Exception:
                self.frames.stop(
                    "Cannot start the audio device. Check the audio session."
                )

    def begin_close(self) -> asyncio.Future[None]:
        self.frames.stop(_DEVICE_CLOSED)
        return self._worker.finish(
            self._close,
            failure="Cannot close the audio device. Restart Jarvis before using audio again.",
        )

    def _close(self) -> None:
        stream, self._stream = self._stream, None
        if stream is not None:
            stream.close(ignore_errors=False)


def _observe_close(future: asyncio.Future[None]) -> None:
    if not future.cancelled():
        future.exception()


class Audio:
    """One PortAudio capture lifetime with bounded PCM buffers."""

    def __init__(
        self,
        *,
        options: VoiceOptions = VoiceOptions(),
        metrics: VoiceMetrics | None = None,
    ) -> None:
        self._options = options
        self._metrics = metrics
        self._capture: _Capture | None = None
        self._closing: asyncio.Future[None] | None = None

    async def open(self, mode: AudioMode) -> None:
        if mode is not AudioMode.DETECTION and mode is not AudioMode.CONVERSATION:
            raise ValueError("Invalid audio mode.")
        while self._closing is not None:
            await self.close()
        if self._capture is not None:
            raise RuntimeError("The audio stream is already open.")

        capture = _Capture(mode, self._options, self._metrics)
        self._capture = capture
        try:
            async with asyncio.timeout(_DEVICE_TIMEOUT):
                await capture.opening
            reason = capture.frames.stopped()
            if reason is not None:
                raise RuntimeError(reason)
        except TimeoutError:
            self._begin_close(capture)
            raise RuntimeError(
                "The audio device did not open in time. Check the audio session."
            ) from None
        except BaseException:
            self._begin_close(capture)
            raise

    async def read(self) -> bytes:
        capture = self._capture
        if capture is None:
            raise RuntimeError(_DEVICE_CLOSED)
        try:
            pcm, rendered = await capture.frames.read()
            if capture.processor is not None:
                return capture.processor.process(pcm, rendered)
            return pcm
        except TimeoutError:
            self._begin_close(capture)
            raise RuntimeError(
                "The audio device stopped delivering frames. Check the audio connection."
            ) from None
        except RuntimeError:
            self._begin_close(capture)
            raise

    def play(self, pcm: bytes) -> None:
        if len(pcm) % 2:
            raise ValueError("Playback must contain whole PCM16 samples.")
        if self._capture is not None:
            self._capture.frames.play(pcm)

    def silence(self) -> None:
        if self._capture is not None:
            self._capture.frames.silence()

    def _begin_close(self, capture: _Capture) -> None:
        if self._capture is capture:
            self._closing = capture.begin_close()
            self._capture = None
            self._closing.add_done_callback(_observe_close)
            if capture.processor is not None:
                capture.processor.clear()

    async def close(self) -> None:
        if self._capture is not None:
            self._begin_close(self._capture)
        closing = self._closing
        if closing is None:
            return
        try:
            async with asyncio.timeout(_DEVICE_TIMEOUT):
                await asyncio.shield(closing)
        except TimeoutError:
            _skip_portaudio_exit()
            raise TimeoutError(
                "The audio device did not close in time. Check the audio session."
            ) from None
        except RuntimeError:
            _skip_portaudio_exit()
            raise
        if self._closing is closing:
            self._closing = None


def _verified_model(model_dir: Path, filename: str) -> bytes:
    try:
        descriptor = os.open(model_dir / filename, os.O_PATH)
        try:
            if not S_ISREG(os.fstat(descriptor).st_mode):
                raise OSError
            with open(f"/proc/self/fd/{descriptor}", "rb") as asset:
                content = asset.read(_MODEL_SIZE_LIMIT + 1)
        finally:
            os.close(descriptor)
    except OSError:
        raise RuntimeError(
            f"Wake model {filename} is unavailable. Check the model directory."
        ) from None
    if (
        len(content) > _MODEL_SIZE_LIMIT
        or sha256(content).hexdigest() != _MODEL_HASHES[filename]
    ):
        raise RuntimeError(
            f"Wake model {filename} failed SHA256 verification. Install the approved model files."
        )
    return content


class _WakeModel(Protocol):
    def predict(self, pcm: NDArray[np.int16]) -> Mapping[str, object]: ...

    def reset(self) -> None: ...


def _load_wake_model(model_dir: Path) -> tuple[_WakeModel, str]:
    with ExitStack() as assets:
        paths: dict[str, Path] = {}
        for filename in _MODEL_HASHES:
            content = _verified_model(model_dir, filename)
            try:
                asset = assets.enter_context(TemporaryFile())
                asset.write(content)
                asset.flush()
            except OSError:
                raise RuntimeError(
                    "Cannot prepare the wake model for local inference."
                ) from None
            paths[filename] = Path(f"/proc/self/fd/{asset.fileno()}")

        wake_path = paths[_WAKE_MODEL]
        try:
            model = import_module("openwakeword.model").Model(
                wakeword_models=[str(wake_path)],
                inference_framework="onnx",
                melspec_model_path=str(paths[_MEL_MODEL]),
                embedding_model_path=str(paths[_EMBEDDING_MODEL]),
            )
        except Exception:
            raise RuntimeError(
                "Cannot load the approved wake model. Check the local ONNX installation."
            ) from None
        return cast(_WakeModel, model), wake_path.name


class WakeDetector:
    """Local wake detection for one standby lifetime, with serial calls off the event loop."""

    def __init__(
        self, model_dir: Path, *, threshold: float = VoiceOptions().wake_threshold
    ) -> None:
        self._model, self._model_key = _load_wake_model(model_dir)
        self._threshold = threshold
        self.last_score = 0.0
        signal = import_module("scipy.signal")
        self._filter = cast(
            NDArray[np.float64], signal.firwin(_FILTER_TAPS, 1 / _DOWNSAMPLE)
        )
        self._filter_state = np.zeros(_FILTER_TAPS - 1, dtype=np.float64)
        self._lfilter = signal.lfilter
        self._window = bytearray()

    def clear(self) -> None:
        """Clear standby audio and reset the model after outstanding inference finishes."""
        self.last_score = 0.0
        self._window.clear()
        self._filter_state.fill(0)
        try:
            self._model.reset()
        except Exception:
            raise RuntimeError("Cannot reset local wake detection.") from None

    def detect(self, pcm: bytes) -> bool:
        if len(pcm) != FRAME_BYTES:
            raise ValueError("Wake detection requires a complete PCM16 audio frame.")
        self._window.extend(pcm)
        if len(self._window) < _WAKE_FRAME_COUNT * FRAME_BYTES:
            return False

        audio = np.frombuffer(bytes(self._window), dtype="<i2")
        self._window.clear()
        filtered, next_state = cast(
            tuple[NDArray[np.float64], NDArray[np.float64]],
            self._lfilter(self._filter, [1.0], audio, zi=self._filter_state),
        )
        np.copyto(self._filter_state, next_state)
        samples = np.rint(filtered[::_DOWNSAMPLE]).clip(-32768, 32767).astype(np.int16)
        try:
            score = self._model.predict(samples).get(self._model_key)
        except Exception:
            raise RuntimeError("Local wake inference failed.") from None
        if not isinstance(score, (float, np.floating)) or not 0 <= score <= 1:
            raise RuntimeError("The local wake model returned an invalid score.")
        self.last_score = float(score)
        return self.last_score >= self._threshold


def diagnose(model_dir: Path | None, *, options: VoiceOptions = VoiceOptions()) -> str:
    device = _sounddevice()
    input_device, output_device = options.input_device, options.output_device
    microphone = (
        "default microphone" if input_device is None else f"microphone {input_device}"
    )
    speaker = "default speaker" if output_device is None else f"speaker {output_device}"
    try:
        device.check_input_settings(
            device=input_device, channels=1, dtype="int16", samplerate=SAMPLE_RATE
        )
    except Exception:
        raise RuntimeError(
            f"The {microphone} does not support 48 kHz mono PCM16."
        ) from None
    try:
        device.check_output_settings(
            device=output_device, channels=1, dtype="int16", samplerate=SAMPLE_RATE
        )
    except Exception:
        raise RuntimeError(
            f"The {speaker} does not support 48 kHz mono PCM16."
        ) from None

    devices = (
        "Default microphone and speaker"
        if input_device is None and output_device is None
        else f"{microphone.capitalize()} and {speaker}"
    )
    supported = f"{devices} support 48 kHz mono PCM16."
    if model_dir is None:
        return f"{supported} Wake detection is disabled."
    for filename in _MODEL_HASHES:
        _verified_model(model_dir, filename)
    return f"{supported} Wake model files verified."
