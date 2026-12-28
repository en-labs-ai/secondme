"""Get-next-web-request use case: the desktop app asks what its person needs from the internet."""

from dataclasses import dataclass

from corewishlib.cqrs import Query

from secondme.application.common.scope import current_scope
from secondme.application.web.relay import WebRelay


@dataclass(slots=True)
class GetNextWebRequestQuery(Query):
    wait: float = 20


class GetNextWebRequestHandler:
    def __init__(self, relay: WebRelay):
        self._relay = relay

    async def handle(self, query: GetNextWebRequestQuery) -> dict | None:
        return await self._relay.next(current_scope().user_id, max(0.0, min(query.wait, 25.0)))
