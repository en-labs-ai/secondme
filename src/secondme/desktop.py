"""SecondMe desktop launcher.

Starts the FastAPI server on 127.0.0.1 in a background thread and shows the
UI in a native window (pywebview: WebView2 on Windows, WebKit on macOS,
GTK/Qt on Linux). Falls back to your default browser when no native
webview is available.

    secondme               # native window (starts the background server if it isn't running)
    secondme --browser     # open in the default browser instead
    secondme --background  # background server only, no window/console (start at login, MCP, hooks)
    secondme --headless    # server in this console (Ctrl+C to stop)
    secondme --port 9000

The window does not own the server: closing it leaves SecondMe running in the background, so
Claude Code, VS Code and other assistants keep their memory. Stop it in Settings > Background.
"""

from __future__ import annotations

import argparse
import html
import json
import os
import platform
import queue
import sys
import threading
import time
import webbrowser
from pathlib import Path
from urllib.parse import urlparse

BRAND = Path(__file__).parent / "web" / "static" / "brand"
APP_ICON = BRAND / "app.ico"  # Windows
# The window's icon. Windows only takes an .ico (it crashes on a PNG). GTK can't read our .ico and skips icons of
# 512 x 512 or more, so Linux gets a small PNG.
WINDOW_ICON = APP_ICON if sys.platform == "win32" else BRAND / "apple-touch-icon.png"


def _windows_app_id() -> None:
    """Windows: SecondMe is its own app in the taskbar (its own icon and group), not python.exe."""
    if sys.platform == "win32":
        try:
            import ctypes

            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("SecondMe.Desktop")
        except Exception:
            pass


def _windows_window_icon(title: str) -> None:
    """Windows: put SecondMe's icon on its window (title bar and taskbar); pywebview uses python.exe's."""
    if sys.platform != "win32" or not APP_ICON.exists():
        return
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        user32.FindWindowW.restype = wintypes.HWND
        user32.LoadImageW.restype = wintypes.HANDLE
        user32.LoadImageW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT, ctypes.c_int, ctypes.c_int,
                                      wintypes.UINT]
        user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        hwnd = user32.FindWindowW(None, title)
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if not hwnd or pid.value != os.getpid():  # only our own window
            return
        wm_seticon, image_icon, load_from_file = 0x0080, 1, 0x0010
        for which, metric in ((1, 11), (0, 49)):  # ICON_BIG at SM_CXICON, ICON_SMALL at SM_CXSMICON
            size = user32.GetSystemMetrics(metric)
            icon = user32.LoadImageW(None, str(APP_ICON), image_icon, size, size, load_from_file)
            if icon:
                user32.SendMessageW(hwnd, wm_seticon, which, icon)
    except Exception:
        pass


def _ensure_std_streams() -> None:
    """Windowed (no-console) builds have no stdout/stderr; logging libraries need one."""
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w")  # noqa: SIM115
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w")  # noqa: SIM115


def _is_secondme(port: int) -> bool:
    from secondme.infrastructure.services.background import is_running

    return is_running(f"http://127.0.0.1:{port}")


def _make_server(port: int):
    import uvicorn

    from secondme.api.app import create_app
    from secondme.infrastructure.config.settings import settings
    from secondme.infrastructure.services import background

    settings.PORT = port  # everything that names this server's address reads it from here
    server = uvicorn.Server(uvicorn.Config(create_app(), host="127.0.0.1", port=port, log_config=None, log_level="warning"))
    background.write_app(port)
    return server


def _start_server(port: int):
    server = _make_server(port)
    thread = threading.Thread(target=server.run, name="secondme-server", daemon=True)
    thread.start()
    deadline = time.time() + 30
    while time.time() < deadline:
        if _is_secondme(port):
            return server, thread
        if not thread.is_alive():
            break
        time.sleep(0.15)
    raise RuntimeError("SecondMe server did not start — see the logs in ~/.secondme/logs")


def _run_background(port: int, with_tray: bool = True) -> int:
    """Foreground uvicorn with no UI: the process IS the background service."""
    from secondme.infrastructure.services import background

    lock = background.acquire_instance_lock()
    if lock is None or _is_secondme(port):
        return 0  # another background server is starting or running: single instance
    if not background.port_free(port):
        port = background.find_port(port)
    server = _make_server(port)

    def stop() -> None:
        server.should_exit = True

    background.STOP_SERVER = stop
    background.write_pid()
    try:
        from secondme import tray

        if not (with_tray and tray.run(server, port)):  # tray icon when the desktop has one
            server.run()
    finally:
        background.clear_pid()
        lock.close()
    return 0


def _attach_or_start(port: int):
    """Use the running background server, or start one (detached); fall back to an in-process server."""
    from secondme.infrastructure.services import background

    url = f"http://127.0.0.1:{port}"
    if _is_secondme(port):
        background.restart_if_outdated(url)  # an update arrived: don't keep serving old code
        return port, None, None
    try:
        if background.ensure_running(url, wait=30):
            return urlparse(background.where_now(url)).port, None, None
    except OSError as exc:
        print(f"Could not start the background server ({exc}); running inside the window.", file=sys.stderr)
    port = background.find_port(port)
    server, thread = _start_server(port)
    return port, server, thread


def _unreachable_page(url: str) -> str:
    url = html.escape(url)
    return f"""<body style="font:16px system-ui;background:#0d0e12;color:#eee;display:grid;place-content:center;height:90vh">
<h2>Can't reach {url}</h2><p>Your data is on this server. Check your network or VPN, then try again.</p>
<p><a href="{url}/" style="color:#c6f135">Try again</a></p>
<p style="color:#999">To use this computer's own data: right-click SecondMe's tray icon and switch off "Use the shared server".</p>"""


