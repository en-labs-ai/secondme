// One chat: the messages it shows, the task that runs, and the tools SecondMe uses in the editor.
// It lives in the side bar or in an editor tab (extension.js); media/chat.js draws it.

const vscode = require("vscode");
const cp = require("child_process");
const crypto = require("crypto");
const { problem, readEvents } = require("./connection");
const files = require("./files");
const { needsApproval } = require("../lib/safety");
const { shellCommand } = require("../lib/shell");
const { applyEdit, applyEdits, cut, diffLines, diffStat, rankFiles, tail } = require("../lib/text");
const { Journal } = require("../lib/undo");
const { closeDiff, editableText, exists, fileUri, names, pathsOf, projectRoot, relative, savedBytes } = files;

const MAX_RESULT = 30000; // characters of one tool result sent back to the model
const MAX_UNDO = 20; // messages whose changes can still be undone

// "/name" commands that are a ready-made request.
const REQUESTS = {
  "/init": "Look through this project and write an AGENTS.md in its main folder for coding assistants: what the project is, how it is "
    + "built, tested and run (exact commands), how the code is organised, and the conventions it follows. Keep it short and only write "
    + "what you verified in the files. If there is one already, improve it.",
  "/review": "Review the changes in this project that are not committed yet (git status, git diff, new files). Look for bugs, missing "
    + "cases, security problems and missing tests; read the code around the changes. Don't change anything. Report the problems, the "
    + "most important first, with path:line and how to fix each. Say so if there are none.",
  "/test": "Find out how this project's tests are run, run them, and fix what fails. If a test itself is wrong, say why before you change it.",
};

class Chat {
  // app (extension.js): { context, connection, proposals, output, sessions, updated(), pickChat(chat) }
  // place: { webview, show(), title(text), column() }; saved: the id of the chat to open first
  constructor(app, saved) {
    this.app = app;
    this.context = app.context;
    this.place = null;
    this.loaded = false; // its page runs
    this.saved = saved || null;
    this.conversationId = null;
    this.run = null; // the running request: { controller, tools }
    this.decisions = new Map(); // approval or question id -> resolve
    this.seq = 0;
    this.running = {}; // server tool name -> ids of its steps still running
    this.jobs = new Map(); // background commands: id -> { command, child, output, done, code, waiters }
    this.joining = []; // messages sent while working, on their way into the running task: { seq, id, text, images }
    this.waiting = []; // messages sent while working that the server couldn't take: sent next
    this.journals = new Map(); // task id -> its file changes, to undo them
    this.undone = []; // files put back since the last message: the model is told
    this.rulesShown = null; // the chat that was told which rule files are used
    this.fileList = null; // the project's files for "@": { time, files }
    this.withEditor = true; // the open file and the selection go with a message
    // ask: confirm edits + commands · acceptEdits: confirm commands · auto: confirm nothing · plan: look, then propose
    this.mode = this.context.globalState.get("secondme.mode", "ask");
    this.effort = this.context.globalState.get("secondme.effort", ""); // "" = the model's default reasoning
    this.model = this.context.globalState.get("secondme.model", ""); // "" = SecondMe's default model
  }

  attach(place) {
    this.place = place;
    this.loaded = false;
    place.webview.onDidReceiveMessage((message) => this.onMessage(message));
  }

  post(message) {
    if (this.place) this.place.webview.postMessage(message);
  }

  get state() {
    return this.decisions.size ? "asking" : this.run ? "running" : "idle";
  }

  async onMessage(message) {
    if (message.type === "ready") await this.ready();
    else if (message.type === "send") this.send(message.text, message.images || [], message.mode);
    else if (message.type === "stop") this.stop();
    else if (message.type === "undo") this.undo(message.id);
    else if (message.type === "open") this.openFile(message.path, message.line);
    else if (message.type === "files") this.suggestFiles(message.query);
    else if (message.type === "openChat") this.openChat(message.id);
    else if (message.type === "history") this.app.pickChat(this);
    else if (message.type === "copy") vscode.env.clipboard.writeText(message.text);
    else if (message.type === "settings") this.saveSettings(message);
    else if (message.type === "withEditor") { this.withEditor = message.on; this.showSelection(); }
    else if (message.type === "stopJob") {
      try { this.stopJob(message.id); } catch { /* already gone */ }
    } else if (message.type === "decide") {
      const resolve = this.decisions.get(message.id);
      this.decisions.delete(message.id);
      if (resolve) resolve({ ...message, ok: message.ok, note: message.note || "" });
      this.app.updated();
    } else if (message.type === "connect") this.connect(message);
  }

