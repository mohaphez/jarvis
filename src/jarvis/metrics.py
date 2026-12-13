from dataclasses import dataclass


@dataclass(slots=True)
class VoiceMetrics:
    """Local counters only. Never retain samples, credentials or transcripts."""

    capture_drops: int = 0
    playback_drops: int = 0
    underruns: int = 0
    device_overflows: int = 0
    device_underflows: int = 0
    buffered_ms: int = 0
    target_ms: int = 0
    receive_gap_ms: int = 0  # Peak gap between decoded frames.
    send_drops: int = 0
    interruptions: int = 0
    echo_frames: int = 0
    wake_score: float = 0.0
    # Local, per-session durations. -1 means no sample or no active wait/hold.
    reply_latency_ms: int = -1  # Last local speech end to accepted voiced playback.
    reply_wait_ms: int = -1  # Elapsed since local speech ended without a voiced reply.
    playback_hold_ms: int = -1  # Elapsed since playback was held by an interruption.
