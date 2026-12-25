"""The packaged app runs Python's own command lines itself (packaging/launcher.py): that is how it starts its code
runner, the MCP server and the Claude Code hooks without a Python install."""

import subprocess
import sys
from pathlib import Path

LAUNCHER = str(Path(__file__).resolve().parent.parent / "packaging" / "launcher.py")


def launch(*args):
    done = subprocess.run([sys.executable, "-X", "utf8", LAUNCHER, *args], capture_output=True, text=True, encoding="utf-8",
                          timeout=60)
    return done.returncode, done.stdout, done.stderr


def test_runs_code_and_modules():
    assert launch("-c", "import sys; print('ğ', sys.argv)", "x") == (0, "ğ ['-c', 'x']\n", "")
    code, out, _ = launch("-m", "json.tool", "--help")
    assert code == 0 and "json.tool" in out


def test_runs_a_script_like_the_code_runner(tmp_path):
    script = tmp_path / "run_1.py"
    script.write_text("import sys\nprint(__name__, sys.argv[1:])\nexit(3)", encoding="utf-8")
    assert launch("-I", "-X", "utf8", str(script), "args.json") == (3, "__main__ ['args.json']\n", "")


def test_a_failing_script_prints_the_error_and_exits_with_1():
    code, _, error = launch("-c", "1/0")
    assert code == 1 and "ZeroDivisionError" in error