  // ---- starting: connected or not, the last chat, the pickers ----

  async ready() {
    this.loaded = true;
    this.showSettings();
    this.showSelection();
    await this.showConnection();
  }

  async showConnection() {
    const connection = await this.app.connection.check();
    this.post({ type: "connection", ...connection });
    if (connection.state !== "ok") return;
    this.app.sessions.refresh();
    await this.showModels();
    if (this.saved) { // the chat that was open before the window was reloaded
      const id = this.saved;
      this.saved = null;
      if (!this.conversationId) await this.openChat(id, true);
    } else if (!this.conversationId) {
      this.showRecent();
    }
  }

  // The card shown while there is no connection: { action: "signin" | "start" | "retry" | "open" | "token" }.
  async connect({ action, server, email, password }) {
    try {
      if (action === "signin") await this.app.connection.signIn(server, email, password);
      else if (action === "start") await this.app.connection.start();
      else if (action === "open") await vscode.env.openExternal(vscode.Uri.parse((await this.app.connection.get()).server));
      else if (action === "token") await this.app.connection.setToken();
      if (action !== "open") await this.showConnection();
    } catch (error) {
      this.post({ type: "connectError", text: String(error.message || error) });
    }
  }

  saveSettings(changes) {
    for (const key of ["mode", "effort", "model"]) {
      if (changes[key] === undefined) continue;
      this[key] = changes[key];
      this.context.globalState.update(`secondme.${key}`, changes[key]);
    }
    this.showSettings();
  }

  showSettings() {
    this.post({ type: "settings", mode: this.mode, effort: this.effort, model: this.model });
  }

  async showModels() {
    const conn = await this.app.connection.get();
    try {
      const response = await fetch(`${conn.api}/code/models`, { headers: conn.headers });
      if (response.ok) this.post({ type: "models", models: (await response.json()).data });
    } catch {
      // an older server: there is no picker then
    }
  }

  async showRecent() {
    const chats = await this.app.sessions.load().catch(() => []);
    const folder = vscode.workspace.workspaceFolders?.[0]?.name;
    const recent = chats.filter((chat) => !folder || chat.project === folder).slice(0, 5);
    if (!this.conversationId) this.post({ type: "recent", chats: recent.map((c) => ({ id: c.id, title: c.title, when: ago(c.updated_at) })) });
  }

  showSelection() {
    this.post({ type: "selection", on: this.withEditor, ...(files.selection() || { file: "" }) });
  }

  // The chat this place shows is remembered, so it is there again after the window is reloaded.
  remember(id, title) {
    this.conversationId = id;
    this.post({ type: "chat", id });
    if (title !== undefined) this.place?.title(title);
    this.app.updated();
  }

  newChat() {
    this.stop(true);
    this.undone = [];
    this.saved = null;
    this.post({ type: "clear" });
    this.remember(null, "");
    this.showRecent();
  }

  async openChat(id, quiet = false) {
    const conn = await this.app.connection.get();
    let chat;
    try {
      const response = await fetch(`${conn.api}/code/conversations/${id}`, { headers: conn.headers });
      if (!response.ok) throw new Error(await problem(response, conn));
      chat = (await response.json()).data;
    } catch (error) {
      if (quiet) this.newChat(); // deleted meanwhile
      else vscode.window.showErrorMessage(`SecondMe: can't open the chat: ${error.message}`);
      return;
    }
    if (!quiet) await this.place?.show();
    this.stop(true);
    this.undone = [];
    this.post({ type: "clear" });
    for (const item of chat.items) {
      if (item.type === "step") this.post({ type: "step", id: `h${++this.seq}`, ...stepLabel(item.tool, item.arguments || {}), state: item.state, detail: item.detail });
      else this.post(item);
    }
    this.post({ type: "opened" });
    this.remember(chat.id, chat.title); // the next message continues this chat
    this.post({ type: "tokens", tokens: chat.context_tokens });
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
    this.app.updated();
  }

  // Open questions of a task that ended: answered with "no".
  dropDecisions() {
    for (const resolve of this.decisions.values()) resolve({ ok: false, note: "" });
    this.decisions.clear();
  }

  // The chat is closed for good.
  close() {
    this.stop(true);
    this.place = null;
  }

