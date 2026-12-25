"""Trust-email-certificate use case: an admin accepts the mail server's own (self-signed) certificate."""

from dataclasses import dataclass

from corewishlib.cqrs import Command
from corewishlib.exceptions import AuthorizationException, BusinessException

from secondme.application.common.interfaces import IEmailService
from secondme.application.common.scope import current_scope


@dataclass(slots=True)
class TrustEmailCertificateCommand(Command):
    pem: str


class TrustEmailCertificateHandler:
    def __init__(self, email: IEmailService):
        self._email = email

    async def handle(self, command: TrustEmailCertificateCommand) -> dict:
        if not current_scope().is_admin:
            raise AuthorizationException("Only an admin can trust a certificate")
        try:
            self._email.trust(command.pem)
        except ValueError as exc:
            raise BusinessException(str(exc)) from exc
        return {"trusted": True}
