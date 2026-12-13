from .config import VoiceOptions
from .contracts import FRAME_BYTES, FRAME_MS
from .metrics import VoiceMetrics

SILENCE = bytes(FRAME_BYTES)
_MAX_RESERVE_FRAMES = 200 // FRAME_MS
# Leave room for the next render and one callback of recovery grace.
_CAPACITY_BYTES = (_MAX_RESERVE_FRAMES + 2) * FRAME_BYTES


class PlayoutBuffer:
    """Clock playback from device callbacks with a bounded reserve and priming time.

    Audio resumes within a burst without repeating startup priming. A short gap
    counts as an underrun when audio returns. Longer gaps end the burst and
    restore the initial reserve.
    """

    def __init__(self, options: VoiceOptions, metrics: VoiceMetrics | None) -> None:
        self._pending = bytearray()
        self._adaptive = options.adaptive_buffer
        self._initial_target = options.buffer_ms // FRAME_MS
        self._metrics = metrics
        self.clear()

    def clear(self) -> None:
        self._pending.clear()
        self._playing = False
        self._priming_ticks = 0
        self._empty_ticks = 0
        self._target = self._initial_target
        self._report_reserve()

    def _report_reserve(self) -> None:
        if self._metrics is not None:
            self._metrics.buffered_ms = len(self._pending) * FRAME_MS // FRAME_BYTES
            self._metrics.target_ms = self._target * FRAME_MS

    def write(self, pcm: bytes) -> None:
        excess = len(self._pending) + len(pcm) - _CAPACITY_BYTES
        if excess > 0:
            if excess > len(self._pending):
                pcm = pcm[excess - len(self._pending) :]
            del self._pending[:excess]
            if self._metrics is not None:
                self._metrics.playback_drops += (
                    excess + FRAME_BYTES - 1
                ) // FRAME_BYTES
        self._pending.extend(pcm)
        self._report_reserve()

    def render(self) -> bytes:
        if not self._pending:
            self._wait_for_audio()
            return SILENCE

        if self._empty_ticks:
            empty_ticks = self._empty_ticks
            self._empty_ticks = 0
            if self._metrics is not None:
                self._metrics.underruns += 1
            if self._adaptive and self._target < _MAX_RESERVE_FRAMES:
                self._target += 1
                # Give a lone returning frame one tick to build a reserve after
                # a single missed callback. Longer gaps have already waited.
                if empty_ticks == 1 and len(self._pending) < 2 * FRAME_BYTES:
                    self._report_reserve()
                    return SILENCE

        if not self._playing:
            available_after_render = len(self._pending) - FRAME_BYTES
            if (
                available_after_render < self._target * FRAME_BYTES
                and self._priming_ticks < self._target
            ):
                self._priming_ticks += 1
                return SILENCE
            self._playing = True
            self._priming_ticks = 0

        frame = bytes(self._pending[:FRAME_BYTES])
        del self._pending[:FRAME_BYTES]
        self._report_reserve()
        return frame + SILENCE[len(frame) :]

    def _wait_for_audio(self) -> None:
        if self._playing:
            self._empty_ticks += 1
            if self._empty_ticks > _MAX_RESERVE_FRAMES:
                self._playing = False
                self._empty_ticks = 0
                self._target = self._initial_target
                self._report_reserve()
