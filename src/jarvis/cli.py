import argparse
import asyncio
import sys
import traceback
from collections.abc import Sequence
from contextlib import ExitStack
from threading import Thread
from typing import NoReturn

from ._terminal import write_notice
from .config import (
    ConfigError,
    Profile,
    Settings,
    load_settings,
    load_voice_options,
    stage_settings,
    wake_models_at,
)
from .control import Command, ControlError, claim_owner, request_command, serve_runtime
from .credentials import (
    CredentialError,
    check_api_key,
    prompt_and_store_api_key,
    read_api_key,
)
from .metrics import VoiceMetrics
from .skill_cli import add_skill_commands, run_skill_command
from .skill_store import load_registry

CONTROL_HELP = {
    Command.STATUS: "Show the state of the foreground process",
    Command.MUTE: "Close capture and end the current session",
    Command.UNMUTE: "Allow local activation again",
    Command.WAKE: "Start a voice session",
    Command.SLEEP: "End the current voice session",
    Command.STOP: "Stop the foreground process",
}
_AUDIO_UNAVAILABLE = (
    "Audio diagnostics are unavailable. Reinstall Jarvis and its Linux dependencies."
)


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        self.print_usage(sys.stderr)
        self.exit(2, "jarvis: Invalid arguments. Run `jarvis --help`.\n")


def _capture_duration(parser: argparse.ArgumentParser, default: int) -> None:
    parser.add_argument(
        "--seconds",
        type=int,
        choices=range(1, 31),
        default=default,
        metavar="1..30",
        help=f"Capture locally for up to this many seconds (default: {default})",
    )


def _parser() -> argparse.ArgumentParser:
    parser = _Parser(prog="jarvis", description="Local voice controls for Linux")
    commands = parser.add_subparsers(dest="command", required=True)
    setup = commands.add_parser(
        "setup", help="Configure the profile and optionally store an OpenCode key"
    )
    setup.add_argument(
        "--opencode",
        action="store_true",
        help="Review and opt in to sending active audio to OpenCode",
    )
    setup.add_argument(
        "--wake-model-dir",
        metavar="PATH",
        help="Enable local wake detection using external models at PATH",
    )
    start = commands.add_parser("start", help="Run Jarvis in the foreground")
    start.add_argument(
        "--diagnostics",
        action="store_true",
        help="Print periodic audio and transport statistics to stderr",
    )
    start.add_argument(
        "--session-context",
        action="store_true",
        help="Let enabled English Coach check the previous utterance in this session",
    )
    add_skill_commands(commands.add_parser("skill", help="Manage and run local skills"))
    commands.add_parser("doctor", help="Check the settings, keyring and audio devices")
    audio = commands.add_parser("audio", help="Inspect or test local audio devices")
    audio_commands = audio.add_subparsers(dest="audio_command", required=True)
    audio_commands.add_parser("devices", help="List audio device IDs and defaults")
    _capture_duration(
        audio_commands.add_parser(
            "test", help="Check the audio stream and input level"
        ),
        default=5,
    )
    _capture_duration(
        audio_commands.add_parser("calibrate", help="Measure the room's noise level"),
        default=5,
    )
    _capture_duration(
        commands.add_parser("wake-test", help="Check local wake phrase detection"),
        default=10,
    )
    for command, help_text in CONTROL_HELP.items():
        commands.add_parser(command.value, help=help_text)
    return parser


def _setup(profile: Profile, settings: Settings) -> str:
    with claim_owner(profile):
        if settings.allow_opencode_audio and not _confirm_opencode():
            return "Setup cancelled."
        with stage_settings(profile, settings):
            if settings.allow_opencode_audio:
                prompt_and_store_api_key(profile)

    audio = "enabled" if settings.allow_opencode_audio else "disabled"
    wake = "enabled" if settings.wake_model_dir is not None else "disabled"
    return f"Saved settings. OpenCode audio is {audio}. Local wake detection is {wake}."


