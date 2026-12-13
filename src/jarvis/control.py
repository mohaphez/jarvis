import asyncio
import errno
import fcntl
import os
import signal
import socket
import stat
import struct
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import asynccontextmanager, contextmanager, suppress
from enum import StrEnum
from pathlib import Path

from .config import (
    Profile,
    ensure_config_dir,
    open_runtime_dir,
    require_config_dir,
    require_private_file,
)

SERVER_TIMEOUT = 2.0
CLIENT_TIMEOUT = 3.0
MAX_CLIENTS = 16
MAX_REQUEST = 32
MAX_REPLY = 512
REPLY_OK = b"ok "
PEER_CREDENTIALS = struct.Struct("iII")


class Command(StrEnum):
    STATUS = "status"
    MUTE = "mute"
    UNMUTE = "unmute"
    WAKE = "wake"
    SLEEP = "sleep"
    STOP = "stop"
    JOB_STATUS = "job-status"
    JOB_CANCEL = "job-cancel"


class ControlError(RuntimeError):
    pass


@contextmanager
def _owner_file(directory: Path, access: int) -> Iterator[int]:
    try:
        fd = os.open(
            directory / "owner.lock", access | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600
        )
    except FileNotFoundError:
        raise
    except OSError:
        raise ControlError(
            "Cannot open the Jarvis owner lock. Check the configuration directory."
        ) from None
    try:
        require_private_file(os.fstat(fd))
        yield fd
    finally:
        os.close(fd)


def _try_lock(fd: int, mode: int) -> bool:
    try:
        fcntl.flock(fd, mode | fcntl.LOCK_NB)
    except BlockingIOError:
        return False
    except OSError:
        raise ControlError(
            "Cannot lock the private Jarvis configuration profile."
        ) from None
    return True


@contextmanager
def claim_profile(profile: Profile) -> Iterator[Path]:
    directory = ensure_config_dir(profile)
    with _owner_file(directory, os.O_RDWR | os.O_CREAT) as fd:
        if not _try_lock(fd, fcntl.LOCK_EX):
            raise ControlError(
                "Jarvis is already running or being configured. Run `jarvis status`."
            )
        yield directory


@contextmanager
def claim_owner(profile: Profile) -> Iterator[Path]:
    with claim_profile(profile):
        yield open_runtime_dir(profile)


def _profile_is_owned(profile: Profile) -> bool:
    try:
        with _owner_file(require_config_dir(profile), os.O_RDONLY) as fd:
            return not _try_lock(fd, fcntl.LOCK_SH)
    except FileNotFoundError:
        return False
    except OSError:
        raise ControlError(
            "Cannot verify ownership of the Jarvis configuration profile."
        ) from None


def _socket_info(path: Path) -> os.stat_result:
    info = path.lstat()
    if (
        not stat.S_ISSOCK(info.st_mode)
        or info.st_uid != os.getuid()
        or stat.S_IMODE(info.st_mode) != 0o600
    ):
        raise ControlError(
            "The Jarvis control path must be a user-owned socket with mode 0600."
        )
    return info


def _verify_peer(writer: asyncio.StreamWriter) -> None:
    peer_socket: socket.socket | None = writer.get_extra_info("socket")
    if peer_socket is None:
        raise ControlError("Cannot verify the Jarvis control peer.")
    raw_credentials = peer_socket.getsockopt(
        socket.SOL_SOCKET, socket.SO_PEERCRED, PEER_CREDENTIALS.size
    )
    _, uid, _ = PEER_CREDENTIALS.unpack(raw_credentials)
    if uid != os.getuid():
        raise ControlError("The Jarvis control peer belongs to a different user.")


def _bind_socket(listener: socket.socket, path: Path) -> os.stat_result:
    try:
        stale = _socket_info(path)
    except FileNotFoundError:
        pass
    else:
        with socket.socket(
            socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_NONBLOCK
        ) as probe:
            if probe.connect_ex(str(path)) != errno.ECONNREFUSED:
                raise ControlError("The Jarvis control socket is already in use.")
        if not os.path.samestat(stale, _socket_info(path)):
            raise ControlError(
                "The Jarvis control socket changed during startup. Try again."
            )
        path.unlink()

    previous_umask = os.umask(0o177)
    try:
        listener.bind(str(path))
    finally:
        os.umask(previous_umask)
    return _socket_info(path)


