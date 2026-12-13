import re
import unicodedata
from dataclasses import dataclass, replace
from enum import Enum, auto

from .config import ConfigError
from .control import Command
from .tools import (
    COACH_TOOL,
    NATIVE_TOOLS,
    TIMER_TOOL,
    Capability,
    ToolAccess,
    ToolArguments,
)

RECIPE_VERSION = 1
COACH_NAME = "english-coach"
PHRASE_LIMIT = 96
_MAX_RECIPES = 16
_MAX_TRIGGERS = 8
_MAX_DESCRIPTION = 160
_PERSIAN_LETTERS = str.maketrans({"ي": "ی", "ك": "ک", "\u200c": " "})
_EDGE_WORDS = {"jarvis", "جارویس", "please", "لطفا"}


class SkillError(ConfigError):
    pass


class SpokenControl(Enum):
    SLEEP = auto()
    STOP_TALKING = auto()
    CANCEL_JOB = auto()


SPOKEN_CONTROLS = {
    "sleep": SpokenControl.SLEEP,
    "go to sleep": SpokenControl.SLEEP,
    "بخواب": SpokenControl.SLEEP,
    "برو بخواب": SpokenControl.SLEEP,
    "برو به خواب": SpokenControl.SLEEP,
    "برو به حالت خواب": SpokenControl.SLEEP,
    "stop talking": SpokenControl.STOP_TALKING,
    "حرف نزن": SpokenControl.STOP_TALKING,
    "دیگه حرف نزن": SpokenControl.STOP_TALKING,
    "صحبت نکن": SpokenControl.STOP_TALKING,
    "دیگه صحبت نکن": SpokenControl.STOP_TALKING,
    "ساکت شو": SpokenControl.STOP_TALKING,
    "cancel job": SpokenControl.CANCEL_JOB,
    "cancel the job": SpokenControl.CANCEL_JOB,
    "cancel timer": SpokenControl.CANCEL_JOB,
    "cancel the timer": SpokenControl.CANCEL_JOB,
    "کار را لغو کن": SpokenControl.CANCEL_JOB,
    "زمان سنج را لغو کن": SpokenControl.CANCEL_JOB,
    "تایمر رو لغو کن": SpokenControl.CANCEL_JOB,
}
_RESERVED_NAMES = {command.value for command in Command} | {
    "setup",
    "start",
    "doctor",
    "audio",
    "wake-test",
    "skill",
    "create",
    "install",
    "list",
    "enable",
    "disable",
    "run",
    "cancel",
    "jarvis",
}


def normalize_phrase(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).casefold().translate(_PERSIAN_LETTERS)
    words = "".join(
        " " if unicodedata.category(letter).startswith("P") else letter
        for letter in text
        if not unicodedata.combining(letter)
    ).split()
    while words and words[0] in _EDGE_WORDS:
        words.pop(0)
    while words and words[-1] in _EDGE_WORDS:
        words.pop()
    return " ".join(words)


_RESERVED_PHRASES = {
    normalize_phrase(phrase)
    for phrase in (
        *SPOKEN_CONTROLS,
        *_RESERVED_NAMES,
        "جارویس",
        "هی جارویس",
        "hey jarvis",
    )
}


def skill_name(value: object) -> str:
    if (
        not isinstance(value, str)
        or re.fullmatch(r"[a-z][a-z0-9-]{0,31}", value) is None
    ):
        raise SkillError(
            "Use a skill name of 1 to 32 lowercase letters, digits or hyphens starting with a letter."
        )
    if value in _RESERVED_NAMES:
        raise SkillError("That skill name is reserved for a local control.")
    return value


@dataclass(frozen=True, slots=True)
class Skill:
    name: str
    description: str
    triggers: tuple[str, ...]
    tool: str
    capability: Capability
    arguments: ToolArguments

    def to_json(self) -> dict[str, object]:
        return {
            "version": RECIPE_VERSION,
            "name": self.name,
            "description": self.description,
            "triggers": list(self.triggers),
            "tool": self.tool,
            "capability": self.capability.value,
            "arguments": self.arguments.to_json(),
        }


def decode_recipe(value: object) -> Skill:
    if not isinstance(value, dict) or value.keys() != {
        "version",
        "name",
        "description",
        "triggers",
        "tool",
        "capability",
        "arguments",
    }:
        raise SkillError("Use the recipe fields from `jarvis skill create NAME`.")
    version = value["version"]
    if type(version) is not int or version != RECIPE_VERSION:
        raise SkillError("Unsupported skill recipe version.")
    name = skill_name(value["name"])
    if name == COACH_NAME:
        raise SkillError("The English Coach name belongs to the built-in skill.")
    description = value["description"]
    if (
        not isinstance(description, str)
        or not 1 <= len(description.strip()) <= _MAX_DESCRIPTION
        or len(description) > _MAX_DESCRIPTION
        or not description.isprintable()
    ):
        raise SkillError("Use a printable skill description of 1 to 160 characters.")
    tool = value["tool"]
    native = NATIVE_TOOLS.get(tool) if isinstance(tool, str) else None
    if native is None or native.access is not ToolAccess.RECIPE:
        raise SkillError("Recipes require a registered tool approved for installation.")
    if value["capability"] != native.capability.value:
        raise SkillError("The declared capability must match the tool.")
    triggers = _decode_triggers(value["triggers"])
    try:
        arguments = native.decode(value["arguments"])
    except ValueError as error:
        raise SkillError(str(error)) from None
    return Skill(
        name, description.strip(), triggers, tool, native.capability, arguments
    )