def _confirm_opencode() -> bool:
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise CredentialError(
            "Run `jarvis setup --opencode` in an interactive terminal to grant consent."
        )
    print(
        "Active microphone audio will be sent to OpenCode GPT-Live at opencode.ai and may incur charges.\n"
        "OpenCode's retention of that audio is unverified.\n"
        "See https://opencode.ai/docs/console/models/ for provider details.\n"
        "Standby wake detection stays local. Jarvis does not save audio recordings.\n"
        "End transmission with `jarvis sleep`, `jarvis mute` or `jarvis stop`.\n"
        "Allow sending active audio to OpenCode? Type yes to continue: ",
        end="",
        file=sys.stderr,
        flush=True,
    )
    return sys.stdin.readline(16) == "yes\n"


def _doctor(profile: Profile) -> str:
    settings = load_settings(profile)
    options = load_voice_options(profile)
    if settings.allow_opencode_audio:
        check_api_key(profile)
    else:
        print("OpenCode audio is disabled. Run `jarvis setup --opencode` to enable it.")

    try:
        from .audio import diagnose
    except ImportError:
        raise ControlError(_AUDIO_UNAVAILABLE) from None
    try:
        return diagnose(settings.wake_model_dir, options=options)
    except RuntimeError as error:
        raise ControlError(str(error)) from None


def _audio_check(profile: Profile, command: str, seconds: int) -> str:
    try:
        from . import diagnostics
    except ImportError:
        raise ControlError(_AUDIO_UNAVAILABLE) from None

    with claim_owner(profile):
        options = load_voice_options(profile)
        match command:
            case "test":
                return asyncio.run(diagnostics.test_audio(options, seconds))
            case "calibrate":
                return asyncio.run(diagnostics.calibrate_audio(options, seconds))
            case "wake-test":
                model_dir = load_settings(profile).wake_model_dir
                if model_dir is None:
                    raise ConfigError(
                        "Set up local wake detection with `jarvis setup --wake-model-dir PATH` first."
                    )
                return asyncio.run(diagnostics.test_wake(model_dir, options, seconds))
    raise ControlError("Unknown audio diagnostic command.")


def _list_devices() -> str:
    try:
        from .diagnostics import list_devices
    except ImportError:
        raise ControlError(_AUDIO_UNAVAILABLE) from None
    return list_devices()


def _start(
    profile: Profile, metrics: VoiceMetrics | None, *, session_context: bool
) -> None:
    with claim_owner(profile) as directory, ExitStack() as stack:
        settings = load_settings(profile)
        options = load_voice_options(profile)
        if not settings.allow_opencode_audio:
            raise ConfigError(
                "OpenCode audio is disabled. Run `jarvis setup --opencode` before starting."
            )
        registry = load_registry(profile)
        key = read_api_key(profile)
        try:
            from .runtime import Runtime

            runtime = Runtime(
                api_key=key,
                model_dir=settings.wake_model_dir,
                options=options,
                metrics=metrics,
                skills=registry,
                session_context=session_context,
            )
            del key
            if metrics is not None:
                from .diagnostics import report_metrics

                stack.enter_context(report_metrics(metrics))
            asyncio.run(serve_runtime(directory, runtime.run, runtime.command))
        except ControlError:
            raise
        except TimeoutError:
            raise ControlError("Jarvis timed out during shutdown.") from None
        except Exception:
            raise ControlError(
                "The voice runtime could not run. Run `jarvis doctor`."
            ) from None


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        profile = Profile.from_environment()
        match args.command:
            case "setup":
                settings = Settings(args.opencode, wake_models_at(args.wake_model_dir))
                print(_setup(profile, settings))
            case "doctor":
                print(_doctor(profile))
            case "start":
                _start(
                    profile,
                    VoiceMetrics() if args.diagnostics else None,
                    session_context=args.session_context,
                )
            case "skill":
                return run_skill_command(profile, args)
            case "audio":
                if args.audio_command == "devices":
                    print(_list_devices())
                else:
                    print(_audio_check(profile, args.audio_command, args.seconds))
            case "wake-test":
                print(_audio_check(profile, args.command, args.seconds))
            case command:
                print(asyncio.run(request_command(profile, Command(command))))
    except (ConfigError, ControlError, CredentialError) as error:
        message = f"jarvis: {error}"
        if error.__traceback__ is not None:
            traceback.clear_frames(error.__traceback__)
    except KeyboardInterrupt:
        return 130
    else:
        return 0
    reporter = Thread(target=write_notice, args=(sys.stderr, message), daemon=True)
    reporter.start()
    reporter.join(timeout=0.1)
    return 1