async def _reply(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    dispatch: Callable[[str], Awaitable[str]],
) -> None:
    try:
        async with asyncio.timeout(SERVER_TIMEOUT):
            _verify_peer(writer)
            request = await reader.readuntil(b"\n")
            try:
                command = Command(request[:-1].decode("ascii"))
                result = await dispatch(command.value)
                reply = REPLY_OK + result.encode("utf-8") + b"\n"
                if not result.isprintable() or len(reply) > MAX_REPLY:
                    raise ValueError("Invalid control response")
            except Exception:
                reply = b"error\n"
            writer.write(reply)
            await writer.drain()
    except (
        TimeoutError,
        OSError,
        asyncio.IncompleteReadError,
        asyncio.LimitOverrunError,
        ControlError,
    ):
        pass
    finally:
        writer.close()
        with suppress(OSError):
            await writer.wait_closed()


@asynccontextmanager
async def control_server(
    directory: Path, dispatch: Callable[[str], Awaitable[str]]
) -> AsyncIterator[None]:
    path = directory / "control.sock"
    active: set[asyncio.Task[None]] = set()
    accepting = True

    def accept(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        if not accepting or len(active) >= MAX_CLIENTS:
            writer.transport.abort()
            return
        task = asyncio.create_task(_reply(reader, writer, dispatch))
        active.add(task)
        task.add_done_callback(active.discard)

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        try:
            bound = _bind_socket(listener, path)
        except OSError:
            raise ControlError(
                "Cannot bind the Jarvis control socket. Check the runtime path and permissions."
            ) from None
        try:
            server = await asyncio.start_unix_server(
                accept, sock=listener, limit=MAX_REQUEST, backlog=MAX_CLIENTS
            )
            try:
                yield
            finally:
                accepting = False
                server.close()
                await server.wait_closed()
                if active:
                    _, pending = await asyncio.wait(active, timeout=SERVER_TIMEOUT)
                    for task in pending:
                        task.cancel()
                    await asyncio.gather(*pending, return_exceptions=True)
        finally:
            with suppress(FileNotFoundError):
                if os.path.samestat(bound, path.lstat()):
                    path.unlink()


async def request_command(profile: Profile, command: Command) -> str:
    path = open_runtime_dir(profile) / "control.sock"
    try:
        _socket_info(path)
        async with asyncio.timeout(CLIENT_TIMEOUT):
            reader, writer = await asyncio.open_unix_connection(
                str(path), limit=MAX_REPLY
            )
            try:
                _verify_peer(writer)
                writer.write(command.value.encode("ascii") + b"\n")
                await writer.drain()
                response = await reader.readuntil(b"\n")
            finally:
                writer.close()
                with suppress(OSError):
                    await writer.wait_closed()
    except (FileNotFoundError, ConnectionRefusedError):
        if _profile_is_owned(profile):
            raise ControlError(
                "Jarvis is running or being configured, but its control socket is unavailable here. "
                "Use the XDG_RUNTIME_DIR of the foreground process and try again."
            ) from None
        if command in (Command.STATUS, Command.STOP, Command.JOB_STATUS):
            return "Jarvis is stopped."
        raise ControlError("Jarvis is stopped. Run `jarvis start` first.") from None
    except (
        TimeoutError,
        OSError,
        asyncio.IncompleteReadError,
        asyncio.LimitOverrunError,
    ):
        raise ControlError(
            "No valid response from Jarvis. Check the foreground process."
        ) from None

    if response.startswith(REPLY_OK):
        try:
            result = response[len(REPLY_OK) : -1].decode("utf-8")
            if result.isprintable():
                return result
        except UnicodeDecodeError:
            pass
    raise ControlError(
        "Jarvis rejected the control request. Check the foreground process."
    )


async def serve_runtime(
    directory: Path,
    run: Callable[[], Awaitable[None]],
    dispatch: Callable[[str], Awaitable[str]],
) -> None:
    loop = asyncio.get_running_loop()
    stop_signal = asyncio.Event()
    signals = (signal.SIGINT, signal.SIGTERM)
    for signum in signals:
        loop.add_signal_handler(signum, stop_signal.set)
    try:
        async with control_server(directory, dispatch):
            running = asyncio.ensure_future(run())
            stopping = asyncio.create_task(stop_signal.wait())
            try:
                done, _ = await asyncio.wait(
                    (running, stopping), return_when=asyncio.FIRST_COMPLETED
                )
                if running not in done:
                    async with asyncio.timeout(5):
                        await dispatch(Command.STOP.value)
                        await running
                await running
            finally:
                running.cancel()
                stopping.cancel()
                await asyncio.gather(running, stopping, return_exceptions=True)
    finally:
        for signum in signals:
            loop.remove_signal_handler(signum)
