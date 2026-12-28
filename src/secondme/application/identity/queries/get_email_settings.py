"""Get-email-settings use case: the mail server an admin set up (never returns the password)."""

from dataclasses import dataclass

from corewishlib.cqrs import Query
from corewishlib.exceptions import AuthorizationException

from secondme.application.common.interfaces import IEmailService
from secondme.application.common.scope import current_scope


@dataclass(slots=True)
class GetEmailSettingsQuery(Query):
    pass


class GetEmailSettingsHandler:
    def __init__(self, email: IEmailService):
        self._email = email

    async def handle(self, query: GetEmailSettingsQuery) -> dict:
        if not current_scope().is_admin:
            raise AuthorizationException("Admins only")
        settings = self._email.get()
        return {"configured": settings is not None, "public_url": self._email.public_url, **(settings or {})}
