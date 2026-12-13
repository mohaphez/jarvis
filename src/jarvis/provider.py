import asyncio
import json
import logging
import re
import sys
from array import array
from collections import deque
from collections.abc import AsyncIterator
from contextlib import suppress
from fractions import Fraction
from ipaddress import IPv6Address, ip_address

import aiohttp
from aiortc import (
    AudioStreamTrack,
    MediaStreamTrack,
    RTCConfiguration,
    RTCDataChannel,
    RTCPeerConnection,
    RTCSessionDescription,
)
from aiortc.mediastreams import MediaStreamError
from aiortc.sdp import SessionDescription, candidate_from_sdp
from av import AudioFrame, AudioResampler

from .contracts import (
    FRAME_BYTES,
    FRAME_MS,
    FRAME_SAMPLES,
    SAMPLE_RATE,
    Playback,
    UserSpeech,
    VoiceSession,
)
from .metrics import VoiceMetrics

_ENDPOINT = "https://opencode.ai/inference/openai/v1/live/sessions"
_MODEL = "gpt-live-1.1"
_TRANSPORT = "webrtc"
_DELEGATION = "client"
_TRANSPORT_LOGGERS = ("aiortc", "aioice", "aiohttp", "libav")
_INSTRUCTIONS = (
    "You are Jarvis, a voice conversation partner. Respond only after the user speaks. "
    "Support English and Persian. Follow the user's language changes and requests for "
    "explanations in either language. Use no tools, delegation or external services."
)
_START_TIMEOUT = 15
_ACK_TIMEOUT = 1
_CLOSE_TIMEOUT = 2
_MAX_ANSWER_BYTES = 64 * 1024
_MAX_EVENT_CHARS = 16 * 1024
_MAX_DELTA_CHARS = 4096
_CAPTURE_FRAMES = 10
_SESSION_EVENTS = 32
_RECEIVE_DRAIN_BATCH = 32
_FRAME_SECONDS = FRAME_MS / 1000
_TIME_BASE = Fraction(1, SAMPLE_RATE)
_SILENCE = bytes(FRAME_BYTES)
_CLOSE_MESSAGE = '{"type":"session.close"}'
_DISCONNECTED = "Voice provider disconnected."
_INVALID_EVENT = "Voice provider sent an invalid session event."
_INVALID_ANSWER = "Voice provider sent an invalid WebRTC answer."
_TRANSCRIPT_BACKLOG = "Voice provider transcript backlog exceeded the local limit."


async def connect(api_key: str, *, metrics: VoiceMetrics | None = None) -> VoiceSession:
    """Open an OpenCode voice session and wait for its startup event."""
    if not api_key.strip():
        raise RuntimeError("A voice provider key is required.") from None
    _silence_transport_logs()

    session = _LiveSession(
        RTCPeerConnection(RTCConfiguration(iceServers=[])), metrics=metrics
    )
    try:
        async with asyncio.timeout(_START_TIMEOUT):
            await session.start(api_key)
    except asyncio.CancelledError:
        await session.close()
        raise
    except _SessionError as error:
        await session.close()
        raise RuntimeError(str(error)) from None
    except TimeoutError:
        await session.close()
        raise RuntimeError("Voice provider connection timed out.") from None
    except Exception:
        await session.close()
        raise RuntimeError("Could not connect to the voice provider.") from None
    return session


class _SessionError(Exception):
    pass


def _silence_transport_logs() -> None:
    existing = tuple(logging.root.manager.loggerDict.copy())
    for name in {*_TRANSPORT_LOGGERS, *existing}:
        if name.partition(".")[0] in _TRANSPORT_LOGGERS:
            logger = logging.getLogger(name)
            logger.disabled = True
            logger.propagate = False
            logger.handlers = [logging.NullHandler()]


def _validate_session_metadata(payload: dict[str, object]) -> None:
    if "model" in payload and payload["model"] != _MODEL:
        raise ValueError
    if "delegation" in payload:
        delegation = payload["delegation"]
        if not isinstance(delegation, dict) or delegation.get("type") != _DELEGATION:
            raise ValueError
    for field in ("session", "metadata"):
        if field in payload:
            nested = payload[field]
            if not isinstance(nested, dict):
                raise ValueError
            _validate_session_metadata(nested)