  // id: the message is already in the chat (it was waiting for the task before it)
  async send(text, images, mode, id) {
    if (!text.trim()) return;
    if (text.trim() === "/compact") return this.compact();
    if (text.trim() === "/clear") return this.newChat();
    if (text.trim() === "/history") return this.app.pickChat(this);
    if (this.run) return this.addToRunning(text, images || []);
    const first = !this.conversationId;
    if (first) this.remember(crypto.randomUUID(), oneLine(text)); // known before the first answer: new messages can join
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
    this.app.updated();
    const conn = await this.app.connection.get();
    const folder = vscode.workspace.workspaceFolders?.[0];
    const rules = folder ? await files.projectRules(folder.uri) : { names: [], text: "" };
    if (rules.names.length && this.rulesShown !== this.conversationId) {
      this.rulesShown = this.conversationId;
      this.post({ type: "notice", text: `Following the project's rules in ${rules.names.join(", ")}.` });
    }
    const undone = this.undone.splice(0);
    const context = [undone.length ? `The user undid your earlier changes to these files, their old content is back: ${undone.join(", ")}` : "",
      files.editorContext(this.withEditor)].filter(Boolean).join("\n\n");
    const body = {
      message: REQUESTS[text.trim()] || text, conversation_id: this.conversationId, project: folder ? folder.uri.fsPath : "", context, rules: rules.text,
      mode: run.mode, effort: this.effort, model: this.model, images,
    };
    try {
      const response = await fetch(`${conn.api}/code/chat`, {
        method: "POST", headers: conn.headers, body: JSON.stringify(body), signal: run.controller.signal,
      });
      if (response.status === 401) this.showConnection();
      if (!response.ok) throw new Error(await problem(response, conn));
      await readEvents(response, (event) => this.onEvent(event, run, conn));
    } catch (error) {
      if (run.quiet) return;
      if (error.name === "AbortError") this.post({ type: "notice", text: "Stopped." });
      else if (error.message === "fetch failed") {
        this.post({ type: "error", text: `Can't reach SecondMe at ${conn.server}.` });
        this.showConnection();
      } else if (error.message === "terminated") this.post({ type: "error", text: "The connection to SecondMe was lost. Write “go on” to continue." });
      else this.post({ type: "error", text: String(error.message || error) });
    } finally {
      run.tools.then(() => this.offerUndo(run)); // also when it was stopped: the last change may just be finishing
      if (this.run === run) {
        this.run = null;
        this.dropDecisions();
        this.post({ type: "status", running: false });
        this.app.updated();
        this.app.sessions.refresh(); // it is in the list of chats now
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
    const { restored, skipped } = await journal.undo(files.undoFiles);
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
      const hits = /[{}[\]*?]/.test(rel) ? [] : await files.allFiles(root, { pattern: `**/${rel.replace(/\\/g, "/")}` }).catch(() => []);
      uri = hits.length === 1 ? fileUri(root, hits[0]) : null;
    }
    if (!uri) {
      vscode.window.showInformationMessage(`SecondMe: ${rel} was not found in this project.`);
      return;
    }
    const at = line > 0 ? { selection: new vscode.Range(line - 1, 0, line - 1, 0) } : {};
    await vscode.commands.executeCommand("vscode.open", uri, at);
  }

  async suggestFiles(query) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    if (!this.fileList || Date.now() - this.fileList.time > 10000) { // listed once while someone types a name
      this.fileList = { time: Date.now(), files: files.allFiles(folder.uri).catch(() => []) };
    }
    this.post({ type: "files", query, files: rankFiles(await this.fileList.files, query) });
  }

  // ---- commands the person always allows: exactly these texts, in this project, kept outside of it ----

  allowedCommands() {
    return this.context.workspaceState.get("secondme.allowedCommands", []);
  }

  // Sent while SecondMe works: the running task takes it in at its next step (like typing to Claude Code meanwhile).
  async addToRunning(text, images) {
    const seq = ++this.seq;
    const entry = { seq, id: `u${seq}`, text, images };
    this.post({ type: "user", text, images, id: entry.id, queued: true });
    if (!images.length) {
      this.joining.push(entry); // before the request: the task can take it in before the answer to it arrives
      const conn = await this.app.connection.get();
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
      this.post({ type: "answer", text: event.data.answer, plan: event.data.mode === "plan", tokens: event.data.context_tokens });
    } else if (event.type === "error") {
      this.post({ type: "error", text: event.message });
    } else if (event.kind === "token" || event.kind === "thinking_token") {
      this.post({ type: event.kind === "token" ? "token" : "think", text: event.message });
    } else if (event.kind === "turn" || event.kind === "thought") {
      this.post({ type: event.kind });
    } else if (event.kind === "todos") {
      this.post({ type: "todos", todos: event.todos });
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
      this.post({ type: "step", id, verb: SERVER_VERBS[event.tool] || event.tool, target: event.message || "", state: "run" });
    } else if (event.kind === "tool_done") {
      const id = (this.running[event.tool] || []).shift();
      if (id) this.post({ type: "step", id, state: event.ok === false ? "error" : "ok", detail: event.ok === false ? event.message : "" });
    }
  }