# Runs in the server's page. "" = nothing to do now.
CONNECT_JS = """(async () => {
  const [server, token, connected, name] = %s;
  if (!location.href.startsWith(server + "/")) return "";
  if (document.querySelector("#auth")) {
    if (localStorage.getItem("secondme.signed_out")) return "signed out";
    if (!token) return "";
    const done = await fetch("/api/v1/auth/session", { method: "POST", headers: { Authorization: "Bearer " + token } });
    if (done.ok) location.reload();
    return "tried";
  }
  if (connected || !document.querySelector("#me-link .txt")) return "";
  const made = await fetch("/api/v1/auth/tokens", { method: "POST", body: JSON.stringify({ name }),
    headers: { "Content-Type": "application/json", "X-Requested-With": "secondme" } });
  return made.ok ? { token: (await made.json()).data.token } : "failed";
})()"""


def _keep_connected(window, home: Path) -> None:
    """The shared server's page is open: signing in there once also connects this computer (worker agents, Claude Code,
    VS Code), and a computer that is connected already doesn't have to sign in again."""
    from secondme.infrastructure.services.host_runner import save_connection, saved_token, shared_server

    server, token, sign_in, wait = "", "", True, 1.0
    while True:
        time.sleep(wait)
        wait = 2.0
        try:
            now = shared_server(home)
            if not now or not (window.get_current_url() or "").startswith(f"{now}/"):
                continue
            if now != server:
                server, token, sign_in = now, saved_token(home, now), True
            values = [server, token if sign_in else "", bool(token), f"runner · {platform.node()}"]
            answer = _ask_page(window, CONNECT_JS % json.dumps(values))
            if answer == "tried":
                sign_in = False
            elif answer == "signed out":
                token = ""  # whoever signs in next gets connected
            elif answer == "failed":
                wait = 60
            elif isinstance(answer, dict) and answer.get("token"):
                token = answer["token"]
                save_connection(home, server, token, use_data=True)
        except Exception as exc:  # the page is just changing, or the window closes
            print(f"Not connected yet: {exc}", file=sys.stderr)


def _page_functions(window, home: Path):
    """window.pywebview.api.this_computer(...) for the shared server's Integrations page."""
    def this_computer(action, value, workspace):
        from secondme import this_computer as computer
        from secondme.infrastructure.services.host_runner import shared_server

        server = shared_server(home)
        if not server or not (window.get_current_url() or "").startswith(f"{server}/"):
            raise PermissionError("Only for your SecondMe server's page")
        return computer.run(home, action, value, workspace)

    return this_computer


def _ask_page(window, script: str):
    """Run *script* (a promise) in the page and wait for its answer."""
    answers: queue.Queue = queue.Queue()
    window.evaluate_js(script, answers.put)
    try:
        return answers.get(timeout=30)
    except queue.Empty:
        return ""


def main(argv: list[str] | None = None) -> int:
    _ensure_std_streams()
    from secondme.infrastructure.config.settings import settings
    from secondme.infrastructure.services import background
    from secondme.infrastructure.services.host_runner import shared_server

    parser = argparse.ArgumentParser(prog="secondme", description="SecondMe — your personal AI second brain")
    parser.add_argument("--browser", action="store_true", help="open in the default browser instead of a native window")
    parser.add_argument("--headless", action="store_true", help="run the server in this console (Ctrl+C to stop)")
    parser.add_argument("--background", action="store_true", help="background server only: no window, no console")
    parser.add_argument("--no-tray", action="store_true", help="with --background: no system-tray icon")
    parser.add_argument("--port", type=int, help=f"default: the port it had last, else {settings.PORT} or the next free one")
    args = parser.parse_args(argv)
    wanted = args.port or settings.PORT
    port = background.find_port(wanted, fixed=bool(args.port) or "PORT" in settings.model_fields_set)
    if port != wanted and not args.background and (args.port or not background.app_url()):
        print(f"Port {wanted} is not available: SecondMe is on port {port}.", file=sys.stderr)

    if args.background:
        return _run_background(port, with_tray=not args.no_tray)
    server = thread = None
    if args.headless:
        if not _is_secondme(port):
            server, thread = _start_server(port)
    else:
        port, server, thread = _attach_or_start(port)
    # The local server keeps running for a shared one too: it has the tray icon and runs the worker agents.
    shared = "" if args.headless else shared_server(settings.home_dir)
    url = f"{shared or f'http://127.0.0.1:{port}'}/"
    page = {"html": _unreachable_page(shared)} if shared and not background.is_running(shared, timeout=8) else {"url": url}

    use_browser = args.browser
    if not use_browser and not args.headless:
        try:
            import webview

            _windows_app_id()
            # text_select: pywebview disables text selection by default — users must be able to copy answers
            window = webview.create_window("SecondMe", **page, width=1320, height=860, min_size=(820, 560), text_select=True)
            window.events.shown += lambda: _windows_window_icon("SecondMe")
            window.expose(_page_functions(window, settings.home_dir))
            threading.Thread(target=_keep_connected, args=(window, settings.home_dir), name="secondme-connect", daemon=True).start()
            # Keep the window's browser cache with the rest of SecondMe's data.
            webview.start(private_mode=False, storage_path=str(settings.home_dir / "webview"), icon=str(WINDOW_ICON))
        except Exception as exc:  # no native webview backend on this system
            print(f"Native window unavailable ({exc}); opening the browser instead.", file=sys.stderr)
            use_browser = True

    if use_browser or args.headless:
        if use_browser:
            webbrowser.open(url)
        print(f"SecondMe is running at {url}" + ("  (Ctrl+C to quit)" if thread else "  (background server)"))
        try:
            while thread is not None and thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass

    if server is not None:
        server.should_exit = True
        thread.join(timeout=5)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
