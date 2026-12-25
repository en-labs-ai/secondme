// Runs integration/index.js in the VS Code installed on this computer, with a throwaway profile and project folder.
// VSCODE_PATH: the VS Code program, when it isn't in its usual place.

const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const usual = {
  win32: [path.join(process.env.LOCALAPPDATA || "", "Programs/Microsoft VS Code/Code.exe"), "C:/Program Files/Microsoft VS Code/Code.exe"],
  darwin: ["/Applications/Visual Studio Code.app/Contents/MacOS/Electron"],
  linux: ["/usr/share/code/code", "/snap/code/current/usr/share/code/code"],
};
const program = [process.env.VSCODE_PATH, ...(usual[process.platform] || [])].find((p) => p && fs.existsSync(p));
if (!program) throw new Error("VS Code not found: set VSCODE_PATH");

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "secondme-vscode-")));
const project = path.join(home, "project");
const report = path.join(home, "report.txt");
fs.mkdirSync(project);
const env = { ...process.env, SECONDME_TEST_REPORT: report, SECONDME_HOME: home };
for (const name of Object.keys(env)) if (name.startsWith("VSCODE_") || name === "ELECTRON_RUN_AS_NODE") delete env[name]; // started from a VS Code terminal
const child = cp.spawn(program, [project, `--extensionDevelopmentPath=${path.dirname(__dirname)}`, `--extensionTestsPath=${path.join(__dirname, "index.js")}`,
  `--user-data-dir=${path.join(home, "profile")}`, `--extensions-dir=${path.join(home, "extensions")}`,
  "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--disable-updates", "--disable-telemetry"], { env, stdio: "ignore" });
const timer = setTimeout(() => child.kill(), 120000);
child.on("exit", (code) => {
  clearTimeout(timer);
  console.log(fs.existsSync(report) ? fs.readFileSync(report, "utf8") : `No report (VS Code ended with ${code})`);
  setTimeout(() => { // on Windows its files stay locked for a moment
    try {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      console.log(`Could not remove ${home}`);
    }
    process.exit(code || 0);
  }, 3000);
});
