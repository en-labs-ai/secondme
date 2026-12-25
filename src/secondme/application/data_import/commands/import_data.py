"""Import-data use case: fill a new server with the data of a desktop app (scripts/move_to_server.py sends it).

Nobody can be signed in on a server without accounts, so the sender proves that they know the server's SECRET_KEY.
"""

from dataclasses import dataclass
from typing import ClassVar

from corewishlib.cqrs import Command
from corewishlib.exceptions import AuthorizationException, BusinessException

from secondme.application.common.interfaces import IDataImporter


@dataclass(slots=True)
class ImportDataCommand(Command):
    personal: ClassVar[bool] = True  # no workspace yet: the proof is checked instead of a role
    file: str
    proof: str


class ImportDataHandler:
    def __init__(self, importer: IDataImporter):
        self._importer = importer

    async def handle(self, command: ImportDataCommand) -> dict:
        try:
            return await self._importer.load(command.file, command.proof)
        except PermissionError as exc:
            raise AuthorizationException(str(exc)) from exc
        except ValueError as exc:
            raise BusinessException(str(exc)) from exc
