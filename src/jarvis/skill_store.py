import json
import os
from contextlib import suppress
from pathlib import Path

from .config import (
    Profile,
    decode_unique_json,
    read_private_file,
    require_config_dir,
    require_safe_directory,
    stage_private_file,
)
from .skills import (
    InstalledSkill,
    Skill,
    SkillError,
    SkillRegistry,
    decode_recipe,
    timer_recipe,
)

_STORE_NAME = "skills.json"
_STORE_VERSION = 1
_STORE_LIMIT = 65_536
_RECIPE_LIMIT = 4096


def _decode(content: bytes, limit: int) -> object:
    if len(content) > limit:
        raise SkillError("The skill file exceeds its size limit.")
    try:
        return decode_unique_json(content.decode("utf-8"))
    except (ValueError, RecursionError):
        raise SkillError("Use UTF-8 JSON with unique fields in skill files.") from None


def load_registry(profile: Profile) -> SkillRegistry:
    try:
        path = require_config_dir(profile) / _STORE_NAME
        content = read_private_file(path, _STORE_LIMIT)
    except FileNotFoundError:
        return SkillRegistry()
    except OSError:
        raise SkillError("Cannot open the private skill profile.") from None
    data = _decode(content, _STORE_LIMIT)
    if not isinstance(data, dict) or data.keys() != {
        "version",
        "coach_enabled",
        "recipes",
    }:
        raise SkillError("The private skill registry has invalid fields.")
    version, coach_enabled, recipes = (
        data["version"],
        data["coach_enabled"],
        data["recipes"],
    )
    if (
        type(version) is not int
        or version != _STORE_VERSION
        or type(coach_enabled) is not bool
        or not isinstance(recipes, list)
    ):
        raise SkillError(
            "The private skill registry has an unsupported version or invalid values."
        )
    entries: list[InstalledSkill] = []
    for entry in recipes:
        if (
            not isinstance(entry, dict)
            or entry.keys() != {"enabled", "recipe"}
            or type(entry["enabled"]) is not bool
        ):
            raise SkillError("The private skill registry has an invalid entry.")
        entries.append(InstalledSkill(decode_recipe(entry["recipe"]), entry["enabled"]))
    return SkillRegistry(tuple(entries), coach_enabled=coach_enabled)


def save_registry(directory: Path, registry: SkillRegistry) -> None:
    """Replace the registry while the caller owns the profile lock."""
    data = {
        "version": _STORE_VERSION,
        "coach_enabled": registry.coach_enabled,
        "recipes": [
            {"enabled": entry.enabled, "recipe": entry.skill.to_json()}
            for entry in registry.recipes
        ],
    }
    content = (
        json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n"
    ).encode()
    if len(content) > _STORE_LIMIT:
        raise SkillError("The private skill registry exceeds its size limit.")
    with stage_private_file(directory / _STORE_NAME, content):
        pass


def read_recipe(path: Path) -> Skill:
    try:
        path = Path.cwd() / path
        if ".." in path.parts or "\0" in str(path):
            raise SkillError("Use a recipe path without parent traversal.")
        if path.suffix != ".json":
            raise SkillError("Install a private .json recipe file.")
        require_safe_directory(path.parent)
        content = read_private_file(path, _RECIPE_LIMIT)
    except OSError:
        raise SkillError("Cannot open the recipe. Check its path and mode.") from None
    return decode_recipe(_decode(content, _RECIPE_LIMIT))


def create_recipe(name: str) -> str:
    skill = timer_recipe(name)
    filename = f"{skill.name}.json"
    content = (
        json.dumps(skill.to_json(), ensure_ascii=False, indent=2) + "\n"
    ).encode()
    try:
        directory = Path.cwd()
        require_safe_directory(directory)
        path = directory / filename
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(fd, "wb") as file:
                os.fchmod(file.fileno(), 0o600)
                file.write(content)
                file.flush()
                os.fsync(file.fileno())
        except OSError:
            with suppress(FileNotFoundError):
                path.unlink()
            raise
    except FileExistsError:
        raise SkillError("A file already uses that recipe name.") from None
    except OSError:
        raise SkillError(
            "Cannot create the private recipe in this directory."
        ) from None
    return filename