async def _negotiate(api_key: str, offer: str) -> RTCSessionDescription:
    request = {
        "session": {
            "model": _MODEL,
            "delegation": {"type": _DELEGATION},
            "instructions": _INSTRUCTIONS,
        },
        "transport": {"type": _TRANSPORT, "sdp": offer},
    }
    async with aiohttp.ClientSession(cookie_jar=aiohttp.DummyCookieJar()) as client:
        async with client.post(
            _ENDPOINT,
            headers={"Authorization": f"Bearer {api_key}"},
            json=request,
            allow_redirects=False,
        ) as response:
            if response.status in (401, 403):
                raise _SessionError(
                    "Voice provider denied access. Check the key and model access."
                )
            if response.status not in (200, 201):
                raise _SessionError("Voice provider declined the session.")
            body = bytearray()
            async for chunk in response.content.iter_chunked(4096):
                body.extend(chunk)
                if len(body) > _MAX_ANSWER_BYTES:
                    raise _SessionError(_INVALID_ANSWER)

    try:
        data: object = json.loads(body)
        if not isinstance(data, dict):
            raise ValueError
        _validate_session_metadata(data)
        transport: object = data.get("transport")
        if not isinstance(transport, dict) or transport.get("type") != _TRANSPORT:
            raise ValueError
        answer: object = transport.get("sdp")
        if not isinstance(answer, str):
            raise ValueError
        return _validated_answer(answer)
    except (ValueError, KeyError, TypeError, RecursionError):
        raise _SessionError(_INVALID_ANSWER) from None


def _validated_answer(answer: str) -> RTCSessionDescription:
    lines = answer.splitlines()
    if not lines or lines[0] != "v=0":
        raise ValueError
    retained: list[str] = []
    for line in lines:
        if line.startswith("a=candidate:"):
            candidate = candidate_from_sdp(line.removeprefix("a=candidate:"))
            if (
                candidate.protocol.lower() != "udp"
                or candidate.component != 1
                or candidate.type not in ("host", "srflx", "relay")
                or not candidate.port
                or not _public_ip(candidate.ip)
            ):
                continue
        retained.append(line)

    sdp = "\r\n".join(retained) + "\r\n"
    description = SessionDescription.parse(sdp)
    if tuple(media.kind for media in description.media) != ("audio", "application"):
        raise ValueError
    audio, events = description.media
    if not audio.port or not events.port or audio.direction not in (None, "sendrecv"):
        raise ValueError
    if not audio.ice_candidates and not events.ice_candidates:
        raise ValueError
    return RTCSessionDescription(sdp=sdp, type="answer")


def _public_ip(value: str) -> bool:
    try:
        address = ip_address(value)
    except ValueError:
        return False
    if isinstance(address, IPv6Address):
        if address.scope_id is not None:
            return False
        if address.ipv4_mapped is not None:
            address = address.ipv4_mapped
    return address.is_global and not address.is_multicast and not address.is_reserved


def _pcm_byte_order(pcm: bytes) -> bytes:
    if sys.byteorder == "little":
        return pcm
    samples = array("h")
    samples.frombytes(pcm)
    samples.byteswap()
    return samples.tobytes()


async def _discard_receive_backlog(track: MediaStreamTrack) -> None:
    """Consume ready frames until the receive would wait for new audio."""
    while True:
        timeout = asyncio.timeout(0)
        try:
            async with timeout:
                for _ in range(_RECEIVE_DRAIN_BATCH):
                    await track.recv()
        except TimeoutError:
            if timeout.expired():
                return
            raise
        await asyncio.sleep(0)


class _CaptureTrack(AudioStreamTrack):
    def __init__(self, metrics: VoiceMetrics | None = None) -> None:
        super().__init__()
        self._metrics = metrics
        self._frames: deque[bytes] = deque(maxlen=_CAPTURE_FRAMES)
        self._position = 0
        self._next_frame: float | None = None
        self._not_before: float | None = None

    def send(self, pcm: bytes) -> None:
        if len(pcm) != FRAME_BYTES:
            raise ValueError("Voice input must be one 20 ms PCM frame.")
        if self.readyState != "live":
            return
        if self._metrics is not None and len(self._frames) == _CAPTURE_FRAMES:
            self._metrics.send_drops += 1
        self._frames.append(pcm)

    def stop(self) -> None:
        self._frames.clear()
        super().stop()

    async def recv(self) -> AudioFrame:
        if self.readyState != "live":
            raise MediaStreamError
        loop = asyncio.get_running_loop()
        now = loop.time()
        target = now if self._next_frame is None else self._next_frame
        not_before = now if self._not_before is None else self._not_before
        await asyncio.sleep(max(target, not_before, now) - now)
        if self.readyState != "live":
            raise MediaStreamError
        sent_at = loop.time()
        late_by = max(0.0, sent_at - target)
        missed_frames = int(late_by / _FRAME_SECONDS)
        self._next_frame = target + (missed_frames + 1) * _FRAME_SECONDS
        minimum_interval = _FRAME_SECONDS if missed_frames else _FRAME_SECONDS / 2
        self._not_before = sent_at + minimum_interval

        pcm = self._frames.popleft() if self._frames else _SILENCE
        frame = AudioFrame(format="s16", layout="mono", samples=FRAME_SAMPLES)
        frame.planes[0].update(_pcm_byte_order(pcm))
        frame.pts = self._position
        frame.sample_rate = SAMPLE_RATE
        frame.time_base = _TIME_BASE
        self._position += FRAME_SAMPLES
        return frame


