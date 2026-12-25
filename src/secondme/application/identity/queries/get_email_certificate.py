"""Get-email-certificate use case: the certificate the mail server shows, so an admin can check it and trust it."""

from dataclasses import dataclass

from corewishlib.cqrs import Query
from corewishlib.exceptions import AuthorizationException, BusinessException

from secondme.application.common.interfaces import IEmailService
from secondme.application.common.scope import current_scope


@dataclass(slots=True)
class GetEmailCertificateQuery(Query):
    pass


class GetEmailCertificateHandler:
    def __init__(self, email: IEmailService):
        self._email = email

    async def handle(self, query: GetEmailCertificateQuery) -> dict:
        if not current_scope().is_admin:
            raise AuthorizationException("Admins only")
        try:
            return await self._email.certificate()
        except ValueError as exc:
            raise BusinessException(str(exc)) from exc
