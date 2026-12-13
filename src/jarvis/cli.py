import argparse
import asyncio
import sys
from collections.abc import Sequence
from typing import NoReturn

from .config import (
    ConfigError,
    Profile,
    Settings,
    load_settings,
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

CONTROL_HELP = {
    Command.STATUS: "Show the state of the foreground process",
    Command.MUTE: "Close capture and end the current session",
    Command.UNMUTE: "Allow local activation again",
    Command.WAKE: "Start a voice session",
    Command.SLEEP: "End the current voice session",
    Command.STOP: "Stop the foreground process",
}


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        self.print_usage(sys.stderr)
        self.exit(2, "jarvis: Invalid arguments. Run `jarvis --help`.\n")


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
    commands.add_parser("start", help="Run Jarvis in the foreground")
    commands.add_parser("doctor", help="Check the settings, keyring and audio devices")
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
    if settings.allow_opencode_audio:
        check_api_key(profile)
    else:
        print("OpenCode audio is disabled. Run `jarvis setup --opencode` to enable it.")

    try:
        from .audio import diagnose
    except ImportError:
        raise ControlError(
            "Audio diagnostics are unavailable. Reinstall Jarvis and its Linux dependencies."
        ) from None
    try:
        return diagnose(settings.wake_model_dir)
    except RuntimeError as error:
        raise ControlError(str(error)) from None


def _start(profile: Profile) -> None:
    with claim_owner(profile) as directory:
        settings = load_settings(profile)
        if not settings.allow_opencode_audio:
            raise ConfigError(
                "OpenCode audio is disabled. Run `jarvis setup --opencode` before starting."
            )
        key = read_api_key(profile)
        try:
            from .runtime import Runtime

            runtime = Runtime(api_key=key, model_dir=settings.wake_model_dir)
            del key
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
                _start(profile)
            case command:
                print(asyncio.run(request_command(profile, Command(command))))
    except (ConfigError, ControlError, CredentialError) as error:
        print(f"jarvis: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0
