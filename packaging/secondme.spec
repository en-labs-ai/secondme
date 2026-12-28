"""PyInstaller recipe of the packaged app, for the system it runs on:  pyinstaller packaging/secondme.spec

Result: dist/SecondMe with
  SecondMe             the app: window, background server, MCP server, hooks and code runner (see launcher.py)
  secondme-client.exe  Windows: the command line client (a windowed program can't use the terminal there)
"""

import importlib.util
import os
import pkgutil
import sys
from pathlib import Path

from PyInstaller.utils.hooks import collect_submodules

ROOT = Path(SPECPATH).parent
PACKAGE = ROOT / "src" / "secondme"
ICON = str(ROOT / "packaging" / "assets" / "secondme.ico")

# Routes and CQRS handlers are found at runtime by scanning packages, so PyInstaller must be told about every module.
modules = ["mcp.client.stdio", "mcp.client.streamable_http", "httpx2", "anthropic", "openai"]
for package in ("secondme", "corewishlib", "uvicorn", "truststore"):
    modules += collect_submodules(package)

# The brain writes Python code and runs it: ship the whole standard library and the data libraries, not only what we import.
for name in sys.stdlib_module_names - {"_tkinter", "antigravity", "ensurepip", "idlelib", "lib2to3", "this", "tkinter",
                                       "turtle", "turtledemo", "venv"}:
    found = importlib.util.find_spec(name)
    if found:  # some modules exist only on other systems
        modules.append(name)
        modules += [m.name for m in pkgutil.walk_packages(found.submodule_search_locations or [], f"{name}.")]
for package in ("numpy", "pandas", "matplotlib", "mpl_toolkits", "PIL", "dateutil", "openpyxl", "docx", "pypdf"):
    modules += collect_submodules(package, filter=lambda name: ".tests" not in name)

data = [
    (str(PACKAGE / "web" / "static"), "secondme/web/static"),
    # Alembic loads migrations from files, so they ship as data (not as compiled modules).
    (str(PACKAGE / "infrastructure" / "database" / "migrations"), "secondme/infrastructure/database/migrations"),
]
if os.environ.get("SHARED_SERVER"):  # the company server this app opens and connects to by itself
    server_file = Path(workpath) / "shared_server.txt"
    server_file.parent.mkdir(parents=True, exist_ok=True)
    server_file.write_text(os.environ["SHARED_SERVER"], encoding="utf-8")
    data.append((str(server_file), "secondme"))
excluded = ["pytest", "tkinter"]
if sys.platform == "linux":
    # The window uses the system's GTK and WebKit: bundled copies break on other versions of Ubuntu.
    # Only their Python binding (gi) is shipped, as plain files, so that PyInstaller doesn't add those libraries.
    data.append((importlib.util.find_spec("gi").submodule_search_locations[0], "gi"))
    excluded.append("gi")

analysis = Analysis([str(ROOT / "packaging" / "launcher.py")], pathex=[str(ROOT / "src")], datas=data,
                    hiddenimports=modules, excludes=excluded)
if sys.platform == "linux":
    analysis.exclude_system_libraries()

library = PYZ(analysis.pure)
utf8 = [("X utf8", None, "OPTION")]  # UTF-8 everywhere, whatever the system's language is
programs = [EXE(library, analysis.scripts, utf8, exclude_binaries=True, name="SecondMe", icon=ICON, console=False)]
if sys.platform == "win32":
    programs.append(EXE(library, analysis.scripts, utf8, exclude_binaries=True, name="secondme-client", icon=ICON, console=True))
folder = COLLECT(*programs, analysis.binaries, analysis.datas, name="SecondMe")
if sys.platform == "darwin":
    BUNDLE(folder, name="SecondMe.app", icon=ICON, bundle_identifier="com.secondme.app")
