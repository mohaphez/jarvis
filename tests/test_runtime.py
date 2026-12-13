import asyncio
import unittest
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from threading import Event, Thread, current_thread
from typing import cast
from unittest.mock import AsyncMock, Mock, patch

from aiortc import RTCPeerConnection
from aiortc.mediastreams import MediaStreamError

from jarvis import audio, provider, runtime
from jarvis.config import VoiceOptions
from jarvis.contracts import AudioMode, Playback, UserSpeech
from tests.audio_fixtures import pcm


class QueuedAudio:
    def __init__(self) -> None:
        self.input: asyncio.Queue[bytes] = asyncio.Queue()
        self.reading: asyncio.Queue[None] = asyncio.Queue()
        self.opening: asyncio.Queue[AudioMode] = asyncio.Queue()
        self.allow_open = asyncio.Event()
        self.allow_open.set()
        self.closed = asyncio.Event()
        self.output: list[bytes] = []
        self.clear_count = 0

    async def open(self, mode: AudioMode) -> None:
        self.opening.put_nowait(mode)
        await self.allow_open.wait()

    async def read(self) -> bytes:
        self.reading.put_nowait(None)
        return await self.input.get()

    async def feed(self, frame: bytes) -> None:
        self.input.put_nowait(frame)
        await self.reading.get()

    def play(self, frame: bytes) -> None:
        self.output.append(frame)

    def silence(self) -> None:
        self.output.clear()
        self.clear_count += 1

    async def close(self) -> None:
        self.closed.set()


class QueuedSession:
    def __init__(self) -> None:
        self.sent: asyncio.Queue[bytes] = asyncio.Queue()
        self.interruptions: list[int] = []
        self.incoming: asyncio.Queue[Playback | UserSpeech] = asyncio.Queue()

    def send(self, frame: bytes) -> None:
        self.sent.put_nowait(frame)

    async def deliver(self, event: Playback | UserSpeech) -> None:
        await self.incoming.put(event)
        await self.incoming.join()

    async def events(self) -> AsyncIterator[Playback | UserSpeech]:
        while True:
            event = await self.incoming.get()
            yield event
            self.incoming.task_done()

    def interrupt(self, turn: int) -> None:
        self.interruptions.append(turn)

    def begin_close(self) -> None:
        pass

    async def close(self) -> None:
        pass


@asynccontextmanager
async def running(voice: runtime.Runtime) -> AsyncIterator[None]:
    task = asyncio.create_task(voice.run())
    try:
        yield
    finally:
        await voice.command("stop")
        await asyncio.wait_for(task, timeout=3)


