// SecondMe Code - the VS Code extension.
//
// The coding agent runs in SecondMe (POST /api/v1/code/chat, server-sent events). When it wants to
// read, search, edit or run something, the server sends an "editor_tool" event; this extension does
// it here in the editor (asking the user first for file changes and commands) and posts the result
// to /api/v1/code/tool-results/{id}. So the code never has to be on the SecondMe server.
//
// host/chat.js        one chat: messages, the running task, the editor tools
// host/files.js       the project's files        host/connection.js  finding SecondMe, signing in
// host/sessions.js    the saved chats            host/page.js        the chat's web page (drawn by media/chat.js)
// lib/                what works without VS Code (tested by test/)

const vscode = require("vscode");
const { Chat } = require("./host/chat");
const { Connection } = require("./host/connection");
const files = require("./host/files");
const { page } = require("./host/page");
const { Sessions } = require("./host/sessions");

const VIEW = "secondme.chat"; // the chat in the side bar
const TAB = "secondme.chatTab"; // a chat in an editor tab
const LAST_CHAT = "secondme.lastChat"; // workspaceState: the chat the side bar showed

function activate(context) {
  const app = new App(context);
  const command = (name, run) => vscode.commands.registerCommand(`secondme.${name}`, run);
  context.subscriptions.push(
    app.output, app.status,
    vscode.window.registerWebviewViewProvider(VIEW, app, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewPanelSerializer(TAB, { deserializeWebviewPanel: async (panel, state) => app.addTab(panel, state?.chat) }),
    vscode.window.registerTreeDataProvider("secondme.sessions", app.sessions),
    vscode.workspace.registerTextDocumentContentProvider("secondme-proposed", app.proposals),
    vscode.languages.registerCodeActionsProvider({ scheme: "file" }, { provideCodeActions: fixActions },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    vscode.window.onDidChangeActiveTextEditor(() => app.showSelection()),
    vscode.window.onDidChangeTextEditorSelection(() => app.showSelection()),
    app.connection.changed.event(() => app.reconnect()),

    command("openChat", () => app.focus()),
    command("openTab", () => app.openTab()),
    command("newChat", () => app.newChat()),
    command("history", () => app.pickChat(app.current())),
    command("openSaved", (item) => app.openSaved(item.id)),
    command("deleteSaved", (item) => app.deleteSaved(item)),
    command("refreshSessions", () => app.sessions.refresh()),
    command("blur", () => vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup")),
    command("addToChat", (uri, uris) => app.addToChat(uri, uris)),
    command("askAboutSelection", () => app.prefill("Explain the selected code")),
    command("fixProblem", (text) => app.prefill(text)),
    command("acceptChange", (uri) => app.proposals.answer(uri, true)),
    command("rejectChange", (uri) => app.proposals.answer(uri, false)),
    command("signIn", () => app.focus()),
    command("signOut", () => app.connection.signOut()),
    command("setToken", () => app.connection.setToken()),
    command("openApp", async () => vscode.env.openExternal(vscode.Uri.parse((await app.connection.get()).server))),
    command("allowedCommands", () => app.showAllowedCommands()),
    command("showLogs", () => app.output.show()),
    command("closeChatSidebar", () => vscode.commands.executeCommand("workbench.action.closeSidebar")), // the other places have their own X
  );
  return context.extensionMode === vscode.ExtensionMode.Test ? { app, chat: app.side } : undefined; // for integration/index.js
}

function deactivate() {}

class App {
  constructor(context) {
    this.context = context;
    this.output = vscode.window.createOutputChannel("SecondMe");
    this.connection = new Connection(context);
    this.sessions = new Sessions(this.connection);
    this.proposals = new Proposals();
    this.status = vscode.window.createStatusBarItem("secondme.status", vscode.StatusBarAlignment.Right, 100);
    this.status.name = "SecondMe";
    this.status.command = "secondme.openChat";
    this.side = new Chat(this, context.workspaceState.get(LAST_CHAT));
    this.tabs = new Map(); // chat -> its editor tab
    this.last = this.side; // the chat that was used last
    this.updated();
    this.status.show();
  }

  // ---- the places a chat can be in ----

  resolveWebviewView(view) {
    this.dress(view.webview);
    this.side.attach({ webview: view.webview, show: (quiet) => view.show(quiet), title: () => {}, column: () => undefined });
    view.onDidChangeVisibility(() => { if (view.visible) this.last = this.side; });
    view.onDidDispose(() => { this.side.place = null; });
  }

  openTab(saved) {
    const panel = vscode.window.createWebviewPanel(TAB, "SecondMe", vscode.ViewColumn.Active, { retainContextWhenHidden: true });
    return this.addTab(panel, saved);
  }

  addTab(panel, saved) {
    const chat = new Chat(this, saved);
    this.dress(panel.webview);
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, "media", "logo.svg");
    chat.attach({
      webview: panel.webview,
      show: (quiet) => panel.reveal(panel.viewColumn, quiet),
      title: (text) => { panel.title = text || "SecondMe"; },
      // a diff goes next to the chat, not over it
      column: () => (panel.visible ? (panel.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One) : undefined),
    });
    this.tabs.set(chat, panel);
    this.last = chat;
    panel.onDidChangeViewState(() => { if (panel.active) this.last = chat; });
    panel.onDidDispose(() => {
      this.tabs.delete(chat);
      if (this.last === chat) this.last = this.side;
      chat.close();
      this.updated();
    });
    return chat;
  }

  dress(webview) {
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")] };
    webview.html = page(webview, this.context.extensionUri);
  }

  // The chat the person means: the one used last, if it can still be seen.
  current() {
    return this.tabs.get(this.last)?.visible ? this.last : this.side;
  }

  // Shows a chat and puts the cursor in it. "Open in: tab" (setting) opens one when there is none yet.
  async focus() {
    const inTab = vscode.workspace.getConfiguration("secondme").get("openIn") === "tab";
    let chat = this.current();
    if (chat === this.side && inTab) chat = [...this.tabs.keys()].pop() || this.openTab();
    if (chat === this.side) await vscode.commands.executeCommand(`${VIEW}.focus`);
    else await chat.place.show(false);
    await this.loaded(chat);
    chat.post({ type: "focus" });
    return chat;
  }

  // A page that was just made hears nothing before its script runs.
  async loaded(chat) {
    for (let i = 0; i < 100 && !chat.loaded; i++) await new Promise((resolve) => setTimeout(resolve, 30));
  }

  async newChat() {
    const chat = await this.focus();
    chat.newChat();
  }

  async openSaved(id) {
    const open = [this.side, ...this.tabs.keys()].find((chat) => chat.conversationId === id);
    if (open) return open === this.side ? vscode.commands.executeCommand(`${VIEW}.focus`) : open.place.show(false);
    if (this.current().state !== "idle") return this.openTab(id); // the other chat is still working
    return (await this.focus()).openChat(id);
  }

  async deleteSaved(item) {
    const sure = await vscode.window.showWarningMessage(`Delete the chat “${item.title}”?`, { modal: true }, "Delete");
    if (!sure) return;
    try {
      await this.sessions.remove(item.id);
      this.forget(item.id);
    } catch (error) {
      vscode.window.showErrorMessage(`SecondMe: ${error.message}`);
    }
  }

  forget(id) {
    for (const chat of [this.side, ...this.tabs.keys()]) if (chat.conversationId === id) chat.newChat();
  }

  pickChat(chat) {
    return this.sessions.pick(chat.conversationId, (id) => chat.openChat(id), (id) => this.forget(id));
  }

  // ---- from the editor into the chat ----

  async prefill(text, insert = false) {
    const chat = await this.focus();
    chat.post({ type: "prefill", text, insert });
  }

  // "@src/app.py:10-20 " for the selection, or the files picked in the Explorer.
  addToChat(uri, uris) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) return undefined;
    const picked = uris?.length ? uris : uri instanceof vscode.Uri ? [uri] : [];
    const active = files.selection();
    const own = active && (!picked.length || (picked.length === 1 && files.relative(root, picked[0]) === active.file));
    const named = own ? [active.start ? `${active.file}:${active.start}-${active.end}` : active.file] : picked.map((file) => files.relative(root, file));
    const inside = named.filter((name) => name && !name.startsWith(".."));
    if (!inside.length) return undefined;
    return this.prefill(inside.map((name) => (/\s/.test(name) ? `@"${name}" ` : `@${name} `)).join(""), true);
  }

  showSelection() {
    clearTimeout(this.selectionTimer);
    this.selectionTimer = setTimeout(() => {
      // Focus in the chat itself is no editor: what was selected before stays.
      for (const chat of [this.side, ...this.tabs.keys()]) chat.showSelection();
    }, 100);
  }

  // ---- what is going on: status bar, the chat to open again ----

  updated() {
    const chats = [this.side, ...this.tabs.keys()];
    const asking = chats.some((chat) => chat.state === "asking");
    const running = chats.some((chat) => chat.state === "running");
    this.status.text = asking ? "$(bell-dot) SecondMe" : running ? "$(loading~spin) SecondMe" : "$(comment-discussion) SecondMe";
    this.status.tooltip = asking ? "SecondMe is waiting for your answer" : running ? "SecondMe is working" : "Open SecondMe";
    this.status.backgroundColor = asking ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    if (this.side.conversationId || !this.side.saved) this.context.workspaceState.update(LAST_CHAT, this.side.conversationId || undefined);
  }

  reconnect() {
    for (const chat of [this.side, ...this.tabs.keys()]) if (chat.place) chat.showConnection();
    this.sessions.refresh();
  }

  showAllowedCommands() {
    const key = "secondme.allowedCommands";
    const commands = () => this.context.workspaceState.get(key, []);
    const trash = { iconPath: new vscode.ThemeIcon("trash"), tooltip: "Ask again before running it" };
    const pick = vscode.window.createQuickPick();
    const draw = () => {
      pick.items = commands().map((label) => ({ label, buttons: [trash] }));
      pick.placeholder = pick.items.length ? "Commands SecondMe runs without asking in this project" : "No commands are always allowed in this project";
    };
    draw();
    pick.onDidTriggerItemButton(async ({ item }) => {
      await this.context.workspaceState.update(key, commands().filter((c) => c !== item.label));
      draw();
    });
    pick.onDidHide(() => pick.dispose());
    pick.show();
  }
}