  async runTool(event, run, conn) {
    const args = event.arguments || {};
    const shown = !OWN_CARD.has(event.tool);
    if (shown) this.post({ type: "step", id: event.id, ...stepLabel(event.tool, args), state: "run" });
    let result;
    let summary = "";
    let isError = false;
    try {
      const answer = await this.tool(event.tool, args, run);
      if (answer && typeof answer === "object") ({ result, summary } = answer);
      else result = String(answer);
    } catch (error) {
      result = String(error.message || error);
      isError = true;
    }
    if (this.run !== run) return;
    if (shown || isError) {
      this.post({ type: "step", id: event.id, ...stepLabel(event.tool, args), state: isError ? "error" : "ok", summary, detail: isError ? cut(result, 600) : "" });
    }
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
    if (name === "list_files") return files.listFiles(root, args.pattern || "**/*");
    if (name === "read_file") {
      await this.askForSecret(root, args.path, run);
      return files.readFile(root, args.path, args.start_line || 1, args.end_line || 400);
    }
    if (name === "search") return files.searchText(root, args);
    if (name === "get_diagnostics") return files.diagnostics(root, args.path || "");
    if (name === "edit_file") return this.editFile(root, args, run, (text) => applyEdit(text, args, args.path));
    if (name === "multi_edit") return this.editFile(root, args, run, (text) => applyEdits(text, args.edits || [], args.path));
    if (name === "write_file") return this.writeFile(root, args, run);
    if (name === "delete_file") return this.deleteFile(root, args.path, run);
    if (name === "rename_file") return this.renameFile(root, args.path, args.new_path, run);
    if (name === "run_command") return this.runCommand(root, args.command || "", run, Boolean(args.background));
    if (name === "command_output") return this.commandOutput(args.job_id, args.wait_seconds || 0);
    if (name === "stop_command") return this.stopJob(args.job_id);
    if (name === "save_image") return this.saveImage(root, args, run);
    if (name === "ask_user") return this.askUser(args, run);
    throw new Error(`Unknown tool ${name}: this SecondMe extension is older than the server`);
  }

  // A question with choices, for a decision only the person can make.
  async askUser({ question, options = [], multiple = false }, run) {
    const { ok, picked = [], other = "" } = await this.ask({ type: "question", question, options, multiple });
    if (this.run !== run) throw new Error("Stopped");
    if (!ok) return "The user did not choose: decide yourself what fits best, and say what you chose.";
    return [picked.length ? `The user picked: ${picked.join(", ")}` : "", other ? `The user wrote: ${other}` : ""].filter(Boolean).join("\n");
  }

