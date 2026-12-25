// Finding SecondMe, signing in to it, and talking to it.
//
// Server: the setting -> SECONDME_SERVER -> where the person signed in here -> ~/.secondme/client.json
// (`secondme-client login`) -> ~/.secondme/app.json (the SecondMe app on this computer writes it) -> port 8765.

const vscode = require("vscode");
const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_SERVER = "http://127.0.0.1:8765";
const FOUND_FOR = 60000; // ms a found server is used before it is looked for again

function homeFile(name) {
  const home = process.env.SECONDME_HOME || path.join(os.homedir(), ".secondme");
  try {
    return JSON.parse(fs.readFileSync(path.join(home, name), "utf8")) || {};
  } catch {
    return {};
  }
}

const clean = (url) => String(url || "").trim().replace(/\/+$/, "");

function isLocal(url) {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

async function getJson(url, { timeout = 5000, ...options } = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

const isSecondMe = (url) => getJson(`${url}/health`, { timeout: 1500 }).then(({ body }) => body.service === "SecondMe", () => false);

class Connection {
  constructor(context) {
    this.context = context;
    this.found = null; // { wanted, server, time }
    this.changed = new vscode.EventEmitter(); // signed in or out
  }

  // The sign-in made in VS Code: { server, token, id, email }.
  async login() {
    try {
      return JSON.parse(await this.context.secrets.get("secondme.login")) || {};
    } catch {
      return {};
    }
  }

  async get() {
    const settings = vscode.workspace.getConfiguration("secondme");
    const [login, file] = [await this.login(), homeFile("client.json")];
    const wanted = clean(settings.get("server") || process.env.SECONDME_SERVER || login.server || file.server || homeFile("app.json").url || DEFAULT_SERVER);
    const server = await this.reach(wanted);
    // The sign-in's token only goes to the server it was made for.
    const own = login.token && (login.server === wanted || (isLocal(login.server) && isLocal(wanted))) ? login.token : "";
    const token = (await this.context.secrets.get("secondme.token")) || process.env.SECONDME_TOKEN || own || file.token || "";
    const workspace = settings.get("workspace") || process.env.SECONDME_WORKSPACE || file.workspace || "";
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (workspace) headers["X-Workspace"] = workspace;
    return { server, api: `${server}/api/v1`, headers, hasToken: Boolean(token) };
  }

  // SecondMe on this computer can move to another port when its own is taken: app.json says where it is now.
  async reach(wanted) {
    const app = clean(homeFile("app.json").url);
    if (!isLocal(wanted) || !isLocal(app) || app === wanted) return wanted;
    if (this.found && this.found.wanted === wanted && Date.now() - this.found.time < FOUND_FOR) return this.found.server;
    const server = !(await isSecondMe(wanted)) && (await isSecondMe(app)) ? app : wanted;
    this.found = { wanted, server, time: Date.now() };
    return server;
  }

  // What the chat needs to know before it can start: { state: "ok" | "offline" | "setup" | "signin", server, canStart, email }.
  async check() {
    const conn = await this.get();
    const about = { server: conn.server, canStart: isLocal(conn.server) && this.startCommand() !== null };
    try {
      const { body } = await getJson(`${conn.server}/api/v1/auth/status`);
      if (!body.data) throw new Error("not SecondMe");
      if (!body.data.has_users) return { ...about, state: "setup" };
      if (!conn.hasToken) return { ...about, state: "signin" };
      const me = await getJson(`${conn.api}/auth/me`, { headers: conn.headers });
      if (me.status === 401) return { ...about, state: "signin", expired: true };
      return { ...about, state: "ok", email: me.body.data?.user?.email || "" };
    } catch {
      this.found = null;
      return { ...about, state: "offline" };
    }
  }

  // Signs in with e-mail and password once and keeps an access token for this computer (never the password).
  async signIn(server, email, password) {
    server = clean(server);
    if (!/^https?:\/\/[^/\s]+/.test(server)) throw new Error("The address must look like https://secondme.company.com");
    if (server.startsWith("http:") && !isLocal(server)) {
      const go = await vscode.window.showWarningMessage(`${server} is not encrypted`,
        { modal: true, detail: "Your password would go over the network as readable text. Use an https address if there is one." }, "Sign in anyway");
      if (!go) throw new Error("Not signed in");
    }
    const post = (url, body, headers = {}) => getJson(`${server}/api/v1${url}`, {
      method: "POST", timeout: 15000, body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers },
    });
    const session = await post("/auth/login", { email, password }).catch(() => { throw new Error(`Can't reach SecondMe at ${server}`); });
    if (!session.body.data?.token) throw new Error(session.body.detail || session.body.message || `SecondMe answered ${session.status}`);
    const made = await post("/auth/tokens", { name: `VS Code · ${os.hostname()}` }, { Authorization: `Bearer ${session.body.data.token}` });
    if (!made.body.data?.token) throw new Error(made.body.detail || `SecondMe gave no access token (${made.status})`);
    await this.context.secrets.store("secondme.login", JSON.stringify({ server, token: made.body.data.token, id: made.body.data.id, email }));
    await this.context.secrets.delete("secondme.token"); // an older one would win
    this.found = null;
    this.changed.fire();
  }

  async signOut() {
    const { server, token, id } = await this.login();
    if (id) await getJson(`${server}/api/v1/auth/tokens/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    await this.context.secrets.delete("secondme.login");
    await this.context.secrets.delete("secondme.token");
    this.changed.fire();
    if (homeFile("client.json").token) {
      vscode.window.showInformationMessage("Signed out here. SecondMe is still signed in on this computer through ~/.secondme/client.json (secondme-client login).");
    }
  }

  async setToken() {
    const token = await vscode.window.showInputBox({
      prompt: "SecondMe access token (create one in SecondMe > Account > Access tokens)", password: true, ignoreFocusOut: true,
    });
    if (token === undefined) return;
    if (token.trim()) await this.context.secrets.store("secondme.token", token.trim());
    else await this.context.secrets.delete("secondme.token");
    this.changed.fire();
  }

  // ---- the SecondMe app on this computer ----

  startCommand() {
    const { command } = homeFile("app.json"); // e.g. ["…/pythonw.exe", "-m", "secondme.desktop", "--background"]
    return Array.isArray(command) && command.length && fs.existsSync(command[0]) ? command.map(String) : null;
  }

  async start() {
    const command = this.startCommand();
    if (!command) throw new Error("SecondMe was not found on this computer: start it yourself once");
    cp.spawn(command[0], command.slice(1), { detached: true, stdio: "ignore", windowsHide: true, cwd: os.homedir() })
      .on("error", () => {}).unref();
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setTimeout(resolve, 750));
      this.found = null;
      if ((await this.check()).state !== "offline") return;
    }
    throw new Error("SecondMe did not start: see the logs in ~/.secondme/logs");
  }
}

async function problem(response, conn) {
  if (response.status === 401) return "You are signed out of SecondMe: sign in again.";
  try {
    const body = await response.json();
    return body.message || body.detail || `SecondMe answered ${response.status}`;
  } catch {
    return `SecondMe at ${conn.server} answered ${response.status}`;
  }
}

// Server-sent events: "data: {json}" blocks separated by a blank line.
async function readEvents(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      for (const line of block.split("\n")) {
        if (line.startsWith("data: ")) onEvent(JSON.parse(line.slice(6)));
      }
    }
  }
}

module.exports = { Connection, problem, readEvents };