// The changes that wait for an answer: diff tabs show the new text from memory, with ✓ and ✗ in the title bar.
class Proposals {
  constructor() {
    this.open = new Map(); // uri -> { text, decide }
    this.seq = 0;
  }

  add(rel, text, decide) {
    const uri = vscode.Uri.from({ scheme: "secondme-proposed", path: `/${rel}`, query: `p${++this.seq}` });
    this.open.set(uri.toString(), { text, decide });
    return uri;
  }

  remove(uri) {
    this.open.delete(uri.toString());
  }

  provideTextDocumentContent(uri) {
    return this.open.get(uri.toString())?.text || "";
  }

  answer(uri, ok) {
    const shown = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const target = uri instanceof vscode.Uri ? uri : shown instanceof vscode.TabInputTextDiff ? shown.modified : null;
    this.open.get(String(target))?.decide(ok);
  }
}

// The light bulb on an error: "Fix with SecondMe".
function fixActions(document, _range, context) {
  if (!context.diagnostics.length) return [];
  const action = new vscode.CodeAction("Fix with SecondMe", vscode.CodeActionKind.QuickFix);
  action.diagnostics = [...context.diagnostics];
  const file = vscode.workspace.asRelativePath(document.uri, false);
  const problems = context.diagnostics.map((d) => `${file}:${d.range.start.line + 1}: ${d.message}`);
  action.command = { command: "secondme.fixProblem", title: "Fix with SecondMe", arguments: [`Fix ${problems.length === 1 ? "this problem" : "these problems"}:\n${problems.join("\n")}`] };
  return [action];
}

module.exports = { activate, deactivate };
