// SecondMe Code - the VS Code extension.
//
// The coding agent runs in SecondMe (POST /api/v1/code/chat, server-sent events). When it wants to
// read, search, edit or run something, the server sends an "editor_tool" event; this extension does
// it here in the editor (asking the user first for file changes and commands) and posts the result
// to /api/v1/code/tool-results/{id}. So the code never has to be on the SecondMe server.

const vscode = require("vscode");
const cp = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { inside, isSecret, needsApproval, realRelative } = require("./lib/safety");
const { shellCommand, systemLine } = require("./lib/shell");
const { cut, diffLines, diffStat, rankFiles, replaceOnce, tail } = require("./lib/text");
const { Journal } = require("./lib/undo");

const SKIP = "**/{.git,node_modules,.venv,venv,__pycache__,dist,build,target,out,.idea,.gradle}/**";
const MAX_RESULT = 30000; // characters of one tool result sent back to the model
const RULE_FILES = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"]; // the project's rules for assistants
const MAX_RULES = 16000; // characters of them sent with a message
const MAX_UNDO = 20; // messages whose changes can still be undone

function activate(context) {
  const proposals = new Proposals();
  const output = vscode.window.createOutputChannel("SecondMe");
  const chat = new ChatView(context, proposals, output);
  context.subscriptions.push(
    output,
    vscode.window.registerWebviewViewProvider("secondme.chat", chat, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.registerTextDocumentContentProvider("secondme-proposed", proposals),
    vscode.commands.registerCommand("secondme.openChat", () => vscode.commands.executeCommand("secondme.chat.focus")), // editor title bar button
    vscode.commands.registerCommand("secondme.newChat", () => chat.newChat()),
    vscode.commands.registerCommand("secondme.history", () => chat.showHistory()),
    // Close (X) button in the chat title bar: hides whichever side bar / panel the chat sits in.
    vscode.commands.registerCommand("secondme.closeChatSidebar", () => vscode.commands.executeCommand("workbench.action.closeSidebar")),
    vscode.commands.registerCommand("secondme.closeChatAuxiliaryBar", () => vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar")),
    vscode.commands.registerCommand("secondme.closeChatPanel", () => vscode.commands.executeCommand("workbench.action.closePanel")),
    vscode.commands.registerCommand("secondme.setToken", () => setToken(context)),
    vscode.commands.registerCommand("secondme.askAboutSelection", () => chat.askAboutSelection()),
    vscode.commands.registerCommand("secondme.allowedCommands", () => chat.showAllowedCommands()),
  );
  return context.extensionMode === vscode.ExtensionMode.Test ? { chat } : undefined; // for integration/index.js
}

function deactivate() {}

// ---------------------------------------------------------------------------
// Connection: settings -> env -> ~/.secondme/client.json (written by `secondme-client login`)
// ---------------------------------------------------------------------------

function clientFile() {
  const home = process.env.SECONDME_HOME || path.join(os.homedir(), ".secondme");
  try {
    return JSON.parse(fs.readFileSync(path.join(home, "client.json"), "utf8"));
  } catch {
    return {};
  }
}

async function connection(context) {
  const settings = vscode.workspace.getConfiguration("secondme");
  const file = clientFile();
  const server = (settings.get("server") || process.env.SECONDME_SERVER || file.server || "http://127.0.0.1:8765").replace(/\/+$/, "");
  const token = (await context.secrets.get("secondme.token")) || process.env.SECONDME_TOKEN || file.token || "";
  const workspace = settings.get("workspace") || process.env.SECONDME_WORKSPACE || file.workspace || "";
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (workspace) headers["X-Workspace"] = workspace;
  return { server, api: `${server}/api/v1`, headers, hasToken: Boolean(token) };
}

async function setToken(context) {
  const token = await vscode.window.showInputBox({
    prompt: "SecondMe access token (create one in SecondMe > Account > Access tokens)",
    password: true,
    ignoreFocusOut: true,
  });
  if (token === undefined) return;
  if (token.trim()) await context.secrets.store("secondme.token", token.trim());
  else await context.secrets.delete("secondme.token");
  vscode.window.showInformationMessage(token.trim() ? "SecondMe token saved." : "SecondMe token removed.");
}

async function problem(response, conn) {
  if (response.status === 401) {
    return "SecondMe needs an access token: create one in SecondMe > Account > Access tokens, then run “SecondMe: Set Access Token”.";
  }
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

// ---------------------------------------------------------------------------
// The chat panel
// ---------------------------------------------------------------------------

class ChatView {
  constructor(context, proposals, output) {
    this.context = context;
    this.proposals = proposals;
    this.output = output;
    this.view = null;
    this.conversationId = null;
    this.run = null; // the running request: { controller, tools }
    this.decisions = new Map(); // approval id -> resolve
    this.seq = 0;
    this.running = {}; // server tool name -> ids of its steps still running
    this.jobs = new Map(); // background commands: id -> { command, child, output, done, code, waiters }
    this.joining = []; // messages sent while working, on their way into the running task: { seq, id, text, images }
    this.waiting = []; // messages sent while working that the server couldn't take: sent next
    this.journals = new Map(); // task id -> its file changes, to undo them
    this.undone = []; // files put back since the last message: the model is told
    this.rulesShown = null; // the chat that was told which rule files are used
    this.fileList = null; // the project's files for "@": { time, files }
    // ask: confirm edits + commands · acceptEdits: confirm commands · auto: confirm nothing · plan: look, then propose
    this.mode = context.globalState.get("secondme.mode", "ask");
    this.effort = context.globalState.get("secondme.effort", ""); // "" = the model's default reasoning
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((message) => this.onMessage(message));
  }

  post(message) {
    if (this.view) this.view.webview.postMessage(message);
  }

  async onMessage(message) {
    if (message.type === "ready") {
      this.post({ type: "settings", mode: this.mode, effort: this.effort });
      const conn = await connection(this.context);
      if (!conn.hasToken) {
        this.post({ type: "notice", text: "No access token yet: create one in SecondMe > Account > Access tokens, then run “SecondMe: Set Access Token”." });
      }
    } else if (message.type === "send") {
      this.send(message.text, message.images || [], message.mode);
    } else if (message.type === "mode") {
      this.mode = message.mode;
      this.context.globalState.update("secondme.mode", message.mode);
    } else if (message.type === "effort") {
      this.effort = message.effort;
      this.context.globalState.update("secondme.effort", message.effort);
    } else if (message.type === "stop") {
      this.stop();
    } else if (message.type === "stopJob") {
      try { this.stopJob(message.id); } catch { /* already gone */ }
    } else if (message.type === "decide") {
      const resolve = this.decisions.get(message.id);
      if (resolve) {
        this.decisions.delete(message.id);
        resolve({ ok: message.ok, note: message.note || "", always: Boolean(message.always) });
      }
    } else if (message.type === "undo") {
      this.undo(message.id);
    } else if (message.type === "open") {
      this.openFile(message.path, message.line);
    } else if (message.type === "files") {
      this.suggestFiles(message.query);
    }
  }

  newChat() {
    this.stop(true);
    this.undone = [];
    this.conversationId = null;
    this.post({ type: "clear" });
  }

  // ---- session history: the saved chats, opened again and continued ----

  async showHistory() {
    const conn = await connection(this.context);
    let chats;
    try {
      const response = await fetch(`${conn.api}/code/conversations`, { headers: conn.headers });
      if (!response.ok) throw new Error(await problem(response, conn));
      chats = (await response.json()).data;
    } catch (error) {
      vscode.window.showErrorMessage(`SecondMe: can't load the chat history: ${error.message === "fetch failed" ? `is SecondMe running at ${conn.server}?` : error.message}`);
      return;
    }
    const trash = { iconPath: new vscode.ThemeIcon("trash"), tooltip: "Delete this chat" };
    const pick = vscode.window.createQuickPick();
    pick.placeholder = chats.length ? "Open a past chat" : "No saved chats yet";
    pick.matchOnDescription = true;
    pick.items = chats.map((c) => ({
      label: c.title || "Chat", id: c.id, buttons: [trash],
      description: [c.project, ago(c.updated_at)].filter(Boolean).join(" · "),
      picked: c.id === this.conversationId,
    }));
    pick.onDidTriggerItemButton(async ({ item }) => {
      const response = await fetch(`${conn.api}/code/conversations/${item.id}`, { method: "DELETE", headers: conn.headers });
      if (!response.ok) return vscode.window.showErrorMessage(`SecondMe: ${await problem(response, conn)}`);
      pick.items = pick.items.filter((i) => i.id !== item.id);
      if (item.id === this.conversationId) this.newChat();
    });
    pick.onDidAccept(() => {
      const [item] = pick.selectedItems;
      pick.hide();
      if (item) this.openChat(item.id);
    });
    pick.onDidHide(() => pick.dispose());
    pick.show();
  }

  async openChat(id) {
    const conn = await connection(this.context);
    let chat;
    try {
      const response = await fetch(`${conn.api}/code/conversations/${id}`, { headers: conn.headers });
      if (!response.ok) throw new Error(await problem(response, conn));
      chat = (await response.json()).data;
    } catch (error) {
      vscode.window.showErrorMessage(`SecondMe: can't open the chat: ${error.message}`);
      return;
    }
    await vscode.commands.executeCommand("secondme.chat.focus");
    this.stop(true);
    this.undone = [];
    this.post({ type: "clear" });
    for (const item of chat.items) {
      if (item.type === "step") {
        const args = item.arguments || {};
        const label = SERVER_LABELS[item.tool] ? `${SERVER_LABELS[item.tool]} ${args.query || args.url || ""}`.trim() : toolLabel(item.tool, args);
        this.post({ type: "step", id: `h${++this.seq}`, label, state: item.state, detail: item.detail });
      } else {
        this.post(item);
      }
    }
    this.conversationId = chat.id; // the next message continues this chat
    this.post({ type: "tokens", tokens: chat.context_tokens });
    this.post({ type: "notice", text: `Opened “${chat.title}”: write to continue it.` });
  }

  async askAboutSelection() {
    await vscode.commands.executeCommand("secondme.chat.focus");
    this.post({ type: "prefill", text: "Explain the selected code" });
  }

  // quiet: another chat opens, so nothing more is said about this one
  stop(quiet = false) {
    const dropped = [...this.joining.splice(0), ...this.waiting.splice(0)]; // never sent, also not to the next chat
    if (dropped.length) this.post({ type: "dropped", ids: dropped.map((m) => m.id) });
    if (!this.run) return;
    this.run.quiet = quiet;
    this.run.controller.abort(); // the server sees the closed stream and stops working
    this.dropDecisions();
    this.run = null;
    this.post({ type: "status", running: false });
  }

  // Open questions of a task that ended: answered with "no".
  dropDecisions() {
    for (const resolve of this.decisions.values()) resolve({ ok: false, note: "" });
    this.decisions.clear();
  }

  // id: the message is already in the chat (it was waiting for the task before it)
  async send(text, images, mode, id) {
    if (!text.trim()) return;
    if (text.trim() === "/compact") return this.compact();
    if (text.trim() === "/clear") return this.newChat();
    if (text.trim() === "/history") return this.showHistory();
    if (this.run) return this.addToRunning(text, images || []);
    const conn = await connection(this.context);
    this.conversationId = this.conversationId || crypto.randomUUID(); // known before the first answer: new messages can join
    // mode: a one-off mode ("Yes, go ahead" after a plan) or the picked one
    // secrets: secret files the person let it read in this task
    const run = {
      id: `r${++this.seq}`, controller: new AbortController(), tools: Promise.resolve(), mode: mode || this.mode,
      secrets: new Set(), journal: new Journal(),
    };
    this.running = {};
    this.run = run;
    this.post(id ? { type: "sent", id } : { type: "user", text, images });
    this.post({ type: "status", running: true });
    const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    const rules = folder ? await projectRules(folder.uri) : { names: [], text: "" };
    if (rules.names.length && this.rulesShown !== this.conversationId) {
      this.rulesShown = this.conversationId;
      this.post({ type: "notice", text: `Following the project's rules in ${rules.names.join(", ")}.` });
    }
    const undone = this.undone.splice(0);
    const context = [undone.length ? `The user undid your earlier changes to these files, their old content is back: ${undone.join(", ")}` : "",
      editorContext()].filter(Boolean).join("\n\n");
    const body = {
      message: text, conversation_id: this.conversationId, project: folder ? folder.uri.fsPath : "", context, rules: rules.text,
      mode: run.mode, effort: this.effort, images,
    };
    try {
      const response = await fetch(`${conn.api}/code/chat`, {
        method: "POST", headers: conn.headers, body: JSON.stringify(body), signal: run.controller.signal,
      });
      if (!response.ok) throw new Error(await problem(response, conn));
      await readEvents(response, (event) => this.onEvent(event, run, conn));
    } catch (error) {
      if (run.quiet) return;
      if (error.name === "AbortError") this.post({ type: "notice", text: "Stopped." });
      else if (error.message === "fetch failed") this.post({ type: "error", text: `Can't reach SecondMe at ${conn.server} — is the app running?` });
      else this.post({ type: "error", text: String(error.message || error) });
    } finally {
      run.tools.then(() => this.offerUndo(run)); // also when it was stopped: the last change may just be finishing
      if (this.run === run) {
        this.run = null;
        this.dropDecisions();
        this.post({ type: "status", running: false });
        this.waiting.push(...this.joining.splice(0)); // the task ended before it took them in
        const next = this.waiting.sort((a, b) => a.seq - b.seq).shift(); // came too late to join: it goes now
        if (next) this.send(next.text, next.images, undefined, next.id);
      }
    }
  }

  // ---- undo: put back every file one message changed ----

  offerUndo(run) {
    if (run.quiet || !run.journal.steps.length) return;
    this.journals.set(run.id, run.journal);
    if (this.journals.size > MAX_UNDO) this.journals.delete(this.journals.keys().next().value);
    this.post({ type: "changes", id: run.id, files: names(run.journal.files()) });
  }

  async undo(id) {
    const journal = this.journals.get(id);
    if (!journal) return;
    if (this.run) {
      this.post({ type: "notice", text: "SecondMe is still working. Stop it first, then undo." });
      return;
    }
    this.journals.delete(id);
    const { restored, skipped } = await journal.undo(undoFiles);
    if (!restored.length) this.journals.set(id, journal); // nothing happened: it can be tried again
    this.undone.push(...names(restored));
    this.post({ type: "undone", id, restored: names(restored), skipped: skipped.map((s) => ({ path: names([s.path])[0], reason: s.reason })) });
  }

  // ---- files: links in the answers, "@" suggestions ----

  async openFile(rel, line) {
    const root = projectRoot();
    let uri = null;
    try {
      uri = fileUri(root, rel);
    } catch {
      // outside the project: not opened
    }
    if (uri && !(await exists(uri))) { // the answer may name only the end of the path
      const hits = /[{}[\]*?]/.test(rel) ? [] : await vscode.workspace.findFiles(new vscode.RelativePattern(root, `**/${rel}`), SKIP, 2);
      uri = hits.length === 1 ? hits[0] : null;
    }
    if (!uri) {
      vscode.window.showInformationMessage(`SecondMe: ${rel} was not found in this project.`);
      return;
    }
    const at = line > 0 ? { selection: new vscode.Range(line - 1, 0, line - 1, 0) } : {};
    await vscode.commands.executeCommand("vscode.open", uri, at);
  }

  async suggestFiles(query) {
    const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    if (!folder) return;
    if (!this.fileList || Date.now() - this.fileList.time > 10000) { // listed once while someone types a name
      const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder.uri, "**/*"), SKIP, 20000);
      this.fileList = { time: Date.now(), files: uris.map((uri) => relative(folder.uri, uri)) };
    }
    this.post({ type: "files", query, files: rankFiles(this.fileList.files, query) });
  }

  // ---- commands the person always allows: exactly these texts, in this project, kept outside of it ----

  allowedCommands() {
    return this.context.workspaceState.get("secondme.allowedCommands", []);
  }

  showAllowedCommands() {
    const trash = { iconPath: new vscode.ThemeIcon("trash"), tooltip: "Ask again before running it" };
    const pick = vscode.window.createQuickPick();
    const draw = () => {
      pick.items = this.allowedCommands().map((label) => ({ label, buttons: [trash] }));
      pick.placeholder = pick.items.length ? "Commands SecondMe runs without asking in this project" : "No commands are always allowed in this project";
    };
    draw();
    pick.onDidTriggerItemButton(async ({ item }) => {
      await this.context.workspaceState.update("secondme.allowedCommands", this.allowedCommands().filter((c) => c !== item.label));
      draw();
    });
    pick.onDidHide(() => pick.dispose());
    pick.show();
  }

  // Sent while SecondMe works: the running task takes it in at its next step (like typing to Claude Code meanwhile).
  async addToRunning(text, images) {
    const seq = ++this.seq;
    const entry = { seq, id: `u${seq}`, text, images };
    this.post({ type: "user", text, images, id: entry.id, queued: true });
    if (!images.length) {
      this.joining.push(entry); // before the request: the task can take it in before the answer to it arrives
      const conn = await connection(this.context);
      try {
        const response = await fetch(`${conn.api}/code/conversations/${this.conversationId}/messages`, {
          method: "POST", headers: conn.headers, body: JSON.stringify({ message: text }),
        });
        if (response.ok) return;
      } catch {
        // not reachable: send it after this task
      }
      const at = this.joining.indexOf(entry);
      if (at < 0) return; // stopped or sent meanwhile
      this.joining.splice(at, 1);
    }
    this.waiting.push(entry);
  }

  onEvent(event, run, conn) {
    if (this.run !== run) return;
    if (event.type === "done") {
      this.conversationId = event.data.conversation_id;
      this.post({ type: "answer", text: event.data.answer, plan: event.data.mode === "plan", tokens: event.data.context_tokens });
    } else if (event.type === "error") {
      this.post({ type: "error", text: event.message });
    } else if (event.kind === "token") {
      this.post({ type: "token", text: event.message });
    } else if (event.kind === "turn") {
      this.post({ type: "turn" });
    } else if (event.kind === "user_added") {
      const entry = this.joining.shift();
      if (entry) this.post({ type: "joined", id: entry.id });
    } else if (event.kind === "compact") {
      this.post({ type: "notice", text: "Compacting the conversation to save context…" });
    } else if (event.kind === "editor_tool") {
      if (LOOKING_TOOLS.has(event.tool)) this.runTool(event, run, conn); // reads run at once (sub-agents work in parallel)
      else run.tools = run.tools.then(() => this.runTool(event, run, conn)); // changes one at a time: one diff, one question
    } else if (event.kind === "tool_start") { // SecondMe's own tools (web search, memory) and sub-agents
      const id = `s${++this.seq}`;
      (this.running[event.tool] = this.running[event.tool] || []).push(id);
      const label = event.tool.startsWith("Sub-agent") ? `${event.tool}: ${event.message}` : `${SERVER_LABELS[event.tool] || event.tool} ${event.message || ""}`.trim();
      this.post({ type: "step", id, label, state: "run" });
    } else if (event.kind === "tool_done") {
      const id = (this.running[event.tool] || []).shift();
      if (id) this.post({ type: "step", id, state: event.ok === false ? "error" : "ok", detail: event.ok === false ? event.message : "" });
    }
  }

  async runTool(event, run, conn) {
    const args = event.arguments || {};
    const label = toolLabel(event.tool, args);
    this.post({ type: "step", id: event.id, label, state: "run" });
    let result;
    let isError = false;
    try {
      result = String(await this.tool(event.tool, args, run));
    } catch (error) {
      result = String(error.message || error);
      isError = true;
    }
    if (this.run !== run) return;
    this.post({ type: "step", id: event.id, label, state: isError ? "error" : "ok", detail: isError ? result : "" });
    try {
      await fetch(`${conn.api}/code/tool-results/${event.id}`, {
        method: "POST", headers: conn.headers, signal: run.controller.signal,
        body: JSON.stringify({ result: cut(result, MAX_RESULT), is_error: isError }),
      });
    } catch {
      // stopped meanwhile
    }
  }

  async tool(name, args, run) {
    const root = projectRoot();
    if (name === "list_files") return listFiles(root, args.pattern || "**/*");
    if (name === "read_file") {
      await this.askForSecret(root, args.path, run);
      return readFile(root, args.path, args.start_line || 1, args.end_line || 400);
    }
    if (name === "search") return search(root, args.text || "", args.pattern || "**/*");
    if (name === "get_diagnostics") return diagnostics(root, args.path || "");
    if (name === "edit_file") return this.editFile(root, args, run);
    if (name === "write_file") return this.writeFile(root, args, run);
    if (name === "delete_file") return this.deleteFile(root, args.path, run);
    if (name === "rename_file") return this.renameFile(root, args.path, args.new_path, run);
    if (name === "run_command") return this.runCommand(root, args.command || "", run, Boolean(args.background));
    if (name === "command_output") return this.commandOutput(args.job_id, args.wait_seconds || 0);
    if (name === "stop_command") return this.stopJob(args.job_id);
    if (name === "save_image") return this.saveImage(root, args, run);
    throw new Error(`Unknown tool ${name}`);
  }

  // Ask the person when the action needs it (lib/safety.js says when); throws when they say no.
  async approve(kind, run, root, uris, title, detail, refusal) {
    if (!needsApproval(kind, run.mode, ...uris.flatMap((uri) => pathsOf(root, uri)))) return { ok: true };
    const decision = await this.ask(title, detail, kind);
    if (!decision.ok || this.run !== run) throw new Error(`${refusal}${decision.note ? ` They said: ${decision.note}` : ""}`);
    return decision;
  }

  // Files that may hold passwords or keys are only read with the person's OK, in every mode; once per task.
  async askForSecret(root, rel, run) {
    const uri = fileUri(root, rel);
    if (run.secrets.has(uri.fsPath) || !(await exists(uri))) return;
    await this.approve("read", run, root, [uri], `Let SecondMe read ${rel}?`,
      "It may hold passwords or keys. What is read goes to the AI model and is saved with the chat.",
      `The user did not allow reading ${rel} (it may hold secrets). Go on without it.`);
    run.secrets.add(uri.fsPath);
  }

  async editFile(root, args, run) {
    const uri = fileUri(root, args.path);
    if (!(await exists(uri))) throw new Error(`No such file: ${args.path} — use write_file to create it`);
    const make = (text) => replaceOnce(text, args.old_text || "", args.new_text || "", args.path);
    return this.change(root, uri, args.path, make, run, { redo: true });
  }

  async writeFile(root, args, run) {
    const uri = fileUri(root, args.path);
    const content = args.content || "";
    const make = (text) => (text.includes("\r\n") && !content.includes("\r\n") ? content.replace(/\n/g, "\r\n") : content);
    return this.change(root, uri, args.path, make, run, { isNew: !(await exists(uri)) });
  }

  // Show the change as a diff, ask (unless edits are auto-accepted), then apply it. make: old text -> new text.
  // redo: make can be used again when the person changed the file meanwhile.
  async change(root, uri, rel, make, run, { isNew = false, redo = false }) {
    rel = rel.replace(/\\/g, "/");
    let before = isNew ? "" : await editableText(uri);
    let after = make(before);
    if (before === after) return `${rel} already has this content (nothing changed)`;
    if (needsApproval("edit", run.mode, ...pathsOf(root, uri))) { // else applied directly (Ctrl+Z undoes it)
      const proposed = vscode.Uri.from({ scheme: "secondme-proposed", path: `/${rel}`, query: `p${++this.seq}` });
      const empty = vscode.Uri.from({ scheme: "secondme-proposed", path: `/${rel}`, query: "empty" });
      this.proposals.texts.set(proposed.toString(), after);
      await vscode.commands.executeCommand("vscode.diff", isNew ? empty : uri, proposed, `${rel} ↔ SecondMe's change`, { preview: true });
      const decision = await this.ask(isNew ? `Create ${rel}?` : `Apply the change to ${rel}?`, diffStat(before, after), "edit");
      this.proposals.texts.delete(proposed.toString());
      closeDiff(proposed);
      if (!decision.ok || this.run !== run) {
        throw new Error(`The user rejected this change to ${rel}.${decision.note ? ` They said: ${decision.note}` : ""}`);
      }
      // The person may have worked on the file while the question was open: never write over that.
      const changed = isNew ? await exists(uri) : (await editableText(uri)) !== before;
      if (changed && !redo) throw new Error(`${rel} changed while the user was deciding, so nothing was written. Read it again and redo the change.`);
      if (changed) {
        before = await editableText(uri);
        after = make(before);
      }
    }
    const old = isNew ? null : await savedBytes(uri);
    await applyText(uri, after, isNew);
    run.journal.wrote(uri.fsPath, old, await vscode.workspace.fs.readFile(uri));
    this.post({ type: "diff", path: rel, isNew, stat: diffStat(before, after), lines: diffLines(before, after) });
    return `${isNew ? "created" : "edited"} ${rel} (${diffStat(before, after)})`;
  }

  // A picture SecondMe created: shown in the chat, saved in the project (asks first in "ask" mode).
  async saveImage(root, args, run) {
    const rel = String(args.path || "").replace(/\\/g, "/");
    const uri = fileUri(root, rel);
    const existed = await exists(uri);
    this.post({ type: "image", path: rel, media_type: args.media_type, data: args.data });
    await this.approve("image", run, root, [uri], existed ? `Replace ${rel} with this picture?` : `Save this picture as ${rel}?`,
      args.prompt || "", "The user rejected this picture.");
    const old = existed ? await savedBytes(uri) : null;
    const picture = Buffer.from(args.data || "", "base64");
    await writeBytes(uri, picture);
    run.journal.wrote(uri.fsPath, old, picture);
    return `${existed ? "replaced" : "saved"} the picture as ${rel}`;
  }

  // Deleting asks unless the mode is Auto; it goes to the recycle bin.
  async deleteFile(root, rel, run) {
    const uri = fileUri(root, rel);
    if (uri.fsPath === root.fsPath) throw new Error("Refusing to delete the project folder itself");
    if (!(await exists(uri))) throw new Error(`No such file or folder: ${rel}`);
    const folder = (await vscode.workspace.fs.stat(uri)).type === vscode.FileType.Directory;
    await this.approve("delete", run, root, [uri], `Delete ${folder ? "the folder " : ""}${rel}?`, "It goes to the recycle bin.",
      `The user did not allow deleting ${rel}.`);
    const old = folder ? null : await savedBytes(uri);
    await vscode.workspace.fs.delete(uri, { recursive: true, useTrash: true });
    run.journal.removed(uri.fsPath, old);
    return `deleted ${rel}`;
  }

  async renameFile(root, rel, newRel, run) {
    const source = fileUri(root, rel);
    const target = fileUri(root, newRel || "");
    if (source.fsPath === root.fsPath || !(await exists(source))) throw new Error(`No such file or folder: ${rel}`);
    if (await exists(target)) throw new Error(`${newRel} already exists`);
    await this.approve("rename", run, root, [source, target], `Rename ${rel}?`, `${rel} → ${newRel}`, `The user did not allow renaming ${rel}.`);
    await moveFile(source, target);
    run.journal.moved(source.fsPath, target.fsPath);
    return `moved ${rel} -> ${newRel}`;
  }

  async runCommand(root, command, run, background) {
    if (!command.trim()) throw new Error("No command given");
    if (!this.allowedCommands().includes(command.trim())) {
      const { always } = await this.approve("command", run, root, [], background ? "Run this command in the background?" : "Run this command?",
        command, "The user did not allow this command.");
      if (always) await this.context.workspaceState.update("secondme.allowedCommands", [...this.allowedCommands(), command.trim()]);
    }
    if (background) return this.startJob(root, command);
    const timeout = (vscode.workspace.getConfiguration("secondme").get("commandTimeoutSeconds") || 180) * 1000;
    this.output.appendLine(`\n> ${command}`);
    const done = await new Promise((resolve) => {
      const [program, args, options] = shellCommand(command);
      const child = cp.execFile(program, args, { ...options, cwd: root.fsPath, timeout, maxBuffer: 20 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code = !error ? 0 : error.killed ? `killed after ${timeout / 1000}s` : (error.code ?? 1);
          resolve({ code, text: `${stdout}${stderr}` });
        });
      run.controller.signal.addEventListener("abort", () => killTree(child));
    });
    this.output.append(done.text);
    this.post({ type: "command", command, output: tail(done.text, 4000), code: done.code }); // IN / OUT card
    return `exit ${done.code}\n${tail(done.text, 12000)}`;
  }

  // ---- background commands (docker build / push, long builds): they keep running between messages ----

  startJob(root, command) {
    const id = `job${++this.seq}`;
    const job = { command, output: "", done: false, code: null, waiters: [] };
    const [program, args, options] = shellCommand(command);
    job.child = cp.spawn(program, args, { ...options, cwd: root.fsPath });
    const take = (text) => {
      job.output += text;
      if (job.output.length > 200000) job.output = job.output.slice(-100000);
      this.output.append(text);
    };
    job.child.stdout.setEncoding("utf8"); // whole letters, also when one is split over two chunks
    job.child.stderr.setEncoding("utf8");
    job.child.stdout.on("data", take);
    job.child.stderr.on("data", take);
    const finish = (code) => {
      if (job.done) return;
      job.done = true;
      job.code = code;
      clearInterval(job.timer);
      this.post({ type: "job", id, command, output: tail(job.output, 3000), state: "done", code });
      job.waiters.splice(0).forEach((wake) => wake());
    };
    job.child.on("close", (code) => finish(code ?? "killed"));
    job.child.on("error", (error) => { job.output += `\n${error.message}`; finish("failed"); });
    job.timer = setInterval(() => this.post({ type: "job", id, command, output: tail(job.output, 3000), state: "running" }), 1500);
    this.jobs.set(id, job);
    this.output.appendLine(`\n> [background ${id}] ${command}`);
    this.post({ type: "job", id, command, output: "", state: "running" });
    return `started in the background as ${id}: check it with command_output("${id}")`;
  }

  async commandOutput(id, waitSeconds) {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`No background command ${id}`);
    if (!job.done && waitSeconds > 0) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, waitSeconds * 1000);
        job.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    return `${job.done ? `finished: exit ${job.code}` : "still running"}\n${tail(job.output, 12000)}`;
  }

  stopJob(id) {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`No background command ${id}`);
    if (!job.done) killTree(job.child);
    return `stopped ${id}`;
  }

  // /compact: the server replaces the conversation so far with a summary.
  async compact() {
    if (!this.conversationId) {
      this.post({ type: "notice", text: "Nothing to compact yet." });
      return;
    }
    const conn = await connection(this.context);
    try {
      const response = await fetch(`${conn.api}/code/conversations/${this.conversationId}/compact`, { method: "POST", headers: conn.headers });
      if (!response.ok) throw new Error(await problem(response, conn));
      const body = await response.json();
      this.post({ type: "notice", text: "Conversation compacted: the earlier part is now a summary." });
      this.post({ type: "tokens", tokens: body.data.context_tokens });
    } catch (error) {
      this.post({ type: "error", text: String(error.message || error) });
    }
  }

  // An approval card in the chat; resolves with { ok, note } when the user clicks.
  ask(title, detail, kind) {
    const id = `a${++this.seq}`;
    if (this.view && this.view.show) this.view.show(true);
    this.post({ type: "approval", id, title, detail, kind });
    return new Promise((resolve) => {
      this.decisions.set(id, (decision) => {
        this.post({ type: "decided", id, ok: decision.ok });
        resolve(decision);
      });
    });
  }

  html(webview) {
    const media = (file) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", file));
    const nonce = crypto.randomBytes(16).toString("hex");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${media("chat.css")}">
</head>
<body>
  <div id="log"></div>
  <form id="ask">
    <div id="slash" hidden></div>
    <div id="menu" hidden></div>
    <div id="composer">
    <div id="thumbs"></div>
    <textarea id="input" rows="3" placeholder="Ask SecondMe to change, explain or test your code… (type / for commands, @ for files, paste or drop screenshots)"></textarea>
    <div class="bar">
      <button type="button" id="attach" class="icon" title="Attach images (or paste / drop them)"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button>
      <button type="button" id="slashButton" class="icon" title="Commands"><svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M14.5 7.5l-5 9"/></svg></button>
      <button type="button" id="modeButton" class="pill" title="Mode (Shift+Tab to switch)"><span id="modeIcon"></span><span id="modeLabel"></span></button>
      <button type="button" id="effortButton" class="pill" title="How hard the model thinks">Reasoning <span id="effortLabel" class="dim"></span></button>
      <span id="tokens" class="dim"></span>
      <span class="spacer"></span>
      <input type="file" id="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
      <button type="button" id="stop" class="icon" title="Stop" hidden><svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="1.5" class="fill"/></svg></button>
      <button type="submit" id="send" title="Send (Enter)"><svg viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></svg></button>
    </div>
    </div>
  </form>
  <script nonce="${nonce}" src="${media("chat.js")}"></script>
</body>
</html>`;
  }
}

// Diff tabs show the proposed text from memory.
class Proposals {
  constructor() {
    this.texts = new Map();
  }

  provideTextDocumentContent(uri) {
    return this.texts.get(uri.toString()) || "";
  }
}

// ---------------------------------------------------------------------------
// Editor tools (names and arguments match secondme/application/code/editor.py)
// ---------------------------------------------------------------------------

function projectRoot() {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!folder) throw new Error("No folder is open in VS Code");
  return folder.uri;
}

function fileUri(root, rel) {
  return vscode.Uri.file(inside(root.fsPath, rel));
}

function relative(root, uri) {
  return path.relative(root.fsPath, uri.fsPath).split(path.sep).join("/");
}

// A file's path in the project and where it really leads (a link can point to a protected file).
function pathsOf(root, uri) {
  return [relative(root, uri), realRelative(root.fsPath, uri.fsPath)];
}

async function exists(uri) {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

function openDocument(uri) {
  return vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString());
}

// An open document's text includes the user's unsaved changes. Files that aren't UTF-8 are read by the editor,
// which knows their encoding (files.encoding).
async function readText(uri) {
  const open = openDocument(uri);
  if (open) return open.getText();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    return (await vscode.workspace.openTextDocument(uri)).getText();
  }
}

// The text of a file that is going to be changed, exactly as the editor will save it.
async function editableText(uri) {
  const text = (await vscode.workspace.openTextDocument(uri)).getText();
  if (text.includes("\uFFFD") && !Buffer.from(await vscode.workspace.fs.readFile(uri)).includes("\uFFFD")) {
    throw new Error(`${path.basename(uri.fsPath)} is not in the encoding VS Code reads it with, so saving it would break its special `
      + "letters. Nothing was changed. Ask the user to set the right files.encoding (e.g. windows1254) in VS Code first.");
  }
  return text;
}

// A file's content before SecondMe changes it. Unsaved edits are the person's work, so they are saved first:
// undo then brings them back too.
async function savedBytes(uri) {
  const open = openDocument(uri);
  if (open && open.isDirty) await open.save();
  return vscode.workspace.fs.readFile(uri);
}

async function writeBytes(uri, bytes) {
  await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
  await vscode.workspace.fs.writeFile(uri, bytes);
}

async function moveFile(source, target) {
  await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target.fsPath)));
  const edit = new vscode.WorkspaceEdit(); // through the editor: open tabs follow the file
  edit.renameFile(source, target, { overwrite: false });
  if (!(await vscode.workspace.applyEdit(edit))) throw new Error(`VS Code could not rename ${path.basename(source.fsPath)}`);
}

// What Journal.undo (lib/undo.js) needs from the editor.
const undoFiles = {
  exists: (file) => exists(vscode.Uri.file(file)),
  read: async (file) => ((await exists(vscode.Uri.file(file))) ? vscode.workspace.fs.readFile(vscode.Uri.file(file)) : null),
  write: (file, bytes) => writeBytes(vscode.Uri.file(file), bytes),
  remove: (file) => vscode.workspace.fs.delete(vscode.Uri.file(file), { useTrash: true }),
  move: (from, to) => moveFile(vscode.Uri.file(from), vscode.Uri.file(to)),
  dirty: (file) => Boolean((openDocument(vscode.Uri.file(file)) || {}).isDirty),
};

// Full paths as the chat shows them.
function names(files) {
  const root = projectRoot();
  return files.map((file) => relative(root, vscode.Uri.file(file)));
}

// AGENTS.md and friends in the project's main folder: { names, text }.
async function projectRules(root) {
  const found = [];
  for (const name of RULE_FILES) {
    const uri = fileUri(root, name);
    if (!(await exists(uri)) || pathsOf(root, uri).some(isSecret)) continue;
    const content = (await readText(uri).catch(() => "")).trim();
    if (content && !found.some((f) => f.content === content)) found.push({ name, content }); // often a copy of the other one
  }
  return { names: found.map((f) => f.name), text: cut(found.map((f) => `## ${f.name}\n${f.content}`).join("\n\n"), MAX_RULES) };
}

