"""PyInstaller entry point of the packaged app (SecondMe, and secondme-client.exe on Windows).

The packaged app has no python.exe, so SecondMe also understands Python's own command lines
(-m module, -c code, script.py): Claude Code, VS Code and the brain's code runner start it that way.
"""

import multiprocessing
import os
import runpy
import site
import sys
import traceback
from pathlib import Path


def use_system_libraries() -> None:
    """Linux: programs we start (git, claude, the browser) must load the system's libraries, not our bundled ones."""
    original = os.environ.pop("LD_LIBRARY_PATH_ORIG", "")  # PyInstaller changed LD_LIBRARY_PATH and kept the old one
    if original:
        os.environ["LD_LIBRARY_PATH"] = original
    else:
        os.environ.pop("LD_LIBRARY_PATH", None)


def run_like_python(args: list[str]) -> bool:
    """Run a Python command line. False = it isn't one (it is SecondMe's own)."""
    while args and args[0] in ("-I", "-X"):  # -I and -X utf8 are always on in the packaged app
        args = args[2:] if args[0] == "-X" else args[1:]
    site.setquit()  # exit() and quit() for scripts
    if len(args) >= 2 and args[0] == "-m":
        sys.argv = args[1:]
        runpy.run_module(args[1], run_name="__main__", alter_sys=True)
    elif len(args) >= 2 and args[0] == "-c":
        sys.argv = ["-c", *args[2:]]
        exec(args[1], {"__name__": "__main__"})
    elif args and args[0].endswith(".py"):
        sys.argv = args
        runpy.run_path(args[0], run_name="__main__")
    else:
        return False
    return True


def main() -> int:
    multiprocessing.freeze_support()
    if sys.platform == "linux":
        use_system_libraries()
    if Path(sys.executable).stem == "secondme-client":
        from secondme.client import main as client

        return client()
    try:
        if run_like_python(sys.argv[1:]):
            return 0
    except Exception:  # like python: the error goes to stderr, not to a message box
        traceback.print_exc()
        return 1

    from secondme.infrastructure.services.background import home_dir

    os.chdir(home_dir())  # settings are read from .env in the current folder: never from someone else's project
    from secondme.desktop import main as desktop

    return desktop()


if __name__ == "__main__":
    raise SystemExit(main())
