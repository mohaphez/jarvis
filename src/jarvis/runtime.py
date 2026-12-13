import asyncio
import struct
import sys
import unicodedata
from collections.abc import Awaitable, Callable, Coroutine
from dataclasses import dataclass
from enum import Enum, auto
from functools import partial
from pathlib import Path
from queue import Queue
from threading import Event, Thread

from . import audio, provider
from ._terminal import write_notice
from ._worker import SerialWorker
from .config import VoiceOptions
from .contracts import (
    FRAME_BYTES,
    FRAME_MS,
    FRAME_SAMPLES,
    AudioDevice,
    AudioMode,
    Playback,
    State,
    UserSpeech,
    VoiceSession,
)
from .metrics import VoiceMetrics

_CONNECT_TIMEOUT = 20.0
_DEVICE_TIMEOUT = 5.0
_CLOSE_TIMEOUT = 5.0
_SPEECH_THRESHOLD = FRAME_SAMPLES * 600**2
_INTERRUPTION_RMS = {"low": 1200, "medium": 800, "high": 400}
_ONSET_FRAMES = 3
_PLAYBACK_TAIL = 0.25
_LOCAL_QUIET_FRAMES = 3
_INTERRUPT_REMOTE_QUIET = 5
_INTERRUPT_REMOTE_GAP = 0.25
_INTERRUPT_OVERLAP = (_LOCAL_QUIET_FRAMES + 1) * FRAME_MS / 1000
_REMOTE_QUIET_ENERGY = FRAME_SAMPLES * 180**2
_REPLY_NOTICE_DELAY = 2.0
_REPLY_NOTICE = "Jarvis is still waiting for a voice reply."
_MAX_TIMING_MS = 3_600_000
_CONTROL_GAP = 0.4
_CONTROL_LIMIT = 96
_SAMPLES = struct.Struct(f"<{FRAME_SAMPLES}h")
_PERSIAN_LETTERS = str.maketrans({"ي": "ی", "ك": "ک", "\u200c": " "})
_DETECTOR_FAILURE = "Local wake detection failed."


class _SpokenCommand(Enum):
    SLEEP = auto()
    STOP_TALKING = auto()


_SPOKEN_COMMANDS = {
    "sleep": _SpokenCommand.SLEEP,
    "go to sleep": _SpokenCommand.SLEEP,
    "بخواب": _SpokenCommand.SLEEP,
    "برو بخواب": _SpokenCommand.SLEEP,
    "برو به خواب": _SpokenCommand.SLEEP,
    "برو به حالت خواب": _SpokenCommand.SLEEP,
    "stop talking": _SpokenCommand.STOP_TALKING,
    "حرف نزن": _SpokenCommand.STOP_TALKING,
    "دیگه حرف نزن": _SpokenCommand.STOP_TALKING,
    "صحبت نکن": _SpokenCommand.STOP_TALKING,
    "دیگه صحبت نکن": _SpokenCommand.STOP_TALKING,
    "ساکت شو": _SpokenCommand.STOP_TALKING,
}


def _spoken_command(text: str) -> _SpokenCommand | None:
    text = unicodedata.normalize("NFKC", text).casefold().translate(_PERSIAN_LETTERS)
    words = "".join(
        " " if unicodedata.category(letter).startswith("P") else letter
        for letter in text
        if not unicodedata.combining(letter)
    ).split()
    while words and words[0] in {"jarvis", "جارویس", "please", "لطفا"}:
        words.pop(0)
    while words and words[-1] in {"jarvis", "جارویس", "please", "لطفا"}:
        words.pop()
    return _SPOKEN_COMMANDS.get(" ".join(words))


def _frame_energy(pcm: bytes) -> int:
    samples: tuple[int, ...] = _SAMPLES.unpack(pcm)
    return sum(sample * sample for sample in samples)


def _duration_ms(start: float, now: float) -> int:
    return min(_MAX_TIMING_MS, max(0, round((now - start) * 1000)))


def _indicate(messages: Queue[str | Event | None]) -> None:
    while (message := messages.get()) is not None:
        if isinstance(message, str):
            write_notice(sys.stderr, message)
        elif not message.is_set():
            write_notice(sys.stderr, _REPLY_NOTICE)


