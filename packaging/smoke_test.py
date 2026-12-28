"""Check a packaged SecondMe the way people use it: code runner, server, UI, MCP server, hooks and the window.

    python packaging/smoke_test.py dist/SecondMe/SecondMe.exe
    xvfb-run python3 packaging/smoke_test.py /opt/secondme/SecondMe

It uses its own data folder and port, so a SecondMe that is already running is not touched.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

PORT = 8799
URL = f"http://127.0.0.1:{PORT}"
CODE = """
import calendar, sqlite3, statistics, sys, zoneinfo
import matplotlib.pyplot as plt
import pandas as pd
table = pd.DataFrame({"month": ["Oca", "Şub"], "sales": [3, 5]})
table.to_excel("sales.xlsx", index=False)
table.plot(x="month", y="sales")
plt.savefig("sales.png")
plt.savefig("sales.pdf")
print("rows", len(pd.read_excel("sales.xlsx")), "ğüşiöç", zoneinfo.ZoneInfo("Europe/Istanbul"), sys.argv[1:])
"""


def get(path: str, token: str = "", body: dict | None = None):
    request = urllib.request.Request(URL + path, json.dumps(body).encode() if body is not None else None)
    request.add_header("Content-Type", "application/json")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read().decode("utf-8")


def main() -> int:
    program = str(Path(sys.argv[1]).resolve())
    home = Path(tempfile.mkdtemp(prefix="secondme-smoke-"))
    env = {**os.environ, "SECONDME_HOME": str(home), "LOCATION_REFRESH_MINUTES": "0", "SECONDME_NO_TRAY": "1",
           "SHARED_SERVER": ""}  # its own data, not the company server it was built for

    def run(*args: str, stdin: str = "", **more):
        return subprocess.run([program, *args], input=stdin.encode(), capture_output=True, timeout=180, cwd=home,
                              env={**env, **more})

    # The code runner: data libraries, charts and text that isn't English.
    script = home / "script.py"
    script.write_text(CODE, encoding="utf-8")
    done = run("-I", "-X", "utf8", str(script), "one")
    output = done.stdout.decode("utf-8")
    assert "rows 2 ğüşiöç Europe/Istanbul ['one']" in output, output + done.stderr.decode("utf-8", "replace")
    assert (home / "sales.png").stat().st_size > 5000 and (home / "sales.pdf").exists()
    failed = run("-c", "1/0")
    assert failed.returncode == 1 and b"ZeroDivisionError" in failed.stderr, failed
    print("code runner: ok")

    server = subprocess.Popen([program, "--background", "--port", str(PORT)], cwd=home, env=env,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(240):
            try:
                assert json.loads(get("/health"))["service"] == "SecondMe"
                break
            except OSError:
                assert server.poll() is None, f"the server stopped with exit code {server.returncode}"
                time.sleep(0.5)
        assert "SecondMe" in get("/") and "pages.integrations" in get("/static/app.js")
        user = {"email": "smoke@example.com", "password": "smoke-pass-123", "name": "Smoke"}
        session = json.loads(get("/api/v1/auth/register", body=user))["data"]["token"]
        token = json.loads(get("/api/v1/auth/tokens", session, {"name": "smoke"}))["data"]["token"]
        assert "mcp_command" in get("/api/v1/integrations", session)
        print("server and UI: ok")

        # Claude Code and VS Code: the MCP server and the hooks talk to that server.
        client = {"SECONDME_SERVER": URL, "SECONDME_TOKEN": token}
        messages = [
            {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                                         "clientInfo": {"name": "smoke", "version": "1"}}},
            {"method": "notifications/initialized"},
            {"id": 2, "method": "tools/call", "params": {"name": "remember", "arguments": {"content": "Smoke test: ğüş"}}},
        ]
        mcp = subprocess.Popen([program, "-m", "secondme.mcp_server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, cwd=home, env={**env, **client})
        for message in messages:
            mcp.stdin.write(json.dumps({"jsonrpc": "2.0", **message}).encode() + b"\n")
            mcp.stdin.flush()
            if "id" in message:
                answer = json.loads(mcp.stdout.readline())
                assert "result" in answer and not answer["result"].get("isError"), answer
        mcp.stdin.close()
        assert mcp.wait(timeout=30) == 0
        print("MCP server: ok")
        hook = run("-m", "secondme.hooks", "session-start", stdin=json.dumps({"cwd": str(home)}), **client)
        assert hook.returncode == 0 and hook.stdout and not hook.stderr, hook
        print("Claude Code hooks: ok")

        window = subprocess.Popen([program, "--port", str(PORT)], cwd=home, env=env)
        try:
            for _ in range(60):
                if any("GET /static/styles.css" in log.read_text("utf-8") for log in (home / "logs").glob("*.log")):
                    break  # only the window asks for the style sheet
                assert window.poll() is None, f"the window crashed with exit code {window.returncode}"
                time.sleep(1)
            else:
                raise AssertionError("the window did not load the page")
        finally:
            window.kill()
        print("window: ok")
    except Exception:
        for log in (home / "logs").glob("*"):
            print(log.read_text(encoding="utf-8", errors="replace")[-5000:])
        raise
    finally:
        server.kill()
        server.wait()
        shutil.rmtree(home, ignore_errors=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
