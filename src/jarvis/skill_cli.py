import argparse
import asyncio
import sys
from pathlib import Path

from ._terminal import write_notice
from .config import Profile
from .control import Command, claim_profile, request_command
from .jobs import JobNotice, Jobs, JobState
from .skill_store import create_recipe, load_registry, read_recipe, save_registry
from .skills import COACH_NAME, SkillError, SkillRegistry


def add_skill_commands(parser: argparse.ArgumentParser) -> None:
    commands = parser.add_subparsers(dest="skill_command", required=True)
    for action, help_text in (
        ("create", "Write an editable timer recipe to NAME.json"),
        ("enable", "Enable an installed local skill for the next start"),
        ("disable", "Disable a local skill"),
        ("run", "Run an enabled skill in this terminal offline"),
    ):
        commands.add_parser(action, help=help_text).add_argument("name")
    commands.add_parser(
        "install", help="Read and install a disabled JSON recipe"
    ).add_argument("path", type=Path)
    commands.add_parser("list", help="List installed skills and English Coach")
    commands.add_parser("status", help="Show the current voice session job")
    commands.add_parser("cancel", help="Cancel the current voice session job")


def run_skill_command(profile: Profile, args: argparse.Namespace) -> int:
    match args.skill_command:
        case "create":
            filename = create_recipe(args.name)
            print(
                f"Created {filename}. Edit triggers and arguments.seconds in this file.\n"
                f"Keep mode 0600 and run `jarvis skill install {filename}`.\n"
                f"Then run `jarvis skill enable {args.name}` and `jarvis skill run {args.name}`."
            )
        case "install":
            recipe = read_recipe(args.path)
            with claim_profile(profile) as directory:
                save_registry(directory, load_registry(profile).add(recipe))
            print(f"Installed {recipe.name} (disabled).")
        case "enable" | "disable":
            enabled = args.skill_command == "enable"
            with claim_profile(profile) as directory:
                registry = load_registry(profile).set_enabled(args.name, enabled)
                save_registry(directory, registry)
            print(f"{args.name} is {'enabled' if enabled else 'disabled'}.")
        case "list":
            for entry in load_registry(profile).list():
                state = "enabled" if entry.enabled else "disabled"
                built_in = " (built-in)" if entry.skill.name == COACH_NAME else ""
                print(
                    f"{entry.skill.name}\t{state}{built_in}\t{entry.skill.description}"
                )
        case "run":
            with claim_profile(profile):
                return asyncio.run(_run(load_registry(profile), args.name))
        case "status":
            print(asyncio.run(request_command(profile, Command.JOB_STATUS)))
        case "cancel":
            print(asyncio.run(request_command(profile, Command.JOB_CANCEL)))
        case _:
            raise SkillError("Unknown skill command.")
    return 0


async def _run(registry: SkillRegistry, name: str) -> int:
    def report(notice: JobNotice) -> None:
        if notice.is_current():
            write_notice(sys.stdout, notice.message)

    jobs = Jobs(registry, report)
    try:
        jobs.start(name)
        result = await jobs.wait()
        return 0 if result is not None and result.state is JobState.COMPLETED else 1
    finally:
        jobs.revoke()
        await jobs.wait()
