import asyncio
import math
from collections.abc import Callable
from dataclasses import dataclass
from enum import Enum, StrEnum, auto
from types import MappingProxyType
from typing import Protocol

from .coach import correct_grammar

TIMER_TOOL = "timer"
COACH_TOOL = "english_coach"
TIMER_MAX_SECONDS = 3600
_TIMER_PROGRESS_SECONDS = 5


class Capability(StrEnum):
    TIMER = "local.timer"
    SESSION_CONTEXT = "local.session_context"


class ToolAccess(Enum):
    RECIPE = auto()
    COACH_SESSION = auto()


class ToolArguments(Protocol):
    @property
    def timeout_seconds(self) -> int: ...

    def to_json(self) -> dict[str, object]: ...

    async def run(
        self, context: str | None, progress: Callable[[str], None]
    ) -> str: ...


@dataclass(frozen=True, slots=True)
class NativeTool:
    capability: Capability
    access: ToolAccess
    decode: Callable[[object], ToolArguments]


@dataclass(frozen=True, slots=True)
class _Timer:
    seconds: int

    @property
    def timeout_seconds(self) -> int:
        return self.seconds + 2

    def to_json(self) -> dict[str, object]:
        return {"seconds": self.seconds}

    async def run(self, context: str | None, progress: Callable[[str], None]) -> str:
        clock = asyncio.get_running_loop().time
        deadline = clock() + self.seconds
        while (remaining := deadline - clock()) > 0:
            await asyncio.sleep(min(remaining, _TIMER_PROGRESS_SECONDS))
            remaining = deadline - clock()
            if remaining > 0:
                progress(f"{math.ceil(remaining)} s remaining.")
        return f"Timer finished ({self.seconds} s)."


@dataclass(frozen=True, slots=True)
class _Coach:
    @property
    def timeout_seconds(self) -> int:
        return 2

    def to_json(self) -> dict[str, object]:
        return {}

    async def run(self, context: str | None, progress: Callable[[str], None]) -> str:
        return correct_grammar(context)


def _timer_arguments(value: object) -> _Timer:
    if isinstance(value, dict) and value.keys() == {"seconds"}:
        seconds = value["seconds"]
        if type(seconds) is int and 1 <= seconds <= TIMER_MAX_SECONDS:
            return _Timer(seconds)
    raise ValueError(f"Timer seconds must be an integer from 1 to {TIMER_MAX_SECONDS}.")


def _coach_arguments(value: object) -> _Coach:
    if isinstance(value, dict) and not value:
        return _Coach()
    raise ValueError("English Coach takes no recipe arguments.")


# Add reviewed Python tools here. Recipes can only reference this fixed registry.
NATIVE_TOOLS = MappingProxyType(
    {
        TIMER_TOOL: NativeTool(Capability.TIMER, ToolAccess.RECIPE, _timer_arguments),
        COACH_TOOL: NativeTool(
            Capability.SESSION_CONTEXT, ToolAccess.COACH_SESSION, _coach_arguments
        ),
    }
)
