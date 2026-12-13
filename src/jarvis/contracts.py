from collections.abc import AsyncIterator
from dataclasses import dataclass
from enum import StrEnum
from typing import Protocol

SAMPLE_RATE = 48_000
FRAME_MS = 20
FRAME_SAMPLES = SAMPLE_RATE * FRAME_MS // 1000
FRAME_BYTES = FRAME_SAMPLES * 2


class AudioMode(StrEnum):
    DETECTION = "detection"
    CONVERSATION = "conversation"


class State(StrEnum):
    DISARMED = "disarmed"
    STANDBY = "standby"
    CONNECTING = "connecting"
    ACTIVE = "active"
    MUTED = "muted"
    STOPPED = "stopped"


@dataclass(frozen=True, slots=True)
class Playback:
    turn: int
    pcm: bytes


@dataclass(frozen=True, slots=True)
class UserSpeech:
    delta: str


class VoiceSession(Protocol):
    """One connection. Audio is little-endian mono PCM16 at SAMPLE_RATE."""

    def send(self, pcm: bytes) -> None: ...

    def interrupt(self, turn: int) -> None: ...

    def events(self) -> AsyncIterator[Playback | UserSpeech]: ...

    def begin_close(self) -> None:
        """Revoke queued and future capture before acknowledging a local stop."""
        ...

    async def close(self) -> None: ...


class AudioDevice(Protocol):
    """One capture lifetime. A new lifetime never inherits buffered frames."""

    async def open(self, mode: AudioMode) -> None: ...

    async def read(self) -> bytes: ...

    def play(self, pcm: bytes) -> None: ...

    def silence(self) -> None: ...

    async def close(self) -> None: ...
