import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import StrEnum
from functools import partial
from threading import Event

from .skills import SessionContext, SkillError, SkillRegistry
from .tools import ToolArguments

NO_JOB = "No session job."
_MAX_DETAIL_BYTES = 240


def _validate_detail(detail: str) -> None:
    if not detail.isprintable() or len(detail.encode("utf-8")) > _MAX_DETAIL_BYTES:
        raise ValueError("Invalid local tool output.")


class JobState(StrEnum):
    ACCEPTED = "accepted"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"
    TIMED_OUT = "timed out"

    @property
    def active(self) -> bool:
        return self in (JobState.ACCEPTED, JobState.RUNNING)


@dataclass(frozen=True, slots=True)
class JobStatus:
    name: str
    state: JobState
    detail: str = ""

    @property
    def message(self) -> str:
        suffix = f" {self.detail}" if self.detail else ""
        return f"Skill {self.name} {self.state}.{suffix}"


@dataclass(frozen=True, slots=True)
class JobNotice:
    message: str
    session_ended: Event
    superseded: Event | None = None

    def is_current(self) -> bool:
        return not self.session_ended.is_set() and (
            self.superseded is None or not self.superseded.is_set()
        )


@dataclass(slots=True)
class _Job:
    status: JobStatus
    deadline: float
    superseded: Event = field(default_factory=Event)


class Jobs:
    """Own one local job and its latest status for the lifetime of one session."""

    def __init__(
        self, registry: SkillRegistry, report: Callable[[JobNotice], None]
    ) -> None:
        self._registry = registry
        self._report = report
        self._ended = Event()
        self._job: _Job | None = None
        self._task: asyncio.Task[None] | None = None

    def start(self, name: str, context: SessionContext | None = None) -> None:
        if self._ended.is_set():
            raise SkillError("This skill session has ended.")
        if self._task is not None and not self._task.done():
            raise SkillError(
                "One skill is already running. Check `jarvis skill status`."
            )
        arguments, text = self._registry.authorize(name, context)
        deadline = asyncio.get_running_loop().time() + arguments.timeout_seconds
        job = _Job(JobStatus(name, JobState.ACCEPTED), deadline)
        self._job = job
        self._task = asyncio.create_task(self._run(job, arguments, text))
        self._publish(job.status.message)

    def reject(self, error: SkillError) -> None:
        self._publish(str(error))

    def status(self) -> str:
        return self._job.status.message if self._job is not None else NO_JOB

    def cancel(self) -> str:
        job = self._job
        if job is None or not job.status.state.active or self._task is None:
            return "No running session job."
        self._task.cancel()
        self._settle(job, JobState.CANCELLED)
        return job.status.message

    def revoke(self) -> None:
        self._ended.set()
        self._job = None
        if self._task is not None and not self._task.done():
            self._task.cancel()

    async def wait(self) -> JobStatus | None:
        if self._task is not None:
            await asyncio.gather(self._task, return_exceptions=True)
        return self._job.status if self._job is not None else None

    def _publish(self, message: str, superseded: Event | None = None) -> None:
        if not self._ended.is_set():
            self._report(JobNotice(message, self._ended, superseded))

    def _settle(self, job: _Job, state: JobState, detail: str = "") -> None:
        if self._job is job and job.status.state.active:
            job.superseded.set()
            job.status = JobStatus(job.status.name, state, detail)
            self._publish(job.status.message)

    def _progress(self, job: _Job, detail: str) -> None:
        if (
            self._job is job
            and job.status.state is JobState.RUNNING
            and asyncio.get_running_loop().time() < job.deadline
        ):
            _validate_detail(detail)
            job.status = JobStatus(job.status.name, JobState.RUNNING, detail)
            self._publish(job.status.message, job.superseded)

    async def _run(self, job: _Job, arguments: ToolArguments, text: str | None) -> None:
        clock = asyncio.get_running_loop().time
        job.status = JobStatus(job.status.name, JobState.RUNNING)
        try:
            async with asyncio.timeout_at(job.deadline):
                if clock() >= job.deadline:
                    raise TimeoutError
                result = await arguments.run(text, partial(self._progress, job))
                if clock() >= job.deadline:
                    raise TimeoutError
                _validate_detail(result)
        except TimeoutError:
            self._settle(job, JobState.TIMED_OUT)
        except asyncio.CancelledError:
            self._settle(job, JobState.CANCELLED)
            raise
        except Exception:
            self._settle(job, JobState.FAILED)
        else:
            self._settle(job, JobState.COMPLETED, result)