class RuntimeTest(unittest.IsolatedAsyncioTestCase):
    async def test_session_limits_revoke_capture_while_status_output_is_blocked(
        self,
    ) -> None:
        for limit, idle, sample, reason in (
            (0, 1, 0, "ended the session after inactivity"),
            (1, 5, 1800, "reached the local session limit (1 s)"),
        ):
            with self.subTest(max_duration=limit, idle=idle):
                await self.check_session_limit(limit, idle, sample, reason)

    async def check_session_limit(
        self, limit: int, idle: int, sample: int, reason: str
    ) -> None:
        device = QueuedAudio()
        peer = Mock(close=AsyncMock())
        session = provider._LiveSession(cast(RTCPeerConnection, peer))
        voice = runtime.Runtime(
            "synthetic-key",
            None,
            options=VoiceOptions(
                max_duration_seconds=limit, inactivity_timeout_seconds=idle
            ),
        )
        loop = asyncio.get_running_loop()
        writer_entered = asyncio.Event()
        release_writer = Event()
        writer: Thread | None = None
        states_at_expiry: list[str] = []
        report = voice._report

        def blocked_write(_stream: object, _message: str) -> None:
            nonlocal writer
            if current_thread() is loop_thread:
                raise AssertionError("session notice tried to write on the audio loop")
            writer = current_thread()
            loop.call_soon_threadsafe(writer_entered.set)
            release_writer.wait(3)

        def observe_report(message: str) -> None:
            if reason in message:
                states_at_expiry.append(session._source.readyState)
            report(message)

        loop_thread = current_thread()
        with (
            patch.object(audio, "Audio", return_value=device),
            patch.object(provider, "connect", return_value=session),
            patch.object(runtime, "write_notice", side_effect=blocked_write),
            patch.object(voice, "_report", side_effect=observe_report),
        ):
            try:
                async with running(voice), asyncio.timeout(2.5):
                    await writer_entered.wait()
                    self.assertEqual(await voice.command("wake"), "connecting")
                    await device.opening.get()
                    started = loop.time()
                    await device.reading.get()
                    self.assertEqual(await voice.command("status"), "active")
                    frame = pcm(sample)
                    await device.feed(frame)
                    self.assertEqual(len(session._source._frames), 1)

                    try:
                        async with asyncio.timeout(1.7):
                            while not device.closed.is_set():
                                device.input.put_nowait(frame)
                                await asyncio.sleep(0.02)
                    except TimeoutError:
                        self.fail("the session limit left capture open")
                    self.assertGreaterEqual(loop.time() - started, 0.9)
                    self.assertEqual(await voice.command("status"), "disarmed")
                    self.assertEqual(states_at_expiry, ["ended"])
                    self.assertEqual(len(session._source._frames), 0)
                    session.send(frame)
                    self.assertEqual(len(session._source._frames), 0)
                    peer.close.assert_awaited_once()
            finally:
                release_writer.set()
                if writer is not None:
                    writer.join(timeout=1)

    async def test_high_sensitivity_holds_playback_during_quiet_speech(self) -> None:
        device, session = QueuedAudio(), QueuedSession()
        conversation = runtime._Conversation(
            device,
            session,
            is_active=lambda: True,
            sleep=Mock(),
            options=VoiceOptions(interruption_sensitivity="high"),
        )
        now = conversation._clock()
        conversation._clock = lambda: now
        remote, soft_speech, quiet = pcm(1800), pcm(400), pcm(0)
        task = asyncio.create_task(conversation.run())
        try:
            async with asyncio.timeout(2):
                await device.reading.get()
                await session.deliver(Playback(0, remote))
                for _ in range(3):
                    await device.feed(soft_speech)
                self.assertEqual(session.interruptions, [1])
                self.assertEqual(device.output, [])

                for _ in range(5):
                    now += 0.02
                    await device.feed(soft_speech)
                    await session.deliver(Playback(1, quiet))
                await session.deliver(Playback(1, remote))
                self.assertEqual(
                    len(device.output), 0, "playback resumed during speech"
                )

                for _ in range(3):
                    now += 0.02
                    await device.feed(quiet)
                for _ in range(5):
                    now += 0.02
                    await session.deliver(Playback(1, quiet))
                await session.deliver(Playback(1, remote))
                self.assertTrue(device.output == [remote], "fresh audio stayed on hold")
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    async def test_wake_waits_for_inflight_detection_and_sends_only_fresh_capture(
        self,
    ) -> None:
        standby, active = QueuedAudio(), QueuedAudio()
        session = QueuedSession()
        release = Event()
        inference_entered = asyncio.Event()
        loop = asyncio.get_running_loop()
        order: list[str] = []
        standby_frame = pcm(1100)

        def detect(frame: bytes) -> bool:
            order.append(
                "inference started" if frame == standby_frame else "wrong input"
            )
            loop.call_soon_threadsafe(inference_entered.set)
            if not release.wait(5):
                raise TimeoutError
            order.append("inference finished")
            return True

        async def connect(_key: str, *, metrics: object) -> QueuedSession:
            order.append("provider opened")
            return session

        detector = Mock()
        detector.detect.side_effect = detect
        detector.clear.side_effect = lambda: order.append("detector cleared")
        voice = runtime.Runtime("synthetic-key", Path("synthetic-model"))
        with (
            patch.object(audio, "Audio", side_effect=[standby, active]),
            patch.object(audio, "WakeDetector", return_value=detector),
            patch.object(provider, "connect", side_effect=connect) as open_provider,
            patch.object(runtime, "_indicate"),
        ):
            async with running(voice):
                try:
                    async with asyncio.timeout(2):
                        self.assertEqual(
                            await standby.opening.get(), AudioMode.DETECTION
                        )
                        await standby.reading.get()
                        standby.input.put_nowait(standby_frame)
                        await inference_entered.wait()
                        self.assertEqual(await voice.command("wake"), "connecting")
                        await standby.closed.wait()
                        open_provider.assert_not_awaited()
                        self.assertTrue(session.sent.empty())
                finally:
                    release.set()

                async with asyncio.timeout(2):
                    self.assertEqual(await active.opening.get(), AudioMode.CONVERSATION)
                    await active.reading.get()
                    self.assertEqual(await voice.command("status"), "active")
                    self.assertEqual(
                        order,
                        [
                            "inference started",
                            "inference finished",
                            "detector cleared",
                            "provider opened",
                        ],
                    )
                    self.assertTrue(session.sent.empty())
                    fresh = pcm(2100)
                    await active.feed(fresh)
                    self.assertTrue(session.sent.get_nowait() == fresh)
                    self.assertTrue(session.sent.empty())

    async def test_control_revokes_queued_and_future_capture_before_ack(self) -> None:
        for command, expected in (
            ("mute", "muted"),
            ("sleep", "disarmed"),
            ("stop", "stopped"),
        ):
            with self.subTest(command=command):
                await self.check_capture_revocation(command, expected)

    async def check_capture_revocation(self, command: str, expected: str) -> None:
        for opening in (False, True):
            with self.subTest(device_opening=opening):
                device = QueuedAudio()
                if opening:
                    device.allow_open.clear()
                peer = Mock()
                allow_close = asyncio.Event()
                peer.close = AsyncMock(side_effect=allow_close.wait)
                session = provider._LiveSession(cast(RTCPeerConnection, peer))
                voice = runtime.Runtime("synthetic-key", None)
                with (
                    patch.object(audio, "Audio", return_value=device),
                    patch.object(provider, "connect", return_value=session),
                    patch.object(runtime, "_indicate"),
                ):
                    async with running(voice):
                        try:
                            async with asyncio.timeout(2):
                                await voice.command("wake")
                                await device.opening.get()
                                self.assertEqual(
                                    await voice.command("status"),
                                    "connecting" if opening else "active",
                                )
                                if opening:
                                    self.assertEqual(len(session._source._frames), 0)
                                else:
                                    await device.reading.get()
                                    await device.feed(pcm(1300))
                                    self.assertEqual(len(session._source._frames), 1)

                                self.assertEqual(await voice.command(command), expected)
                                self.assertEqual(session._source.readyState, "ended")
                                self.assertEqual(len(session._source._frames), 0)
                                session.send(pcm(1900))
                                self.assertEqual(len(session._source._frames), 0)
                                with self.assertRaises(MediaStreamError):
                                    await session._source.recv()
                        finally:
                            allow_close.set()
                self.assertTrue(device.closed.is_set())
                peer.close.assert_awaited_once()

    async def test_interruption_blocks_stale_playback_until_both_sides_go_quiet(
        self,
    ) -> None:
        device = QueuedAudio()
        session = QueuedSession()
        conversation = runtime._Conversation(
            device, session, is_active=lambda: True, sleep=Mock()
        )
        now = conversation._clock()
        conversation._clock = lambda: now
        old, user, fresh = pcm(1000), pcm(2000), pcm(2500)
        quiet = pcm(0)
        task = asyncio.create_task(conversation.run())
        try:
            async with asyncio.timeout(2):
                await device.reading.get()
                await session.deliver(Playback(0, old))
                self.assertEqual(len(device.output), 1)

                for _ in range(3):
                    await device.feed(user)
                self.assertEqual(session.interruptions, [1])
                self.assertEqual(device.clear_count, 1)
                self.assertEqual(len(device.output), 0)

                for _ in range(6):
                    now += 0.02
                    await session.deliver(Playback(1, quiet))
                now += 0.02
                await session.deliver(Playback(1, old))
                self.assertEqual(len(device.output), 0)

                for _ in range(3):
                    await device.feed(quiet)
                for _ in range(9):
                    now += 0.02
                    await session.deliver(Playback(1, old))
                self.assertEqual(len(device.output), 0)

                for _ in range(6):
                    now += 0.02
                    await session.deliver(Playback(1, quiet))
                now += 0.02
                await session.deliver(Playback(0, old))
                self.assertEqual(len(device.output), 0)
                await session.deliver(Playback(1, fresh))
                self.assertEqual(len(device.output), 1)
                self.assertTrue(device.output[0] == fresh)
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
