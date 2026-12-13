import struct

from jarvis.contracts import FRAME_SAMPLES


def pcm(sample: int) -> bytes:
    return struct.pack("<h", sample) * FRAME_SAMPLES
