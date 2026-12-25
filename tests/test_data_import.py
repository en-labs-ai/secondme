"""Moving the desktop app's data to a new server: everything arrives, only with the right key, only when it's empty."""

import asyncio

import pytest
from sqlalchemy import create_engine, text

from secondme.infrastructure.database.migrate import migrate
from secondme.infrastructure.services.data_import import DataImporter, pack, proof_for


def test_data_and_files_arrive_in_an_empty_server_only(tmp_path):
    home, server = tmp_path / "home", tmp_path / "server"
    (home / "workspace" / "w" / "u" / "appdata").mkdir(parents=True)
    server.mkdir()
    (home / "workspace" / "w" / "u" / "report.csv").write_text("a,b")
    (home / "workspace" / "w" / "u" / "appdata" / "pip.body").write_text("cache")
    (home / "google_oauth.json").write_text("{}")
    (home / "secret.key").write_text("the-key")
    source = create_engine(f"sqlite:///{(home / 'secondme.db').as_posix()}")
    target = create_engine(f"sqlite:///{(server / 'server.db').as_posix()}")
    migrate(source)
    migrate(target)
    with source.begin() as db:
        db.execute(text("INSERT INTO users (id, email, name, password_hash, is_admin, is_active, created_at) "
                        "VALUES ('u1', 'me@x.com', :name, 'hash', 1, 1, '2026-12-25 10:00:00')"), {"name": "Ayşe\x00"})
    source.dispose()
    file = tmp_path / "data.zip"
    pack(home, file)
    importer = DataImporter(server, target, "the-key")

    with pytest.raises(PermissionError):
        asyncio.run(importer.load(str(file), proof_for(file, "another-key")))
    assert not (server / "workspace").exists()

    result = asyncio.run(importer.load(str(file), proof_for(file, "the-key")))
    assert result == {"rows": {"users": 1}, "files": 2}
    assert (server / "workspace" / "w" / "u" / "report.csv").read_text() == "a,b"
    assert (server / "google_oauth.json").exists() and not (server / "secret.key").exists()
    with target.connect() as db:
        assert db.execute(text("SELECT id, email, name FROM users")).one() == ("u1", "me@x.com", "Ayşe")

    with pytest.raises(ValueError, match="already has an account"):
        asyncio.run(importer.load(str(file), proof_for(file, "the-key")))
    target.dispose()


def test_a_server_with_an_account_refuses(client):
    answer = client.post("/api/v1/system/import-data", content=b"zip", headers={"X-Import-Proof": "x"})
    assert answer.status_code == 400 and "already has an account" in answer.text
