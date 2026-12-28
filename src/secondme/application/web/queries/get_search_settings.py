"""Get-search-settings use case: the web search everyone uses (never returns the key)."""

from dataclasses import dataclass

from corewishlib.cqrs import Query
from corewishlib.exceptions import AuthorizationException

from secondme.application.common.interfaces import ISearchSettings
from secondme.application.common.scope import current_scope


@dataclass(slots=True)
class GetSearchSettingsQuery(Query):
    pass


class GetSearchSettingsHandler:
    def __init__(self, search: ISearchSettings):
        self._search = search

    async def handle(self, query: GetSearchSettingsQuery) -> dict:
        if not current_scope().is_admin:
            raise AuthorizationException("Admins only")
        saved = self._search.get()
        return {"provider": saved["search_provider"], "url": saved["search_url"], "has_api_key": bool(saved["search_api_key"])}