@dataclass(slots=True)
class _PlaybackAfterInterrupt:
    """Infer a response boundary from quiet audio or a gap in media delivery.

    RTP audio carries no response ID. A transport gap can also mean packet loss,
    and an old response can cross an acoustic pause.
    """

    started_at: float
    last_remote_frame: float
    remote_quiet: int = 0
    overlap_at: float | None = None

    def accepts(self, energy: int, now: float, local_quiet: int) -> bool:
        remote_gap = now - self.last_remote_frame >= _INTERRUPT_REMOTE_GAP
        self.last_remote_frame = now
        if energy <= _REMOTE_QUIET_ENERGY:
            self.remote_quiet = min(self.remote_quiet + 1, _INTERRUPT_REMOTE_QUIET)
            self.overlap_at = None
            return False
        remote_boundary = remote_gap or self.remote_quiet == _INTERRUPT_REMOTE_QUIET
        self.remote_quiet = 0
        if local_quiet == _LOCAL_QUIET_FRAMES:
            return remote_boundary or (
                self.overlap_at is not None
                and energy >= _SPEECH_THRESHOLD
                and now <= self.overlap_at + _INTERRUPT_OVERLAP
            )
        if remote_boundary and local_quiet:
            self.overlap_at = now
        return False


class _StandbyDetector:
    """Run one detector serially on a daemon thread.

    The queue holds one request, a reset, and a stop marker. If a call finishes
    after the cleanup deadline, the worker still resets the detector in order.
    """

    def __init__(self, threshold: float, metrics: VoiceMetrics | None) -> None:
        self._threshold = threshold
        self._metrics = metrics
        self._detector: audio.WakeDetector | None = None
        self._worker = SerialWorker("jarvis-wake-detector")

    async def ready(self, model_dir: Path) -> None:
        async with asyncio.timeout(_DEVICE_TIMEOUT):
            await self._worker.submit(
                partial(self._open, model_dir), failure=_DETECTOR_FAILURE
            )

    async def detect(self, pcm: bytes) -> bool:
        async with asyncio.timeout(_DEVICE_TIMEOUT):
            return await self._worker.submit(
                partial(self._detect, pcm), failure=_DETECTOR_FAILURE
            )

    async def clear(self) -> None:
        cleared = self._worker.finish(self._reset, failure=_DETECTOR_FAILURE)
        async with asyncio.timeout(_CLOSE_TIMEOUT):
            await cleared

    def _open(self, model_dir: Path) -> None:
        self._detector = audio.WakeDetector(model_dir, threshold=self._threshold)

    def _detect(self, pcm: bytes) -> bool:
        if self._detector is None:
            raise RuntimeError("The wake detector is unavailable.")
        detected = self._detector.detect(pcm)
        if self._metrics is not None:
            self._metrics.wake_score = self._detector.last_score
        return detected

    def _reset(self) -> None:
        detector, self._detector = self._detector, None
        if detector is not None:
            detector.clear()