def _decode_triggers(value: object) -> tuple[str, ...]:
    if not isinstance(value, list) or not 1 <= len(value) <= _MAX_TRIGGERS:
        raise SkillError("Provide 1 to 8 spoken trigger phrases.")
    triggers: list[str] = []
    for raw in value:
        if (
            not isinstance(raw, str)
            or not 1 <= len(raw) <= PHRASE_LIMIT
            or not raw.replace("\u200c", " ").isprintable()
        ):
            raise SkillError(
                "Use printable spoken trigger phrases up to 96 characters."
            )
        phrase = normalize_phrase(raw)
        if not 1 <= len(phrase) <= PHRASE_LIMIT or not all(
            word.isalnum() for word in phrase.split()
        ):
            raise SkillError("Trigger phrases must normalize to letters or digits.")
        if phrase in triggers or phrase in _RESERVED_PHRASES:
            raise SkillError(
                "A trigger phrase duplicates another phrase or a local control."
            )
        triggers.append(phrase)
    return tuple(triggers)


_COACH = Skill(
    COACH_NAME,
    "Check a few English verb forms in the previous utterance.",
    (
        "check my grammar",
        "can you check my grammar",
        "could you check my grammar",
        "correct my english",
        "can you correct my english",
        "گرامرم رو بررسی کن",
        "گرامرم را بررسی کن",
        "انگلیسیم رو اصلاح کن",
    ),
    COACH_TOOL,
    Capability.SESSION_CONTEXT,
    NATIVE_TOOLS[COACH_TOOL].decode({}),
)


@dataclass(frozen=True, slots=True)
class InstalledSkill:
    skill: Skill
    enabled: bool = False


@dataclass(frozen=True, slots=True)
class SessionContext:
    last_utterance: str | None


class SkillRegistry:
    def __init__(
        self, recipes: tuple[InstalledSkill, ...] = (), *, coach_enabled: bool = False
    ) -> None:
        if len(recipes) > _MAX_RECIPES:
            raise SkillError("A profile can store up to 16 installed recipes.")
        self.recipes = tuple(sorted(recipes, key=lambda entry: entry.skill.name))
        self.coach_enabled = coach_enabled
        self._by_name: dict[str, InstalledSkill] = {}
        self._enabled_triggers: dict[str, str] = {}
        phrases: set[str] = set()
        for entry in (*self.recipes, InstalledSkill(_COACH, coach_enabled)):
            skill = entry.skill
            if skill.name in self._by_name or phrases.intersection(skill.triggers):
                raise SkillError(
                    "A skill name or trigger phrase already belongs to a skill."
                )
            self._by_name[skill.name] = entry
            phrases.update(skill.triggers)
            if entry.enabled:
                self._enabled_triggers.update(dict.fromkeys(skill.triggers, skill.name))

    @property
    def has_voice_skills(self) -> bool:
        return bool(self._enabled_triggers)

    def list(self) -> tuple[InstalledSkill, ...]:
        return tuple(sorted(self._by_name.values(), key=lambda entry: entry.skill.name))

    def match(self, phrase: str) -> str | None:
        return self._enabled_triggers.get(phrase)

    def add(self, recipe: Skill) -> "SkillRegistry":
        return SkillRegistry(
            (*self.recipes, InstalledSkill(recipe)), coach_enabled=self.coach_enabled
        )

    def set_enabled(self, name: str, enabled: bool) -> "SkillRegistry":
        entry = self._find(name)
        if name == COACH_NAME:
            return SkillRegistry(self.recipes, coach_enabled=enabled)
        return SkillRegistry(
            tuple(
                replace(recipe, enabled=enabled) if recipe is entry else recipe
                for recipe in self.recipes
            ),
            coach_enabled=self.coach_enabled,
        )

    def authorize(
        self, name: str, context: SessionContext | None
    ) -> tuple[ToolArguments, str | None]:
        entry = self._find(name)
        if not entry.enabled:
            raise SkillError(
                f"Enable the skill with `jarvis skill enable {name}` first."
            )
        skill = entry.skill
        native = NATIVE_TOOLS.get(skill.tool)
        if native is None or native.capability is not skill.capability:
            raise SkillError("The skill does not have a supported capability.")
        if native.access is ToolAccess.RECIPE:
            return skill.arguments, None
        if native.access is ToolAccess.COACH_SESSION and name == COACH_NAME:
            if context is not None:
                return skill.arguments, context.last_utterance
            raise SkillError(
                "English Coach needs an active session started with `jarvis start --session-context`."
            )
        raise SkillError("This skill has no grant to run.")

    def _find(self, name: str) -> InstalledSkill:
        entry = self._by_name.get(skill_name(name))
        if entry is None:
            raise SkillError("No skill has that name. Run `jarvis skill list`.")
        return entry


def timer_recipe(name: str) -> Skill:
    name = skill_name(name)
    triggers = [f"start my {name.replace('-', ' ')}"]
    if name == "focus-timer":
        triggers.append("زمان سنج تمرکز را شروع کن")
    return decode_recipe(
        {
            "version": RECIPE_VERSION,
            "name": name,
            "description": "Start a local timer with a fixed duration.",
            "triggers": triggers,
            "tool": TIMER_TOOL,
            "capability": Capability.TIMER.value,
            "arguments": {"seconds": 10},
        }
    )
