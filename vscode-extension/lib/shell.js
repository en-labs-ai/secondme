// How a command line is started: [program, arguments, options] for child_process.execFile / spawn.

// Windows console programs write in the console's own code page (857 on a Turkish Windows), which turns
// "ığş" into garbage here. So an outer cmd switches the console to UTF-8 and starts the command in a second
// cmd (the first one keeps its old code page). The command travels in a variable that is filled in after the
// outer cmd parsed its line, so its quotes, pipes and % reach the inner cmd untouched.
function shellCommand(command, platform = process.platform, env = process.env) {
  if (platform !== "win32") return ["/bin/sh", ["-c", command], { env }];
  return [env.ComSpec || "cmd.exe", ['/d /v:on /s /c "chcp 65001 >nul & cmd /d /s /c "!SECONDME_COMMAND!""'], {
    windowsHide: true, windowsVerbatimArguments: true,
    env: { ...env, SECONDME_COMMAND: command, PYTHONIOENCODING: env.PYTHONIOENCODING || "utf-8" }, // Python ignores the console
  }];
}

// Told to the model with every message, so it doesn't try "ls" or "grep" in cmd.
function systemLine(platform = process.platform, release = require("os").release()) {
  if (platform === "win32") return `System: Windows (${release}). Commands run in cmd.exe: use its syntax (dir, type, findstr), or powershell -Command "..."`;
  return `System: ${platform === "darwin" ? "macOS" : "Linux"} (${release}). Commands run in /bin/sh`;
}

module.exports = { shellCommand, systemLine };