class _Conversation:
    def __init__(
        self,
        device: AudioDevice,
        session: VoiceSession,
        *,
        is_active: Callable[[], bool],
        sleep: Callable[[str | None], None],
        options: VoiceOptions = VoiceOptions(),
        metrics: VoiceMetrics | None = None,
        report_wait: Callable[[Event], None] | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._metrics = metrics
        self._idle_timeout = options.inactivity_timeout_seconds
        self._interrupt_energy = (
            FRAME_SAMPLES * _INTERRUPTION_RMS[options.interruption_sensitivity] ** 2
        )
        self._voice_energy = min(_SPEECH_THRESHOLD, self._interrupt_energy // 2)
        self._device = device
        self._session = session
        self._is_active = is_active
        self._sleep = sleep
        self._report_wait = report_wait
        self._clock = clock if clock is not None else asyncio.get_running_loop().time
        self._turn = 0
        self._last_activity = self._clock()
        self._playing_until = 0.0
        self._playback_hold: _PlaybackAfterInterrupt | None = None
        self._onset: list[bytes] = []
        self._local_quiet = 0
        self._voiced_frames = 0
        self._last_voiced_at: float | None = None
        self._wait_notice: Event | None = None
        self._speech: str | None = ""
        self._speech_until = 0.0

    async def run(self) -> None:
        try:
            async with asyncio.TaskGroup() as group:
                capture = group.create_task(self._capture())
                playback = group.create_task(self._receive())
                await asyncio.wait(
                    (capture, playback), return_when=asyncio.FIRST_COMPLETED
                )
                capture.cancel()
                playback.cancel()
        finally:
            self.end()

    def end(self) -> None:
        self._clear_reply_wait()
        self._playback_hold = None
        self._onset.clear()
        self._speech = ""
        if self._metrics is not None:
            self._metrics.reply_latency_ms = -1
            self._metrics.playback_hold_ms = -1

    async def _capture(self) -> None:
        while self._is_active():
            async with asyncio.timeout(_DEVICE_TIMEOUT):
                pcm = await self._device.read()
            if not self._is_active():
                return
            now = self._clock()
            command = self._take_spoken_command(now)
            if command is _SpokenCommand.SLEEP:
                self._sleep(None)
                return
            if now - self._last_activity >= self._idle_timeout:
                self._sleep("Jarvis ended the session after inactivity.")
                return
            if command is _SpokenCommand.STOP_TALKING:
                self._interrupt(now)
            self._send_audio(pcm, now)

    def _send_audio(self, pcm: bytes, now: float) -> None:
        energy = _frame_energy(pcm)
        voiced = energy >= self._voice_energy
        if now >= self._playing_until:
            for frame in self._onset:
                self._session.send(frame)
            self._onset.clear()
            if voiced:
                self._last_activity = now
            self._session.send(pcm)
            self._observe_capture(voiced, now)
            return
        threshold = self._interrupt_energy
        if self._onset:
            threshold //= 2
        if energy < threshold:
            self._onset.clear()
            return
        self._onset.append(pcm)
        if len(self._onset) == _ONSET_FRAMES:
            self._interrupt(now)
            self._last_activity = now
            for frame in self._onset:
                self._session.send(frame)
            self._onset.clear()
            self._voiced_frames = _ONSET_FRAMES - 1
            self._observe_capture(True, now)

    def _observe_capture(self, voiced: bool, now: float) -> None:
        hold = self._playback_hold
        if hold is not None and self._metrics is not None:
            self._metrics.playback_hold_ms = _duration_ms(hold.started_at, now)
        if voiced:
            if hold is not None:
                hold.overlap_at = None
            if self._local_quiet == _LOCAL_QUIET_FRAMES:
                self._clear_reply_wait()
            self._local_quiet = 0
            self._voiced_frames = min(self._voiced_frames + 1, _ONSET_FRAMES)
            if self._voiced_frames == _ONSET_FRAMES or self._last_voiced_at is not None:
                self._last_voiced_at = now
            return
        self._voiced_frames = 0
        self._local_quiet = min(self._local_quiet + 1, _LOCAL_QUIET_FRAMES)
        if self._last_voiced_at is None or self._local_quiet < _LOCAL_QUIET_FRAMES:
            return
        if self._metrics is not None:
            self._metrics.reply_wait_ms = _duration_ms(self._last_voiced_at, now)
        if (
            self._report_wait is not None
            and self._wait_notice is None
            and now >= self._last_voiced_at + _REPLY_NOTICE_DELAY
        ):
            self._wait_notice = Event()
            self._report_wait(self._wait_notice)

    def _accept_reply(self, now: float) -> None:
        if (
            self._metrics is not None
            and self._last_voiced_at is not None
            and self._local_quiet == _LOCAL_QUIET_FRAMES
        ):
            self._metrics.reply_latency_ms = _duration_ms(self._last_voiced_at, now)
        self._clear_reply_wait()

    def _clear_reply_wait(self) -> None:
        self._last_voiced_at = None
        self._voiced_frames = 0
        if self._wait_notice is not None:
            self._wait_notice.set()
            self._wait_notice = None
        if self._metrics is not None:
            self._metrics.reply_wait_ms = -1

    async def _receive(self) -> None:
        async for event in self._session.events():
            if not self._is_active():
                return
            now = self._clock()
            match event:
                case Playback(turn=turn, pcm=pcm):
                    if turn != self._turn:
                        continue
                    if len(pcm) != FRAME_BYTES:
                        raise RuntimeError("Invalid playback frame.")
                    energy = _frame_energy(pcm)
                    if self._playback_hold is not None:
                        if not self._playback_hold.accepts(
                            energy, now, self._local_quiet
                        ):
                            continue
                        self._playback_hold = None
                        if self._metrics is not None:
                            self._metrics.playback_hold_ms = -1
                    self._device.play(pcm)
                    if energy >= _SPEECH_THRESHOLD:
                        if self._last_voiced_at is not None or self._voiced_frames:
                            self._accept_reply(now)
                        self._playing_until = now + _PLAYBACK_TAIL
                        self._last_activity = now
                case UserSpeech(delta=delta):
                    self._add_speech(delta, now)
        if self._is_active():
            raise RuntimeError("The voice session disconnected.")

    def _interrupt(self, now: float) -> None:
        self._clear_reply_wait()
        if self._metrics is not None:
            self._metrics.interruptions += 1
            self._metrics.playback_hold_ms = 0
        self._turn += 1
        self._playing_until = 0.0
        self._local_quiet = 0
        self._playback_hold = _PlaybackAfterInterrupt(
            started_at=now, last_remote_frame=now
        )
        self._device.silence()
        self._session.interrupt(self._turn)

    def _add_speech(self, delta: str, now: float) -> None:
        if not delta:
            return
        if now >= self._speech_until:
            self._speech = ""
        if self._speech is not None:
            if len(self._speech) + len(delta) <= _CONTROL_LIMIT:
                self._speech += delta
            else:
                self._speech = None
        self._speech_until = now + _CONTROL_GAP

    def _take_spoken_command(self, now: float) -> _SpokenCommand | None:
        if now < self._speech_until or not self._speech:
            return None
        speech, self._speech = self._speech, ""
        return _spoken_command(speech)


class Runtime:
    def __init__(
        self,
        api_key: str,
        model_dir: Path | None,
        *,
        options: VoiceOptions = VoiceOptions(),
        metrics: VoiceMetrics | None = None,
    ) -> None:
        self._options = options
        self._metrics = metrics
        self._api_key = api_key
        self._model_dir = model_dir
        self._state = self._resting_state
        self._notice = ""
        self._changed = asyncio.Event()
        self._running = False
        self._cleanup_failure: Exception | None = None
        self._phase: asyncio.Task[State] | None = None
        self._device: AudioDevice | None = None
        self._session: VoiceSession | None = None
        self._conversation: _Conversation | None = None
        self._messages: Queue[str | Event | None] = Queue(maxsize=8)

    def _report(self, message: str) -> None:
        self._enqueue_notice(message)

    def _enqueue_notice(self, message: str | Event) -> None:
        """The event loop is the only producer. Reserve one slot for shutdown."""
        if self._messages.qsize() < self._messages.maxsize - 1:
            self._messages.put_nowait(message)

    @property
    def _resting_state(self) -> State:
        return State.DISARMED if self._model_dir is None else State.STANDBY

    async def run(self) -> None:
        if self._running:
            raise RuntimeError("The voice runtime is already running.")
        self._running = True
        try:
            Thread(
                target=_indicate,
                args=(self._messages,),
                name="jarvis-status",
                daemon=True,
            ).start()
            limit = self._options.max_duration_seconds
            duration = f"{limit} seconds" if limit else "unlimited duration"
            self._report(
                f"OpenCode sessions: {duration}, "
                f"{self._options.inactivity_timeout_seconds} seconds idle. "
                "Usage charges may apply."
            )
            while self._state is not State.STOPPED:
                match self._state:
                    case State.STANDBY:
                        await self._run_phase(self._standby)
                    case State.CONNECTING:
                        self._report("Jarvis activated. Connecting to OpenCode.")
                        await self._run_phase(self._connect)
                    case _:
                        self._changed.clear()
                        await self._changed.wait()
            if self._cleanup_failure is not None:
                raise self._cleanup_failure
        finally:
            self._state = State.STOPPED
            self._running = False
            self._messages.put_nowait(None)

    async def command(self, command: str) -> str:
        match command:
            case "status":
                pass
            case "mute":
                if self._state is not State.STOPPED:
                    self._request(State.MUTED)
            case "unmute":
                if self._state in (State.MUTED, State.DISARMED):
                    self._request(self._resting_state)
            case "wake":
                if self._state in (State.DISARMED, State.STANDBY):
                    self._request(State.CONNECTING)
            case "sleep":
                self._sleep()
            case "stop":
                self._request(State.STOPPED)
            case _:
                return "Unknown voice command."
        return f"{self._state}: {self._notice}" if self._notice else self._state.value

    def _sleep(self, message: str | None = None) -> None:
        if self._state in (State.CONNECTING, State.ACTIVE):
            self._request(self._resting_state)
            if message:
                self._report(message)

    def _request(self, state: State) -> None:
        if self._state is state:
            return
        phase, self._phase = self._phase, None
        was_active = self._state is State.ACTIVE
        self._state = state
        self._notice = ""
        self._changed.set()
        if phase is not None:
            phase.cancel()
        try:
            self._revoke_session()
        finally:
            if was_active:
                self._silence()

    async def _run_phase(
        self, work: Callable[[], Coroutine[object, object, State]]
    ) -> None:
        phase = asyncio.create_task(work())
        self._phase = phase
        try:
            next_state = await phase
        except asyncio.CancelledError:
            runner = asyncio.current_task()
            if self._phase is phase or (runner is not None and runner.cancelling()):
                raise
        except Exception:
            if self._phase is phase and self._state is not State.STOPPED:
                self._report_failure()
        else:
            if self._phase is phase and self._state is not State.STOPPED:
                self._state = next_state
        finally:
            if self._phase is phase:
                self._silence()
            self._phase = None
            await self._close_resources()

    def _report_failure(self) -> None:
        match self._state:
            case State.STANDBY:
                self._notice = "Wake detection failed. Check the microphone and wake models, then unmute to retry."
            case State.CONNECTING:
                self._notice = "Activation failed. Check the audio devices and OpenCode connection, then wake to retry."
            case _:
                self._notice = "Voice session ended unexpectedly. Check audio and the connection, then wake to retry."
        self._state = State.DISARMED
        self._report(self._notice)

    async def _standby(self) -> State:
        model_dir = self._model_dir
        if model_dir is None:
            return State.DISARMED
        detector = _StandbyDetector(self._options.wake_threshold, self._metrics)
        try:
            await detector.ready(model_dir)
            device = await self._open_device(AudioMode.DETECTION)
            self._report('Listening locally for "Hey Jarvis".')
            while self._phase is asyncio.current_task():
                async with asyncio.timeout(_DEVICE_TIMEOUT):
                    pcm = await device.read()
                if self._phase is asyncio.current_task() and await detector.detect(pcm):
                    return State.CONNECTING
            return self._state
        finally:
            await self._close_resources(detector)

    async def _connect(self) -> State:
        expired = False
        try:
            async with asyncio.timeout(_CONNECT_TIMEOUT):
                self._session = await provider.connect(
                    self._api_key, metrics=self._metrics
                )
            if self._phase is not asyncio.current_task():
                return self._state
            device = await self._open_device(AudioMode.CONVERSATION)
            if self._phase is not asyncio.current_task():
                return self._state
            self._state = State.ACTIVE
            self._report("Jarvis is active. You can speak now.")
            conversation = _Conversation(
                device,
                self._session,
                is_active=self._is_active,
                sleep=self._sleep,
                options=self._options,
                metrics=self._metrics,
                report_wait=self._enqueue_notice,
            )
            self._conversation = conversation
            limit = self._options.max_duration_seconds
            try:
                async with asyncio.timeout(limit or None):
                    await conversation.run()
            except TimeoutError:
                expired = True
            return self._resting_state
        finally:
            self._revoke_session()
            if expired:
                self._report(f"Jarvis reached the local session limit ({limit} s).")

    def _is_active(self) -> bool:
        return self._state is State.ACTIVE

    async def _open_device(self, mode: AudioMode) -> AudioDevice:
        device: AudioDevice = audio.Audio(options=self._options, metrics=self._metrics)
        self._device = device
        async with asyncio.timeout(_DEVICE_TIMEOUT):
            await device.open(mode)
        return device

    def _revoke_session(self) -> None:
        conversation, self._conversation = self._conversation, None
        if conversation is not None:
            conversation.end()
        if self._session is not None:
            self._session.begin_close()

    def _silence(self) -> None:
        if self._device is not None:
            try:
                self._device.silence()
            except Exception:
                self._report("Could not clear audio output. Closing the audio device.")

    async def _close_resources(self, detector: _StandbyDetector | None = None) -> None:
        device, self._device = self._device, None
        session, self._session = self._session, None
        operations: list[Awaitable[None]] = [
            resource.close() for resource in (device, session) if resource is not None
        ]
        if detector is not None:
            operations.append(detector.clear())
        if not operations:
            return
        cleanup = asyncio.create_task(self._finish_closing(*operations))
        cancelled = False
        while not cleanup.done():
            try:
                await asyncio.shield(cleanup)
            except asyncio.CancelledError:
                cancelled = True
        cleanup.result()
        if cancelled:
            raise asyncio.CancelledError

    async def _finish_closing(self, *operations: Awaitable[None]) -> None:
        try:
            async with asyncio.timeout(_CLOSE_TIMEOUT):
                results = await asyncio.gather(*operations, return_exceptions=True)
        except TimeoutError as error:
            results = [error]
        if any(isinstance(result, TimeoutError) for result in results):
            self._notice = "Jarvis timed out during shutdown."
            self._cleanup_failure = TimeoutError(self._notice)
        elif any(isinstance(result, BaseException) for result in results):
            self._notice = (
                "Jarvis stopped because a voice resource did not close cleanly."
            )
            self._cleanup_failure = RuntimeError(self._notice)
            self._report(self._notice)
        else:
            return
        self._state = State.STOPPED