async function listFiles(root, pattern) {
  const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, pattern), SKIP, 500);
  const names = uris.map((uri) => relative(root, uri)).sort();
  if (!names.length) return `No files match ${pattern}`;
  return names.join("\n") + (names.length >= 500 ? "\n… (more files: use a narrower pattern)" : "");
}

async function readFile(root, rel, start, end) {
  const uri = fileUri(root, rel);
  if (!(await exists(uri))) throw new Error(`No such file: ${rel}`);
  const lines = (await readText(uri)).split(/\r?\n/);
  const from = Math.max(1, start);
  const to = Math.min(lines.length, Math.max(from, end));
  const body = lines.slice(from - 1, to).map((line, i) => `${String(from + i).padStart(5)}  ${line}`).join("\n");
  return body + (lines.length > to ? `\n… ${lines.length - to} more lines (continue with start_line=${to + 1})` : "");
}

async function search(root, text, pattern) {
  if (!text) throw new Error("Give the text to search for");
  const needle = text.toLowerCase();
  const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, pattern), SKIP, 3000);
  const hits = [];
  let secrets = 0;
  const done = (text) => (secrets ? `${text}\n(${secrets} file(s) that may hold secrets were not searched)` : text);
  for (const uri of uris) {
    let content;
    try {
      const { size, type } = await vscode.workspace.fs.stat(uri);
      if (isSecret(uri.fsPath) || (type & vscode.FileType.SymbolicLink && isSecret(realRelative(root.fsPath, uri.fsPath)))) {
        secrets++;
        continue;
      }
      if (size > 1000000) continue;
      const open = openDocument(uri);
      content = open ? open.getText() : new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    } catch {
      continue;
    }
    if (content.includes("\u0000") || !content.toLowerCase().includes(needle)) continue; // binary, or no hit
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].toLowerCase().includes(needle)) continue;
      hits.push(`${relative(root, uri)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      if (hits.length >= 100) return done(`${hits.join("\n")}\n… (first 100 hits)`);
    }
  }
  return done(hits.length ? hits.join("\n") : `No matches for "${text}"`);
}

function diagnostics(root, rel) {
  const entries = rel ? [[fileUri(root, rel), vscode.languages.getDiagnostics(fileUri(root, rel))]] : vscode.languages.getDiagnostics();
  const lines = [];
  for (const [uri, list] of entries) {
    if (uri.scheme !== "file" || relative(root, uri).startsWith("..")) continue;
    for (const d of list) {
      if (d.severity > vscode.DiagnosticSeverity.Warning) continue;
      const kind = d.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning";
      lines.push(`${relative(root, uri)}:${d.range.start.line + 1}:${d.range.start.character + 1} ${kind}: ${d.message}`);
    }
  }
  if (lines.length) return lines.slice(0, 150).join("\n");
  return rel ? `No errors or warnings in ${rel}` : "No errors or warnings (the editor checks open files; run the build or tests for the rest)";
}

async function applyText(uri, text, isNew) {
  if (isNew) {
    await writeBytes(uri, new TextEncoder().encode(text));
    return;
  }
  const doc = await vscode.workspace.openTextDocument(uri);
  const edit = new vscode.WorkspaceEdit(); // through the editor: open tabs update and Ctrl+Z undoes it
  edit.replace(uri, new vscode.Range(0, 0, doc.lineCount, 0), text);
  if (!(await vscode.workspace.applyEdit(edit))) throw new Error(`VS Code could not change ${uri.fsPath}`);
  await doc.save();
}

function closeDiff(proposed) {
  const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.toString() === proposed.toString());
  if (tabs.length) vscode.window.tabGroups.close(tabs);
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

// The system commands run on and what the user is looking at: sent with every message.
function editorContext() {
  const parts = [systemLine()];
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== "file") return parts[0];
  const doc = editor.document;
  parts.push(`Open file: ${vscode.workspace.asRelativePath(doc.uri, false)} (${doc.languageId}), cursor on line ${editor.selection.active.line + 1}`);
  if (!editor.selection.isEmpty && isSecret(doc.uri.fsPath)) {
    parts.push("The selected text was not sent: this file may hold secrets");
  } else if (!editor.selection.isEmpty) {
    const { start, end } = editor.selection;
    parts.push(`Selected text (lines ${start.line + 1}-${end.line + 1}):\n${doc.getText(editor.selection).slice(0, 12000)}`);
  }
  const errors = vscode.languages.getDiagnostics(doc.uri).filter((d) => d.severity === vscode.DiagnosticSeverity.Error).slice(0, 20);
  if (errors.length) parts.push(`Errors in this file:\n${errors.map((d) => `line ${d.range.start.line + 1}: ${d.message}`).join("\n")}`);
  return parts.join("\n\n");
}

const LABELS = {
  list_files: "Listing", read_file: "Reading", search: "Searching for", edit_file: "Editing",
  write_file: "Writing", delete_file: "Deleting", rename_file: "Renaming", run_command: "Running",
  command_output: "Checking", stop_command: "Stopping", get_diagnostics: "Checking problems", save_image: "Saving picture",
};
const LOOKING_TOOLS = new Set(["list_files", "read_file", "search", "get_diagnostics", "command_output"]);
const SERVER_LABELS = {
  web_search: "Searching the web for", read_url: "Reading", search_knowledge: "Searching your knowledge for",
  recall: "Recalling", remember: "Remembering", run_subagents: "Starting sub-agents", create_image: "Creating a picture",
};

function toolLabel(name, args) {
  const target = args.path || args.command || args.text || args.job_id || (args.pattern && args.pattern !== "**/*" ? args.pattern : "");
  return `${LABELS[name] || name} ${target}`.trim();
}

// "5 min ago" for the history list.
function ago(iso) {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!iso || Number.isNaN(seconds)) return "";
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)} d ago`;
  return new Date(iso).toLocaleDateString();
}

// Stop a command and what it started (on Windows the shell's children too, e.g. docker).
function killTree(child) {
  if (process.platform === "win32" && child.pid) cp.exec(`taskkill /pid ${child.pid} /T /F`, () => {});
  else child.kill();
}

module.exports = { activate, deactivate };
