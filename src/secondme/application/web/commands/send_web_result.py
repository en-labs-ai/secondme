"""Send-web-result use case: the desktop app answers a web request of its person."""

from dataclasses import dataclass
from typing import Any, ClassVar

from corewishlib.cqrs import Command

from secondme.application.common.scope import current_scope
from secondme.application.web.relay import WebRelay


@dataclass(slots=True)
class SendWebResultCommand(Command):
    personal: ClassVar[bool] = True  # answers the person's own running chat
    audit: ClassVar[bool] = False  # many per chat; the brain records its searches
    request_id: str
    result: Any = None
    error: str = ""


class SendWebResultHandler:
    def __init__(self, relay: WebRelay):
        self._relay = relay

    async def handle(self, command: SendWebResultCommand) -> dict:
        self._relay.answer(command.request_id, current_scope().user_id, command.result, command.error)
        return {"request_id": command.request_id}
