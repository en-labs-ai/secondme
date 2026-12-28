"""WebRelay - the shared server reaches the internet through the person's own computer.

The brain (chat, VS Code, agents) calls ask() -> the desktop app on that person's computer, waiting in next(), takes
the request, does it there and sends the result -> answer() wakes the brain up. A computer only ever gets the requests
of the person who is signed in on it.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any
from uuid import uuid4

from corewishlib.exceptions import NotFoundException

from secondme.application.common.scope import current_scope

ONLINE_SECONDS = 40  # a computer asks for work at least every 25 seconds
ANSWER_SECONDS = 60
NO_COMPUTER = ("SecondMe uses the internet through your own computer, and it isn't connected - start the SecondMe "
               "desktop app (1.8.0 or newer) there")


class WebRelay:
    def __init__(self):
        self._requests: dict[str, asyncio.Queue] = {}  # user id -> requests no computer has taken yet
        self._answers: dict[str, tuple[str, asyncio.Future]] = {}  # request id -> its user, the waiting answer
        self._seen: dict[str, float] = {}  # user id -> when one of their computers last asked for work

    async def ask(self, action: str, **arguments: Any) -> Any:
        """action: connect (host) | fetch (url). RuntimeError with a readable reason when it doesn't work."""
        user_id = current_scope().user_id
        if user_id not in self._seen or time.monotonic() - self._seen[user_id] > ONLINE_SECONDS:
            raise RuntimeError(NO_COMPUTER)
        request_id, waiting = str(uuid4()), asyncio.get_running_loop().create_future()
        self._answers[request_id] = (user_id, waiting)
        self._queue(user_id).put_nowait({"id": request_id, "action": action, **arguments})
        try:
            result, error = await asyncio.wait_for(waiting, ANSWER_SECONDS)
        except TimeoutError as exc:
            raise RuntimeError("Your computer didn't answer the web request in time") from exc
        finally:
            del self._answers[request_id]
        if error:
            raise RuntimeError(error)
        return result

    async def next(self, user_id: str, wait: float) -> dict | None:
        """The next request for this person's computer, or None after *wait* seconds."""
        self._seen[user_id] = time.monotonic()
        try:
            async with asyncio.timeout(wait):
                while True:
                    request = await self._queue(user_id).get()
                    if request["id"] in self._answers:  # else nobody waits for it anymore
                        return request
        except TimeoutError:
            return None
        finally:
            self._seen[user_id] = time.monotonic()

    def answer(self, request_id: str, user_id: str, result: Any, error: str) -> None:
        owner, waiting = self._answers.get(request_id, ("", None))
        if waiting is None or owner != user_id:
            raise NotFoundException("Nobody waits for this web request")
        if not waiting.done():
            waiting.set_result((result, error))

    def _queue(self, user_id: str) -> asyncio.Queue:
        return self._requests.setdefault(user_id, asyncio.Queue())
