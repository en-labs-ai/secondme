// Tests the chat's page (media/) in a real browser, without VS Code: node integration/panel.js
// BROWSER_PATH: Edge or Chrome, when it isn't in its usual place. SHOTS: a folder for pictures of the page.

const cp = require("child_process");
const fs = require("fs");
const http = require("http");
const Module = require("module");
const os = require("os");
const path = require("path");

const load = Module._load;
Module._load = (name, ...rest) => (name === "vscode" ? {} : load(name, ...rest)); // host/page.js needs it only for the real page
const { body } = require("../host/page");

const browser = [process.env.BROWSER_PATH, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && fs.existsSync(p));
if (!browser) throw new Error("No browser found: set BROWSER_PATH");

const root = path.dirname(__dirname);
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const DARK = {
  foreground: "#cccccc", descriptionForeground: "#9d9d9d", "input-background": "#313131", "input-foreground": "#cccccc", "input-border": "#3c3c3c",
  "input-placeholderForeground": "#989898", focusBorder: "#0078d4", "button-background": "#0078d4", "button-foreground": "#ffffff", "button-hoverBackground": "#026ec1",
  "button-secondaryBackground": "#313131", "button-secondaryForeground": "#cccccc", "textLink-foreground": "#4daafc", "panel-border": "#2b2b2b",
  "textCodeBlock-background": "#2b2b2b", "menu-background": "#1f1f1f", "menu-border": "#454545", "list-activeSelectionBackground": "#04395e",
  "list-activeSelectionForeground": "#ffffff", "list-hoverBackground": "#2a2d2e", errorForeground: "#f85149", page: "#181818",
};
const LIGHT = {
  foreground: "#3b3b3b", descriptionForeground: "#6b6b6b", "input-background": "#ffffff", "input-foreground": "#3b3b3b", "input-border": "#cecece",
  "input-placeholderForeground": "#767676", focusBorder: "#005fb8", "button-background": "#005fb8", "button-foreground": "#ffffff", "button-hoverBackground": "#0258a8",
  "button-secondaryBackground": "#e5e5e5", "button-secondaryForeground": "#3b3b3b", "textLink-foreground": "#005fb8", "panel-border": "#e5e5e5",
  "textCodeBlock-background": "#ececec", "menu-background": "#ffffff", "menu-border": "#cecece", "list-activeSelectionBackground": "#e8e8e8",
  "list-activeSelectionForeground": "#000000", "list-hoverBackground": "#f2f2f2", errorForeground: "#c72e0f", "debugTokenExpression-string": "#a31515",
  "debugTokenExpression-number": "#098658", "debugTokenExpression-name": "#9b46b0", page: "#f8f8f8",
};

function html(theme, script) {
  const colours = Object.entries({ "font-family": "Segoe UI, sans-serif", "font-size": "13px", "editor-font-family": "Consolas, monospace", "editor-font-size": "13px", ...theme });
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>:root{${colours.map(([k, v]) => `--vscode-${k}:${v}`).join(";")}} html{background:${theme.page}}</style>
<style>${read("media/chat.css")}</style></head><body>${body("/media/logo.svg")}
<script>const posted=[]; let state; window.acquireVsCodeApi=()=>({postMessage:(m)=>posted.push(m),getState:()=>state,setState:(s)=>{state=s;}});</script>
<script>${read("media/markdown.js")}</script><script>${read("media/chat.js")}</script><script>${read("integration/panel_test.js")};${script}</script></body></html>`;
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "secondme-panel-"));
let reported;
const report = new Promise((resolve) => { reported = resolve; });
const server = http.createServer(async (req, res) => {
  if (req.url === "/report") {
    let text = "";
    for await (const chunk of req) text += chunk;
    res.end();
    return reported(text);
  }
  if (req.url === "/media/logo.svg") return res.writeHead(200, { "Content-Type": "image/svg+xml" }).end(read("media/logo.svg"));
  const [, scene, theme, width] = req.url.split("/");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (width) return res.end(`<body style="margin:0;background:#777"><iframe src="/${scene}/${theme}" style="border:0;width:${width}px;height:100vh"></iframe>`); // a window can't be this narrow
  return res.end(html(theme === "light" ? LIGHT : DARK, scene === "test" ? "runTests()" : `scenes[${JSON.stringify(scene)}]()`));
});

function open(name, args) {
  cp.spawn(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--hide-scrollbars", `--user-data-dir=${path.join(profile, name)}`, ...args], { stdio: "ignore" });
}

async function shoot(scene, theme, width, url) { // the browser's first process may end before the picture is there
  const file = path.join(process.env.SHOTS, `${scene}-${theme}-${width}.png`);
  fs.rmSync(file, { force: true });
  open(`${scene}-${theme}-${width}`, [`--window-size=${Math.max(width, 520)},860`, "--virtual-time-budget=3000", `--screenshot=${file}`, url]);
  for (let i = 0; i < 80 && !fs.existsSync(file); i++) await new Promise((resolve) => setTimeout(resolve, 250));
}

server.listen(0, "127.0.0.1", async () => {
  const at = `http://127.0.0.1:${server.address().port}`;
  const late = setTimeout(() => reported("FAIL the page never reported: a script error at its start?"), 30000);
  open("test", ["--window-size=460,900", "--remote-debugging-port=0", `${at}/test`]);
  const text = await report;
  clearTimeout(late);
  console.log(text);
  if (process.env.SHOTS) {
    const pictures = [["welcome", "dark", 460], ["work", "dark", 460], ["work", "light", 460], ["ask", "dark", 460], ["question", "light", 460], ["signin", "dark", 400], ["narrow", "dark", 330], ["work", "dark", 1000]];
    await Promise.all(pictures.map(([scene, theme, width]) => shoot(scene, theme, width, `${at}/${scene}/${theme}/${width}`)));
  }
  server.closeAllConnections();
  server.close();
  process.exitCode = /^FAIL/m.test(text) ? 1 : 0;
  if (process.platform === "win32") cp.execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${path.basename(profile)}*' -and $_.Name -match 'msedge|chrome' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`, { stdio: "ignore" });
  else cp.execSync(`pkill -f ${path.basename(profile)} || true`);
  setTimeout(() => { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); process.exit(); }, 1000);
});
