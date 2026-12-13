import asyncio
from collections.abc import Callable
from functools import partial
from queue import Queue
from threading import Thread
from typing import TypeVar

_T = TypeVar("_T")


class SerialWorker:
    """Run one operation at a time, with room for cleanup and a stop marker."""

    def __init__(self, name: str) -> None:
        self._loop = asyncio.get_running_loop()
        self._jobs: Queue[Callable[[], None] | None] = Queue(maxsize=3)
        Thread(target=self._work, name=name, daemon=True).start()

    def _work(self) -> None:
        while (job := self._jobs.get()) is not None:
            job()
            del job

    def submit(
        self, operation: Callable[[], _T], *, failure: str
    ) -> asyncio.Future[_T]:
        future: asyncio.Future[_T] = self._loop.create_future()

        def finish(complete: Callable[[], None]) -> None:
            if not future.done():
                complete()

        def work() -> None:
            try:
                result = operation()
            except BaseException:
                complete = partial(future.set_exception, RuntimeError(failure))
            else:
                complete = partial(future.set_result, result)
            try:
                self._loop.call_soon_threadsafe(finish, complete)
            except RuntimeError:
                pass

        self._jobs.put_nowait(work)
        return future

    def finish(
        self, operation: Callable[[], None], *, failure: str
    ) -> asyncio.Future[None]:
        finished = self.submit(operation, failure=failure)
        self._jobs.put_nowait(None)
        return finished
