"""Set-email-settings use case: an admin stores the mail server SecondMe sends its mails with, and who may register."""

import re
from dataclasses import dataclass

from corewishlib.cqrs import Command
from corewishlib.exceptions import AuthorizationException, BusinessException

from secondme.application.common.interfaces import IEmailService
from secondme.application.common.scope import current_scope

DOMAIN = re.compile(r"^[a-z0-9-]+(\.[a-z0-9-]+)+$")
EMAIL = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$")


@dataclass(slots=True)
class SetEmailSettingsCommand(Command):
    host: str = ""
    port: int = 25
    sender_name: str = ""
    sender_email: str = ""
    username: str = ""
    password: str = ""
    signup_domains: str = ""
    clear: bool = False


class SetEmailSettingsHandler:
    def __init__(self, email: IEmailService):
        self._email = email

    async def handle(self, command: SetEmailSettingsCommand) -> dict:
        if not current_scope().is_admin:
            raise AuthorizationException("Only an admin can set up the email server")
        if command.clear:
            self._email.clear()
            return {"configured": False}
        domains = [d.strip().lower().lstrip("@") for d in command.signup_domains.split(",") if d.strip()]
        wrong = [d for d in domains if not DOMAIN.match(d)]
        if wrong:
            raise BusinessException(f"Not an email domain: {wrong[0]} (write it like company.com)")
        if not command.host.strip() or not EMAIL.match(command.sender_email.strip()):
            raise BusinessException("Enter the mail server and a valid sender address")
        self._email.save({"host": command.host.strip(), "port": command.port,
                          "sender_name": " ".join(command.sender_name.split()) or "SecondMe",
                          "sender_email": command.sender_email.strip(), "username": command.username.strip(),
                          "signup_domains": domains}, command.password)
        return {"configured": True}
