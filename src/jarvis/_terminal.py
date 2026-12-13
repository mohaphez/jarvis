import os
import select
from io import StringIO
from typing import TextIO


def write_notice(stream: TextIO, message: str) -> None:
    """Best-effort output from a daemon worker, never the audio loop."""
    try:
        if isinstance(stream, StringIO):
            stream.write(message + "\n")
            return
        descriptor = stream.fileno()
        writable = select.poll()
        writable.register(descriptor, select.POLLOUT)
        if writable.poll(0):
            os.write(descriptor, (message + "\n").encode("utf-8"))
    except (AttributeError, OSError, ValueError):
        pass
