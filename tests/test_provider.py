import asyncio
import io
import json
import logging
import unittest
from collections.abc import AsyncGenerator, AsyncIterator, Mapping
from typing import cast
from unittest.mock import AsyncMock, MagicMock, Mock, patch

import aiohttp
from aiortc import MediaStreamTrack
from av import AudioFrame

from jarvis import provider
from jarvis.contracts import FRAME_SAMPLES, SAMPLE_RATE, Playback, UserSpeech
from tests.audio_fixtures import pcm

_SDP = "\r\n".join(
    (
        "v=0",
        "o=- 1 1 IN IP4 0.0.0.0",
        "s=-",
        "t=0 0",
        "m=audio 9 UDP/TLS/RTP/SAVPF 111",
        "a=rtpmap:111 opus/48000/2",
        "a=sendrecv",
        "a=candidate:4 1 udp 100 8.8.8.8 49152 typ relay",
        "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
        "",
    )
)


class RemoteAudio(MediaStreamTrack):
    kind = "audio"

    def __init__(self) -> None:
        super().__init__()
        self.frames: asyncio.Queue[AudioFrame] = asyncio.Queue()
        self.waiting: asyncio.Queue[None] = asyncio.Queue()

    async def recv(self) -> AudioFrame:
        if self.frames.empty():
            self.waiting.put_nowait(None)
        return await self.frames.get()

    def push(self, payload: bytes) -> None:
        frame = AudioFrame(format="s16", layout="mono", samples=FRAME_SAMPLES)
        frame.sample_rate = SAMPLE_RATE
        frame.planes[0].update(payload)
        self.frames.put_nowait(frame)


class ProviderTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.child_logger = logging.getLogger("aiortc.regression")
        for name in {*provider._TRANSPORT_LOGGERS, *logging.root.manager.loggerDict}:
            if name.partition(".")[0] in provider._TRANSPORT_LOGGERS:
                logger = logging.getLogger(name)
                for attribute in ("disabled", "handlers", "propagate", "level"):
                    self.enterContext(
                        patch.object(logger, attribute, getattr(logger, attribute))
                    )

    def fake_connection(
        self,
        response: Mapping[str, object],
        start_event: Mapping[str, object],
    ) -> tuple[MagicMock, Mock, RemoteAudio]:
        track = RemoteAudio()
        peer = Mock()
        peer.localDescription.sdp = "synthetic offer"
        peer.createOffer = AsyncMock()
        peer.setLocalDescription = AsyncMock()
        peer.close = AsyncMock()
        channel = peer.createDataChannel.return_value
        channel.readyState = "closed"
        peer_handlers: dict[str, object] = {}
        channel_handlers: dict[str, object] = {}
        peer.on.side_effect = peer_handlers.__setitem__
        channel.on.side_effect = channel_handlers.__setitem__

        async def apply_answer(_answer: object) -> None:
            on_track = peer_handlers["track"]
            on_message = channel_handlers["message"]
            assert callable(on_track) and callable(on_message)
            on_track(track)
            on_message(json.dumps(start_event))

        peer.setRemoteDescription = AsyncMock(side_effect=apply_answer)
        self.enterContext(
            patch.object(provider, "RTCPeerConnection", return_value=peer)
        )
        client = self.enterContext(patch.object(aiohttp, "ClientSession"))
        http = MagicMock()
        client.return_value.__aenter__.return_value = http

        async def chunks(_size: int) -> AsyncIterator[bytes]:
            yield json.dumps(dict(response)).encode()

        reply = Mock(status=201, content=Mock(iter_chunked=chunks))
        http.post.return_value.__aenter__.return_value = reply
        return http.post, peer, track

    async def test_transport_rejects_missing_type_private_candidates_and_conflicting_metadata(
        self,
    ) -> None:
        valid = {"type": "webrtc", "sdp": _SDP}
        started = {"type": "session.started"}
        cases = (
            ("missing transport type", {"transport": {"sdp": _SDP}}),
            ("unknown transport type", {"transport": {**valid, "type": True}}),
            (
                "private ICE",
                {
                    "transport": {
                        **valid,
                        "sdp": _SDP.replace("8.8.8.8", "192.168.10.1"),
                    }
                },
            ),
            (
                "conflicting response model",
                {"transport": valid, "session": {"metadata": {"model": "unexpected"}}},
            ),
        )
        for label, payload in cases:
            with self.subTest(case=label):
                _, peer, _ = self.fake_connection(payload, started)
                with self.assertRaisesRegex(RuntimeError, "invalid WebRTC answer"):
                    session = await provider.connect("synthetic-key")
                    await session.close()
                peer.setRemoteDescription.assert_not_awaited()
                peer.close.assert_awaited_once()

        for metadata in (
            {"model": "unexpected"},
            {"delegation": {"type": "server"}},
            {"session": None},
        ):
            with self.subTest(metadata=metadata):
                _, peer, _ = self.fake_connection(
                    {"transport": valid}, {**started, "metadata": metadata}
                )
                with self.assertRaisesRegex(RuntimeError, "invalid session event"):
                    session = await provider.connect("synthetic-key")
                    await session.close()
                peer.setRemoteDescription.assert_awaited_once()
                peer.close.assert_awaited_once()

        post, peer, _ = self.fake_connection({"transport": valid}, started)
        session = await provider.connect("synthetic-key")
        await session.close()
        post.assert_called_once()
        self.assertIs(post.call_args.kwargs["allow_redirects"], False)
        peer.setRemoteDescription.assert_awaited_once()
        peer.close.assert_awaited_once()

    async def test_existing_transport_handlers_cannot_emit_sensitive_debug_records(
        self,
    ) -> None:
        post, peer, _ = self.fake_connection({"transport": {}}, {})
        sink = io.StringIO()
        self.child_logger.setLevel(logging.DEBUG)
        self.child_logger.disabled = False
        self.child_logger.handlers = [logging.StreamHandler(sink)]
        root = logging.getLogger()
        with patch.object(
            root, "handlers", [*root.handlers, logging.StreamHandler(sink)]
        ):

            def synthetic_post(*args: object, **kwargs: object) -> MagicMock:
                self.child_logger.debug("synthetic-transport-payload")
                return cast(MagicMock, post.return_value)

            post.side_effect = synthetic_post
            with self.assertRaisesRegex(RuntimeError, "invalid WebRTC answer"):
                await provider.connect("synthetic-key")
        post.assert_called_once()
        self.assertFalse(bool(sink.getvalue()), "a transport handler emitted a record")
        peer.close.assert_awaited_once()

    async def test_interrupt_discards_queued_and_ready_remote_frames_then_resumes(
        self,
    ) -> None:
        _, _, track = self.fake_connection(
            {"transport": {"type": "webrtc", "sdp": _SDP}},
            {"type": "session.started"},
        )
        session = await provider.connect("synthetic-key")
        assert isinstance(session, provider._LiveSession)
        events = cast(AsyncGenerator[Playback | UserSpeech, None], session.events())
        self.addAsyncCleanup(session.close)
        try:
            async with asyncio.timeout(2):
                await track.waiting.get()
                old, fresh = pcm(1400), pcm(2400)
                track.push(old)
                await track.waiting.get()
                self.assertEqual(len(session._events), 1)
                session._message_received(
                    '{"type":"session.input_transcript.delta","delta":"synthetic"}'
                )
                session.interrupt(1)
                self.assertEqual(len(session._events), 1)
                for _ in range(100):
                    track.push(old)
                await track.waiting.get()
                event = await anext(events)
                self.assertTrue(
                    event == UserSpeech("synthetic"),
                    "queued input text was displaced by stale audio",
                )
                self.assertEqual(len(session._events), 0)
                await track.waiting.get()

                track.push(fresh)
                event = await anext(events)
                assert isinstance(event, Playback)
                self.assertEqual(event.turn, 1)
                self.assertTrue(event.pcm == fresh)
        finally:
            await events.aclose()
