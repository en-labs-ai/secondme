"""Move a desktop app's data to a new server.

pack()        on the computer: one zip with a snapshot of the database, the Google / Microsoft sign-in apps, your
              files and the VS Code chats
DataImporter  on the server: puts that zip into its (still empty) database and data folder

Ids, passwords, tokens and encrypted keys are copied as they are. So both sides need the same SECRET_KEY, and the
sender proves it has that key: proof = HMAC(SECRET_KEY, sha256 of the zip). The key itself is never sent.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import hmac
import sqlite3
import tempfile
import zipfile
from pathlib import Path

from sqlalchemy import create_engine, func, select

from corewishlib.exceptions import BusinessException

import secondme.infrastructure.database.models  # noqa: F401  (registers the tables)
from secondme.application.common.interfaces import IDataImporter
from secondme.infrastructure.database.base import Base
from secondme.infrastructure.database.migrate import migrate

DATABASE = "secondme.db"
FILES = ("google_oauth.json", "microsoft_oauth.json")
FOLDERS = ("workspace", "code_chats")
CACHES = {"appdata", ".tmp", ".mpl", "__pycache__"}  # made by code runs (pip downloads, fonts): not worth moving
NOT_EMPTY = "This server already has an account. Data can only be imported into a new, empty server."


def pack(home: Path, target: Path) -> None:
    """Zip the data in `home`. SecondMe may keep running: the database is read through a snapshot."""
    with tempfile.TemporaryDirectory() as folder, zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
        snapshot = Path(folder) / DATABASE
        with contextlib.closing(sqlite3.connect(home / DATABASE)) as live, contextlib.closing(sqlite3.connect(snapshot)) as saved:
            live.backup(saved)
        archive.write(snapshot, DATABASE)
        for name in FILES:
            if (home / name).is_file():
                archive.write(home / name, name)
        for name in FOLDERS:
            for file in (home / name).rglob("*"):
                inside = file.relative_to(home)
                if file.is_file() and not CACHES & set(inside.parts):
                    archive.write(file, inside.as_posix())


def proof_for(file: Path, secret_key: str) -> str:
    with file.open("rb") as data:
        digest = hashlib.file_digest(data, "sha256").digest()
    return hmac.new(secret_key.encode(), digest, "sha256").hexdigest()


class DataImporter(IDataImporter):
    def __init__(self, home_dir: Path, engine, secret_key: str):
        self._home, self._engine, self._secret_key = Path(home_dir), engine, secret_key

    async def check_empty(self) -> None:
        if await asyncio.to_thread(self._accounts):
            raise BusinessException(NOT_EMPTY)

    async def load(self, file: str, proof: str) -> dict:
        return await asyncio.to_thread(self._load, Path(file), proof)

    def _accounts(self) -> int:
        with self._engine.connect() as db:
            return db.execute(select(func.count()).select_from(Base.metadata.tables["users"])).scalar()

    def _load(self, file: Path, proof: str) -> dict:
        if not hmac.compare_digest(proof_for(file, self._secret_key).encode(), proof.encode()):
            raise PermissionError("The server's SECRET_KEY is not the text in this computer's secret.key")
        if self._accounts():
            raise ValueError(NOT_EMPTY)
        with zipfile.ZipFile(file) as archive, tempfile.TemporaryDirectory() as folder:
            names = [n for n in archive.namelist() if n in FILES or n.split("/")[0] in FOLDERS]
            archive.extractall(self._home, names)  # files first: when one fails, the import can be repeated
            source = create_engine(f"sqlite:///{Path(archive.extract(DATABASE, folder)).as_posix()}")
            try:
                rows = copy_tables(source, self._engine)
            finally:
                source.dispose()  # Windows can't delete an open file
        return {"rows": rows, "files": len(names)}


def copy_tables(source, target) -> dict[str, int]:
    """Copy every table in one transaction: all of it arrives, or nothing. Returns {table: rows}."""
    migrate(source)
    copied = {}
    with source.connect() as old, target.begin() as new:
        for table in Base.metadata.sorted_tables:
            rows = [{k: without_nul(v) for k, v in row._mapping.items()} for row in old.execute(table.select())]
            if rows:
                new.execute(table.insert(), rows)
                copied[table.name] = len(rows)
    return copied


def without_nul(value):
    """Postgres can't store the NUL character, SQLite can (e.g. in saved command output)."""
    if isinstance(value, str):
        return value.replace("\x00", "")
    if isinstance(value, list):
        return [without_nul(v) for v in value]
    if isinstance(value, dict):
        return {k: without_nul(v) for k, v in value.items()}
    return value