  // Ask the person when the action needs it (lib/safety.js says when); throws when they say no.
  async approve(kind, run, root, uris, title, detail, refusal) {
    if (!needsApproval(kind, run.mode, ...uris.flatMap((uri) => pathsOf(root, uri)))) return { ok: true };
    const decision = await this.ask({ type: "approval", kind, title, detail });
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

  // make: the old text -> the new text; throws when the edit doesn't fit.
  async editFile(root, args, run, make) {
    const uri = fileUri(root, args.path);
    if (!(await exists(uri))) throw new Error(`No such file: ${args.path} — use write_file to create it`);
    await this.askForSecret(root, args.path, run); // when an edit doesn't fit, the model is told what the file says there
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
      const id = `a${++this.seq}`;
      const proposed = this.app.proposals.add(rel, after, (ok) => this.onMessage({ type: "decide", id, ok })); // ✓ and ✗ above the diff
      const empty = vscode.Uri.from({ scheme: proposed.scheme, path: proposed.path, query: "empty" });
      const answer = this.ask({ // before the diff opens: its ✓ works from the first moment
        type: "approval", id, kind: "edit", title: isNew ? `Create ${rel}?` : `Change ${rel}?`, detail: diffStat(before, after), lines: diffLines(before, after),
      });
      await vscode.commands.executeCommand("vscode.diff", isNew ? empty : uri, proposed, `${rel} ↔ SecondMe's change`,
        { preview: true, preserveFocus: true, viewColumn: this.place?.column() });
      const decision = await answer;
      this.app.proposals.remove(proposed);
      closeDiff(proposed);
      if (decision.ok && decision.always) { // "Yes, and don't ask again for edits"
        run.mode = "acceptEdits";
        this.saveSettings({ mode: "acceptEdits" });
      }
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
    await files.applyText(uri, after, isNew);
    run.journal.wrote(uri.fsPath, old, await vscode.workspace.fs.readFile(uri));
    this.post({ type: "diff", path: rel, isNew, stat: diffStat(before, after), lines: diffLines(before, after) });
    return { result: `${isNew ? "created" : "edited"} ${rel} (${diffStat(before, after)})`, summary: "" };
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
    await files.writeBytes(uri, picture);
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
    await files.moveFile(source, target);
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
    this.app.output.appendLine(`\n> ${command}`);
    const card = `c${++this.seq}`;
    this.post({ type: "command", id: card, command, output: "", state: "running" });
    const done = await new Promise((resolve) => {
      const [program, args, options] = shellCommand(command);
      const child = cp.execFile(program, args, { ...options, cwd: root.fsPath, timeout, maxBuffer: 20 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code = !error ? 0 : error.killed ? `killed after ${timeout / 1000}s` : (error.code ?? 1);
          resolve({ code, text: `${stdout}${stderr}` });
        });
      let output = "";
      let timer = null;
      const show = (text) => { // what it prints, while it runs
        output = tail(output + text, 4000);
        timer = timer || setTimeout(() => { timer = null; if (child.exitCode === null) this.post({ type: "command", id: card, command, output, state: "running" }); }, 300);
      };
      child.stdout.on("data", show);
      child.stderr.on("data", show);
      run.controller.signal.addEventListener("abort", () => killTree(child));
    });
    this.app.output.append(done.text);
    this.post({ type: "command", id: card, command, output: tail(done.text, 4000), code: done.code });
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
      this.app.output.append(text);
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
    this.app.output.appendLine(`\n> [background ${id}] ${command}`);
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
    const conn = await this.app.connection.get();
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

  // A card with a question in the chat; resolves with { ok, note, ... } when the person answers.
  ask(card) {
    const id = card.id || `a${++this.seq}`;
    this.place?.show(true);
    this.post({ ...card, id });
    return new Promise((resolve) => {
      this.decisions.set(id, (decision) => {
        this.post({ type: "decided", id, ok: decision.ok, always: Boolean(decision.always), picked: decision.picked, other: decision.other });
        resolve(decision);
      });
      this.app.updated();
    });
  }
}

// What a step says in the chat: "Read src/app.py".
const VERBS = {
  list_files: "List files", read_file: "Read", search: "Search", edit_file: "Edit", multi_edit: "Edit", write_file: "Write",
  delete_file: "Delete", rename_file: "Rename", run_command: "Run", command_output: "Check command", stop_command: "Stop command",
  get_diagnostics: "Check problems", save_image: "Save picture", ask_user: "Ask you",
};
const OWN_CARD = new Set(["ask_user", "run_command", "edit_file", "multi_edit", "write_file"]); // a card says it: no step beside it
const LOOKING_TOOLS = new Set(["list_files", "read_file", "search", "get_diagnostics", "command_output"]);
const SERVER_VERBS = {
  web_search: "Search the web", read_url: "Read page", search_knowledge: "Search your knowledge", recall: "Recall", remember: "Remember",
  run_subagents: "Start sub-agents", create_image: "Draw",
};
const PATH_TOOLS = new Set(["read_file", "edit_file", "multi_edit", "write_file"]);

function stepLabel(name, args) {
  let target = args.path || args.command || args.text || args.query || args.url || args.job_id || "";
  if (args.new_path) target += ` → ${args.new_path}`;
  if (args.text && args.pattern && args.pattern !== "**/*") target += ` in ${args.pattern}`;
  if (name === "list_files" && args.pattern && args.pattern !== "**/*") target = args.pattern;
  return { verb: VERBS[name] || SERVER_VERBS[name] || name, target: oneLine(target, 200), path: PATH_TOOLS.has(name) ? String(args.path || "") : "" };
}

function oneLine(text, size = 60) {
  const line = String(text).replace(/\s+/g, " ").trim();
  return line.length > size ? `${line.slice(0, size - 1)}…` : line;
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

module.exports = { Chat, ago };
