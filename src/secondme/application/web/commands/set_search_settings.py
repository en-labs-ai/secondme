"""Set-search-settings use case: an admin chooses the web search (and its key) that everyone uses."""

from dataclasses import dataclass

from corewishlib.cqrs import Command
from corewishlib.exceptions import AuthorizationException, BusinessException

from secondme.application.common.interfaces import ISearchSettings
from secondme.application.common.scope import current_scope


@dataclass(slots=True)
class SetSearchSettingsCommand(Command):
    provider: str = ""
    url: str = ""
    api_key: str = ""


class SetSearchSettingsHandler:
    def __init__(self, search: ISearchSettings):
        self._search = search

    async def handle(self, command: SetSearchSettingsCommand) -> dict:
        if not current_scope().is_admin:
            raise AuthorizationException("Only an admin can set up the web search")
        try:
            self._search.save(command.provider, command.url.strip(), command.api_key.strip())
        except ValueError as exc:
            raise BusinessException(str(exc)) from exc
        return {"provider": command.provider}
