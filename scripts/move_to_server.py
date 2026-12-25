"""Copy this computer's SecondMe data to a new server: accounts, memories, connections, API keys, files, chats.

    python scripts/move_to_server.py https://secondme.example.com

Your data here is only read. The server must have no account yet, and its SECRET_KEY must be the text in
~/.secondme/secret.key (it reads your saved API keys with it). Afterwards you sign in there as you do here.
"""

import argparse
import sys
import tempfile
from pathlib import Path

import httpx

# Make the src/ layout importable when running without an installed package.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from secondme.infrastructure.config.settings import settings  # noqa: E402
from secondme.infrastructure.services.data_import import DATABASE, pack, proof_for  # noqa: E402
from secondme.infrastructure.services.tls import system_context  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description="Copy this computer's SecondMe data to a new server.")
    parser.add_argument("server", help="the server's address, https://...")
    server = parser.parse_args().server.rstrip("/")
    home = settings.home_dir
    if not (home / DATABASE).exists():
        raise SystemExit(f"No SecondMe data found: {home / DATABASE}")
    with tempfile.TemporaryDirectory() as folder:
        file = Path(folder) / "data.zip"
        pack(home, file)
        print(f"Sending {file.stat().st_size / 1024 / 1024:.1f} MB to {server} ...")
        with file.open("rb") as data:
            answer = httpx.post(f"{server}/api/v1/system/import-data", content=data, timeout=1800, verify=system_context(),
                                headers={"X-Import-Proof": proof_for(file, settings.secret_key)})
    if answer.status_code != 200:
        raise SystemExit(f"Nothing was copied ({answer.status_code}): {answer.text[:500]}")
    result = answer.json()["data"]
    for name, count in result["rows"].items():
        print(f"{name:20} {count}")
    print(f"{'files':20} {result['files']}\nDone: sign in at {server} as you do here.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
