import atexit
import os
import resource
import sys
from pathlib import Path
from threading import Event, Thread
from types import ModuleType
from unittest.mock import patch

from jarvis import audio, cli, runtime


def foreground(target: str) -> int:
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    released = Event()

    def await_release() -> None:
        os.read(0, 1)
        released.set()

    def native_exit() -> None:
        if target == "device":
            released.wait()

    def stall() -> None:
        print("cleanup entered", flush=True)
        released.wait()

    class Stream:
        def __init__(self, **_options: object) -> None:
            pass

        def start(self) -> None:
            print("capture opened", flush=True)

        def close(self, *, ignore_errors: bool) -> None:
            if target == "device":
                stall()

    class Detector:
        def __init__(self, _model: Path, *, threshold: float) -> None:
            pass

        def clear(self) -> None:
            if target == "detector":
                stall()

    Thread(target=await_release, daemon=True).start()
    atexit.register(native_exit)
    device = ModuleType("sounddevice")
    setattr(device, "RawInputStream", Stream)
    setattr(device, "_exit_handler", native_exit)
    with (
        patch.dict(sys.modules, {"sounddevice": device}),
        patch.object(audio, "WakeDetector", Detector),
        patch.object(audio, "_DEVICE_TIMEOUT", 0.2),
        patch.object(runtime, "_CLOSE_TIMEOUT", 0.4),
        patch.object(cli, "read_api_key", return_value="synthetic-key"),
    ):
        return cli.main(["start"])


if __name__ == "__main__":
    raise SystemExit(foreground(sys.argv[1]))
