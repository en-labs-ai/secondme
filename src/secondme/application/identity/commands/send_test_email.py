"""Send-test-email use case: an admin checks the mail server with a mail to an address of their choice."""

from dataclasses import dataclass

from corewishlib.cqrs import Command
from corewishlib.exceptions import AuthorizationException, BusinessException

from secondme.application.common.interfaces import IEmailService
from secondme.application.common.scope import current_scope


@dataclass(slots=True)
class SendTestEmailCommand(Command):
    to: str


class SendTestEmailHandler:
    def __init__(self, email: IEmailService):
        self._email = email

    async def handle(self, command: SendTestEmailCommand) -> dict:
        if not current_scope().is_admin:
            raise AuthorizationException("Only an admin can test the email server")
        try:
            await self._email.send(command.to, "SecondMe test email", "The email server works: SecondMe can send mails.")
        except ValueError as exc:
            raise BusinessException(str(exc)) from exc
        return {"to": command.to}
