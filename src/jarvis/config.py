import hashlib
import json
import os
import stat
import tempfile
import tomllib
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

MAX_SETTINGS_BYTES = 16_384
SETTINGS_NAME = "settings.json"


class ConfigError(RuntimeError):
    pass


@dataclass(frozen=True, slots=True)
class Profile:
    config_dir: Path
    runtime_root: Path

    @classmethod
    def from_environment(cls) -> "Profile":
        config_root = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
        runtime_root = Path(
            os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
        )
        _check_path(config_root)
        _check_path(runtime_root)
        return cls(config_root / "jarvis", runtime_root)

    @property
    def identity(self) -> str:
        return hashlib.sha256(os.fsencode(self.config_dir)).hexdigest()[:24]

    @property
    def runtime_dir(self) -> Path:
        return self.runtime_root / f"jarvis-{self.identity}"


@dataclass(frozen=True, slots=True)
class Settings:
    allow_opencode_audio: bool
    wake_model_dir: Path | None


def _check_path(path: Path) -> None:
    if path.anchor != "/" or ".." in path.parts or "\0" in str(path):
        raise ConfigError(
            "Use absolute paths without parent traversal for the profile and models."
        )


def _directory_info(path: Path) -> os.stat_result:
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.getuid()):
        raise ConfigError(
            "Use real directories owned by you or root for the profile and models."
        )
    if info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX:
        raise ConfigError(
            "A profile or model path is writable by other users. Choose a safe path."
        )
    return info


def require_safe_directory(path: Path) -> os.stat_result:
    _check_path(path)
    for parent in reversed(path.parents):
        _directory_info(parent)
    return _directory_info(path)


def _create_config_parents(path: Path) -> None:
    _check_path(path)
    for parent in (*reversed(path.parents), path):
        try:
            parent.mkdir(mode=0o700)
        except FileExistsError:
            pass
        _directory_info(parent)


def _require_private_directory(info: os.stat_result) -> None:
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ConfigError(
            "Jarvis profile directories must be owned by you and use mode 0700."
        )


def require_config_dir(profile: Profile) -> Path:
    _require_private_directory(require_safe_directory(profile.config_dir))
    return profile.config_dir


def ensure_config_dir(profile: Profile) -> Path:
    try:
        _create_config_parents(profile.config_dir.parent)
        profile.config_dir.mkdir(mode=0o700, exist_ok=True)
        _require_private_directory(_directory_info(profile.config_dir))
        return profile.config_dir
    except OSError:
        raise ConfigError(
            "Cannot create a private Jarvis configuration directory."
        ) from None


def open_runtime_dir(profile: Profile) -> Path:
    try:
        _require_private_directory(require_safe_directory(profile.runtime_root))
        directory = profile.runtime_dir
        directory.mkdir(mode=0o700, exist_ok=True)
        _require_private_directory(_directory_info(directory))
        return directory
    except OSError:
        raise ConfigError(
            "Set XDG_RUNTIME_DIR to an existing private local directory."
        ) from None


def require_private_file(info: os.stat_result) -> None:
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_nlink != 1
        or stat.S_IMODE(info.st_mode) != 0o600
    ):
        raise ConfigError(
            "Jarvis profile files must be owned by you and use mode 0600."
        )


def wake_models_at(value: str | None) -> Path | None:
    if value is None:
        return None
    path = Path(value)
    try:
        value.encode("utf-8")
        require_safe_directory(path)
    except UnicodeEncodeError:
        raise ConfigError(
            "The wake model directory must be a valid Unicode path. Run `jarvis setup` to replace it."
        ) from None
    except OSError:
        raise ConfigError(
            "Choose an existing external directory for the wake models."
        ) from None
    return path


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate setting")
    return fields


def decode_unique_json(content: str | bytes) -> object:
    return json.loads(content, object_pairs_hook=_unique_fields)


def read_private_file(path: Path, limit: int) -> bytes:
    try:
        fd = os.open(
            path,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
        )
        with os.fdopen(fd, "rb") as file:
            require_private_file(os.fstat(file.fileno()))
            return file.read(limit + 1)
    except FileNotFoundError:
        raise
    except OSError:
        raise ConfigError(
            "Cannot read the file safely. Check its path and mode."
        ) from None


def _read_private(profile: Profile, name: str) -> bytes:
    try:
        return read_private_file(require_config_dir(profile) / name, MAX_SETTINGS_BYTES)
    except FileNotFoundError:
        raise
    except OSError:
        raise ConfigError(
            "Cannot read Jarvis settings safely. Check the profile path."
        ) from None