class _LiveSession:
    def __init__(
        self, peer: RTCPeerConnection, *, metrics: VoiceMetrics | None = None
    ) -> None:
        self._peer = peer
        self._metrics = metrics
        self._source = _CaptureTrack(metrics)
        self._channel: RTCDataChannel | None = None
        self._reader: asyncio.Task[None] | None = None
        self._shutdown: asyncio.Task[None] | None = None
        self._started = asyncio.Event()
        self._remote_closed = asyncio.Event()
        self._turn = 0
        self._events: deque[Playback | UserSpeech] = deque()
        self._event_available = asyncio.Event()
        self._failure: str | None = None

    async def start(self, api_key: str) -> None:
        self._peer.addTrack(self._source)
        self._peer.on("track", self._track_received)
        self._peer.on("connectionstatechange", self._connection_changed)
        channel = self._peer.createDataChannel("oai-events")
        self._channel = channel
        channel.on("message", self._message_received)
        channel.on("close", self._transport_closed)
        await self._peer.setLocalDescription(await self._peer.createOffer())
        offer = self._peer.localDescription
        if offer is None:
            raise _SessionError("Could not prepare a voice provider offer.")
        answer = await _negotiate(api_key, offer.sdp)
        try:
            await self._peer.setRemoteDescription(answer)
        except Exception:
            raise _SessionError(_INVALID_ANSWER) from None
        if self._reader is None:
            raise _SessionError(_INVALID_ANSWER)
        await self._started.wait()
        if self._failure is not None:
            raise _SessionError(self._failure)

    def send(self, pcm: bytes) -> None:
        self._source.send(pcm)

    def interrupt(self, turn: int) -> None:
        if self._shutdown is None and turn > self._turn:
            self._turn = turn
            self._events = deque(
                event for event in self._events if isinstance(event, UserSpeech)
            )

    async def events(self) -> AsyncIterator[Playback | UserSpeech]:
        while self._shutdown is None:
            if self._events:
                yield self._events.popleft()
            else:
                self._event_available.clear()
                await self._event_available.wait()
        if self._failure is not None:
            raise RuntimeError(self._failure) from None

    def begin_close(self) -> None:
        self._finish()

    async def close(self) -> None:
        await asyncio.shield(self._finish())

    def _emit(self, event: Playback | UserSpeech) -> None:
        if self._shutdown is not None:
            return
        if isinstance(event, UserSpeech) and self._events:
            last = self._events[-1]
            if (
                isinstance(last, UserSpeech)
                and len(last.delta) + len(event.delta) <= _MAX_DELTA_CHARS
            ):
                self._events[-1] = UserSpeech(last.delta + event.delta)
                return
        if len(self._events) == _SESSION_EVENTS:
            for index, queued in enumerate(self._events):
                if isinstance(queued, Playback):
                    del self._events[index]
                    break
            else:
                # Playback is expendable. Losing a transcript prefix would make
                # the remaining text unsafe to deliver.
                if isinstance(event, UserSpeech):
                    self._compact_transcript(event)
                return
        self._events.append(event)
        self._event_available.set()

    def _compact_transcript(self, event: UserSpeech) -> None:
        # The full queue contains only transcript entries. Pack the exact text
        # into the same bounded number of slots before declaring overload.
        transcript = (
            "".join(
                queued.delta
                for queued in self._events
                if isinstance(queued, UserSpeech)
            )
            + event.delta
        )
        if len(transcript) > _SESSION_EVENTS * _MAX_DELTA_CHARS:
            self._finish(_TRANSCRIPT_BACKLOG)
            return
        self._events.clear()
        self._events.extend(
            UserSpeech(transcript[start : start + _MAX_DELTA_CHARS])
            for start in range(0, len(transcript), _MAX_DELTA_CHARS)
        )

    def _message_received(self, message: str | bytes) -> None:
        try:
            if not isinstance(message, str) or len(message) > _MAX_EVENT_CHARS:
                raise ValueError
            event: object = json.loads(message)
            if not isinstance(event, dict):
                raise ValueError
            kind: object = event.get("type")
            if (
                not isinstance(kind, str)
                or re.fullmatch(r"[a-z][a-z0-9_.]{0,95}", kind) is None
            ):
                raise ValueError
            if kind == "session.closed":
                self._transport_closed()
                return
            if self._shutdown is not None:
                return
            if kind in ("error", "session.error", "session.failed"):
                self._finish("Voice provider reported a session failure.")
            elif kind == "session.started":
                if self._started.is_set():
                    raise ValueError
                _validate_session_metadata(event)
                self._started.set()
            elif kind == "session.input_transcript.delta":
                delta: object = event.get("delta")
                if not isinstance(delta, str) or len(delta) > _MAX_DELTA_CHARS:
                    raise ValueError
                if delta and self._started.is_set():
                    self._emit(UserSpeech(delta))
        except (ValueError, RecursionError):
            self._finish(_INVALID_EVENT)

    def _track_received(self, track: MediaStreamTrack) -> None:
        if self._shutdown is not None:
            return
        if track.kind != "audio" or self._reader is not None:
            self._finish(_INVALID_ANSWER)
            return
        self._reader = asyncio.create_task(self._receive_audio(track, self._turn))

    async def _receive_audio(self, track: MediaStreamTrack, turn: int) -> None:
        resampler: AudioResampler | None = None
        metrics = self._metrics
        loop = asyncio.get_running_loop()
        last_received_at: float | None = None
        try:
            while self._shutdown is None:
                if turn != self._turn:
                    turn = self._turn
                    resampler = None
                    last_received_at = None
                    await _discard_receive_backlog(track)
                    continue
                frame = await track.recv()
                if (
                    self._shutdown is not None
                    or not self._started.is_set()
                    or turn != self._turn
                ):
                    continue
                if not isinstance(frame, AudioFrame):
                    raise ValueError
                if metrics is not None:
                    received_at = loop.time()
                    if last_received_at is not None:
                        gap_ms = round((received_at - last_received_at) * 1000)
                        metrics.receive_gap_ms = max(metrics.receive_gap_ms, gap_ms)
                    last_received_at = received_at
                if resampler is None:
                    resampler = AudioResampler(
                        format="s16",
                        layout="mono",
                        rate=SAMPLE_RATE,
                        frame_size=FRAME_SAMPLES,
                    )
                for block in resampler.resample(frame):
                    pcm = _pcm_byte_order(bytes(block.planes[0])[:FRAME_BYTES])
                    self._emit(Playback(turn, pcm))
        except MediaStreamError:
            self._finish(_DISCONNECTED)
        except Exception:
            self._finish("Could not decode voice provider audio.")

    def _connection_changed(self) -> None:
        if self._peer.connectionState in ("closed", "disconnected", "failed"):
            self._transport_closed()

    def _transport_closed(self) -> None:
        self._remote_closed.set()
        if self._shutdown is None:
            self._finish(_DISCONNECTED)

    def _finish(self, failure: str | None = None) -> asyncio.Task[None]:
        if self._shutdown is None:
            self._failure = failure
            self._source.stop()
            self._events.clear()
            self._shutdown = asyncio.create_task(self._release())
            self._started.set()
            self._event_available.set()
        return self._shutdown

    async def _release(self) -> None:
        if self._reader is not None:
            self._reader.cancel()
            await asyncio.gather(self._reader, return_exceptions=True)
        if (
            self._channel is not None
            and self._channel.readyState == "open"
            and not self._remote_closed.is_set()
        ):
            with suppress(Exception):
                self._channel.send(_CLOSE_MESSAGE)
                async with asyncio.timeout(_ACK_TIMEOUT):
                    await self._remote_closed.wait()
        with suppress(Exception):
            async with asyncio.timeout(_CLOSE_TIMEOUT):
                await self._peer.close()
