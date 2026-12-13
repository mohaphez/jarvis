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
    receive_gap_ms: int = 0
    send_drops: int = 0
    interruptions: int = 0
    echo_frames: int = 0
    wake_score: float = 0.0