@dataclass(frozen=True, slots=True)
class VoiceOptions:
    max_duration_seconds: int = 900
    inactivity_timeout_seconds: int = 60
    input_device: int | None = None
    output_device: int | None = None
    buffer_ms: int = 100
    adaptive_buffer: bool = True
    echo_cancellation: bool = True
    noise_suppression: bool = True
    interruption_sensitivity: str = "medium"
    wake_threshold: float = 0.5


def load_voice_options(profile: Profile) -> VoiceOptions:
    try:
        content = _read_private(profile, "voice.toml")
    except FileNotFoundError:
        return VoiceOptions()
    try:
        if len(content) > MAX_SETTINGS_BYTES:
            raise ValueError
        values = tomllib.loads(content.decode("utf-8"))
        allowed = {
            "conversation": {"max_duration_seconds", "inactivity_timeout_seconds"},
            "audio": {
                "input_device",
                "output_device",
                "buffer_ms",
                "adaptive_buffer",
                "echo_cancellation",
                "noise_suppression",
                "interruption_sensitivity",
            },
            "wake_word": {"wake_threshold"},
        }
        options: dict[str, Any] = {}
        for section, fields in values.items():
            if (
                section not in allowed
                or not isinstance(fields, dict)
                or not fields.keys() <= allowed[section]
            ):
                raise ValueError
            options.update(fields)
        for key, value in options.items():
            if key in ("input_device", "output_device"):
                valid = type(value) is int and 0 <= value <= 65535
            elif key == "max_duration_seconds":
                valid = type(value) is int and 0 <= value <= 86400
            elif key == "inactivity_timeout_seconds":
                valid = type(value) is int and 1 <= value <= 3600
            elif key == "buffer_ms":
                valid = type(value) is int and 20 <= value <= 200 and value % 20 == 0
            elif key == "interruption_sensitivity":
                valid = value in ("low", "medium", "high")
            elif key == "wake_threshold":
                valid = type(value) is float and 0.1 <= value <= 0.99
            else:
                valid = type(value) is bool
            if not valid:
                raise ValueError
        return VoiceOptions(**options)
    except (ValueError, RecursionError, TypeError):
        raise ConfigError(
            "Invalid voice.toml. Check the voice settings in the Linux guide."
        ) from None


def load_settings(profile: Profile) -> Settings:
    try:
        content = _read_private(profile, SETTINGS_NAME)
    except FileNotFoundError:
        raise ConfigError("No Jarvis settings found. Run `jarvis setup`.") from None
    try:
        if len(content) > MAX_SETTINGS_BYTES:
            raise ValueError("Settings exceed the size limit")
        value = decode_unique_json(content)
        if not isinstance(value, dict) or set(value) != {
            "allow_opencode_audio",
            "wake_model_dir",
        }:
            raise ValueError("Unexpected settings fields")
        allow_audio = value["allow_opencode_audio"]
        model_dir = value["wake_model_dir"]
        if not isinstance(allow_audio, bool) or (
            model_dir is not None and not isinstance(model_dir, str)
        ):
            raise ValueError("Unexpected settings types")
    except (ValueError, RecursionError):
        raise ConfigError(
            "Invalid Jarvis settings. Run `jarvis setup` to replace them."
        ) from None
    return Settings(allow_audio, wake_models_at(model_dir))


@contextmanager
def stage_settings(profile: Profile, settings: Settings) -> Iterator[None]:
    model_dir = settings.wake_model_dir
    content = json.dumps(
        {
            "allow_opencode_audio": settings.allow_opencode_audio,
            "wake_model_dir": str(model_dir) if model_dir else None,
        }
    )
    encoded = (content + "\n").encode("utf-8")
    if len(encoded) > MAX_SETTINGS_BYTES:
        raise ConfigError(
            "The Jarvis settings exceed the size limit. Choose a shorter model path."
        )
    try:
        directory = require_config_dir(profile)
    except OSError:
        raise ConfigError(
            "Cannot open the private Jarvis configuration directory."
        ) from None
    with stage_private_file(directory / SETTINGS_NAME, encoded):
        yield


@contextmanager
def stage_private_file(destination: Path, content: bytes) -> Iterator[None]:
    temporary: Path | None = None
    try:
        directory = destination.parent
        try:
            require_private_file(destination.lstat())
        except FileNotFoundError:
            pass
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as file:
            temporary = Path(file.name)
            os.fchmod(file.fileno(), 0o600)
            file.write(content)
            file.flush()
            os.fsync(file.fileno())
        yield
        os.replace(temporary, destination)
        temporary = None
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        raise ConfigError(
            "Cannot save the private file safely. Check the profile path and mode."
        ) from None
    finally:
        if temporary is not None:
            with suppress(FileNotFoundError):
                temporary.unlink()
