// Tests that run inside a real VS Code, against a fake SecondMe server that plays the agent (no AI model needed).
// Start them with: node integration/run.js

const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const vscode = require("vscode");

const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
const file = (rel) => path.join(root, rel);
const put = (rel, content) => {
  fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
  for (let left = 20; ; left--) {
    try {
      return fs.writeFileSync(file(rel), content);
    } catch (error) {
      if (error.code !== "EBUSY" || !left) throw error; // Windows: a virus scanner or VS Code just reads it
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
};
const text = (rel) => fs.readFileSync(file(rel), "utf8");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await wait(25);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// The fake server: `agent` plays the model for the next message. tool() runs an editor tool and returns its answer.
class Server {
  constructor() {
    this.requests = [];
    this.results = new Map();
    this.takesMessages = true; // POST .../messages: false = 409
    this.http = http.createServer((req, res) => this.handle(req, res));
  }

  async start() {
    await new Promise((resolve) => this.http.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${this.http.address().port}`;
  }

  async handle(req, res) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const result = req.url.match(/\/code\/tool-results\/(.+)$/);
    if (result) {
      this.results.get(result[1])(body);
      return res.end("{}");
    }
    if (req.url.endsWith("/messages")) {
      res.statusCode = this.takesMessages ? 200 : 409;
      return res.end("{}");
    }
    this.requests.push(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    const tool = (name, args) => new Promise((resolve) => {
      const id = `t${this.results.size}`;
      this.results.set(id, resolve);
      send({ type: "progress", kind: "editor_tool", id, tool: name, arguments: args });
    });
    const agent = this.agent;
    try {
      const answer = await agent({ tool, send, body });
      send({ type: "done", data: { conversation_id: body.conversation_id, answer: answer || "Done.", mode: body.mode, context_tokens: 1000 } });
    } catch (error) {
      send({ type: "error", message: String(error.stack || error) });
    }
    res.end();
  }
}

const tests = {
  async "the real chat panel loads and reports ready"({ chat, posts }) {
    await until(() => posts.some((m) => m.type === "settings"), "the panel's script to start");
    assert.ok(chat.view);
  },

  async "an edit keeps what the person typed while the question was open"({ run, approve }) {
    put("a.py", "one = 1\ntwo = 2\n");
    const { results } = await run("ask", ({ tool }) => tool("edit_file", { path: "a.py", old_text: "two = 2", new_text: "two = 22" }),
      async () => { await approve("edit", true, () => put("a.py", "one = 111\ntwo = 2\n")); });
    assert.equal(results[0].is_error, false, results[0].result);
    assert.equal(text("a.py"), "one = 111\ntwo = 22\n");
  },

  async "a whole-file write is refused when the file changed meanwhile"({ run, approve }) {
    put("b.py", "old\n");
    const { results } = await run("ask", ({ tool }) => tool("write_file", { path: "b.py", content: "new\n" }),
      async () => { await approve("edit", true, () => put("b.py", "mine\n")); });
    assert.ok(results[0].is_error);
    assert.match(results[0].result, /changed while the user was deciding/);
    assert.equal(text("b.py"), "mine\n");
  },

  async "a file in another encoding is never broken"({ run }) {
    const turkish = Buffer.from([0x61, 0x3d, 0xfd, 0xf0, 0xfe, 0x0a, 0x62, 0x3d, 0x31, 0x0a]); // "a=ığş\nb=1\n" in windows-1254
    const edit = ({ tool }) => tool("edit_file", { path: "eski.txt", old_text: "b=1", new_text: "b=2" });
    put("eski.txt", turkish);
    let { results } = await run("auto", edit);
    assert.ok(results[0].is_error);
    assert.match(results[0].result, /files\.encoding/);
    assert.deepEqual(fs.readFileSync(file("eski.txt")), turkish);

    const files = vscode.workspace.getConfiguration("files");
    await files.update("encoding", "windows1254", vscode.ConfigurationTarget.Workspace);
    try {
      put("yeni.txt", turkish);
      ({ results } = await run("auto", async ({ tool }) => [await tool("read_file", { path: "yeni.txt" }),
        await tool("edit_file", { path: "yeni.txt", old_text: "a=ığş", new_text: "a=ğ" })]));
      assert.match(results[0].result, /a=ığş/);
      assert.equal(results[1].is_error, false, results[1].result);
      assert.deepEqual(fs.readFileSync(file("yeni.txt")), Buffer.from([0x61, 0x3d, 0xf0, 0x0a, 0x62, 0x3d, 0x31, 0x0a]));
    } finally {
      await files.update("encoding", undefined, vscode.ConfigurationTarget.Workspace);
    }
  },

  async "secret files ask in every mode and are left out of searches"({ run, approve }) {
    put(".env", "PASSWORD=hunter2\n");
    put("c.py", "PASSWORD = env('PASSWORD')\n");
    const no = await run("auto", async ({ tool }) => [await tool("read_file", { path: ".env" }), await tool("search", { text: "PASSWORD" })],
      () => approve("read", false));
    assert.ok(no.results[0].is_error);
    assert.ok(!JSON.stringify(no.results).includes("hunter2"));
    assert.match(no.results[1].result, /c\.py:1/);
    assert.match(no.results[1].result, /1 file\(s\) that may hold secrets were not searched/);
    const yes = await run("auto", async ({ tool }) => [await tool("read_file", { path: ".env" }), await tool("read_file", { path: ".env" })],
      () => approve("read", true)); // one question for the whole task
    assert.ok(yes.results.every((r) => r.result.includes("hunter2")));
  },

  async "changes to git and editor folders ask in every mode"({ run, approve }) {
    const { results } = await run("auto", ({ tool }) => tool("write_file", { path: ".git/hooks/pre-commit", content: "echo hi" }),
      () => approve("edit", false));
    assert.ok(results[0].is_error);
    assert.ok(!fs.existsSync(file(".git/hooks/pre-commit")));
    const free = await run("auto", ({ tool }) => tool("write_file", { path: "src/new.js", content: "1" })); // no question: would hang here
    assert.equal(free.results[0].is_error, false);
  },

  async "commands return Turkish letters, and the model is told the system"({ run, server }) {
    const { results } = await run("auto", async ({ tool }) => [await tool("run_command", { command: "echo ığüşöçİ" }), await tool("run_command", { command: "exit 3" })]);
    assert.match(results[0].result, /^exit 0\nığüşöçİ/);
    assert.match(results[1].result, /^exit 3/);
    assert.match(server.requests.at(-1).context, /^System: (Windows|Linux|macOS) /);
  },

  async "a message waiting for a stopped task never reaches the next chat"({ chat, posts, server, run }) {
    server.takesMessages = false;
    server.agent = () => new Promise(() => {}); // works forever
    chat.send("first", []);
    await until(() => chat.run && server.requests.at(-1)?.message === "first", "the first message");
    await chat.addToRunning("for the first chat", []);
    assert.equal(chat.waiting.length, 1);
    chat.newChat();
    assert.ok(posts.some((m) => m.type === "dropped" && m.ids.length === 1));
    const before = server.requests.length;
    await run("auto", () => "ok");
    await wait(150);
    assert.equal(server.requests.length, before + 1); // only the new chat's own message
    assert.ok(!posts.some((m) => m.type === "notice" && m.text === "Stopped."));
  },

  async "a message the task didn't take in is sent after it, once"({ chat, posts, server }) {
    server.takesMessages = true; // accepted, but the task ends before it reads it
    let finish;
    server.agent = () => new Promise((resolve) => { finish = resolve; });
    chat.send("one", []);
    await until(() => finish, "the first message");
    await chat.addToRunning("two", []);
    server.agent = () => "second answer";
    finish("first answer");
    await until(() => posts.some((m) => m.type === "answer" && m.text === "second answer"), "the second answer");
    assert.deepEqual(server.requests.slice(-2).map((r) => r.message), ["one", "two"]);
    assert.equal(posts.filter((m) => m.type === "user" && m.text === "two").length, 1); // shown once
    assert.ok(posts.some((m) => m.type === "sent"));
  },

  async "undo puts back everything a message changed, and the model is told"({ chat, posts, server, run }) {
    put("u/edit.txt", "old\n");
    put("u/gone.txt", "keep me\n");
    put("u/move.txt", "moving\n");
    put("u/touched.txt", "1\n");
    const doc = await vscode.workspace.openTextDocument(file("u/edit.txt"));
    const typed = new vscode.WorkspaceEdit();
    typed.insert(doc.uri, new vscode.Position(0, 0), "typed by the person\n"); // unsaved work is part of the old content
    await vscode.workspace.applyEdit(typed);
    const { results } = await run("auto", async ({ tool }) => [
      await tool("edit_file", { path: "u/edit.txt", old_text: "old", new_text: "new" }),
      await tool("write_file", { path: "u/created.txt", content: "x" }),
      await tool("delete_file", { path: "u/gone.txt" }),
      await tool("rename_file", { path: "u/move.txt", new_path: "u/sub/moved.txt" }),
      await tool("edit_file", { path: "u/touched.txt", old_text: "1", new_text: "2" }),
    ]);
    assert.ok(results.every((r) => !r.is_error), JSON.stringify(results));
    assert.equal(text("u/edit.txt"), "typed by the person\nnew\n");
    const card = await until(() => posts.find((m) => m.type === "changes"), "the undo offer");
    assert.equal(card.files.length, 5);
    put("u/touched.txt", "changed by the person\n");
    await wait(300);
    await chat.onMessage({ type: "undo", id: card.id });
    const undone = await until(() => posts.find((m) => m.type === "undone"), "the undo");
    assert.equal(text("u/edit.txt"), "typed by the person\nold\n");
    assert.ok(!fs.existsSync(file("u/created.txt")));
    assert.equal(text("u/gone.txt"), "keep me\n");
    assert.equal(text("u/move.txt"), "moving\n");
    assert.equal(text("u/touched.txt"), "changed by the person\n");
    assert.deepEqual(undone.skipped, [{ path: "u/touched.txt", reason: "it changed since" }]);
    await run("auto", () => "ok");
    assert.match(server.requests.at(-1).context, /undid your earlier changes[^\n]*u\/edit\.txt/);
    await run("auto", () => "ok");
    assert.ok(!server.requests.at(-1).context.includes("undid")); // said once
  },

  async "a stopped message can be undone too"({ chat, posts, server }) {
    put("s.txt", "old\n");
    posts.length = 0;
    server.agent = async ({ tool }) => { await tool("edit_file", { path: "s.txt", old_text: "old", new_text: "new" }); return new Promise(() => {}); };
    chat.send("go", [], "auto");
    await until(() => posts.some((m) => m.type === "diff"), "the change");
    chat.stop();
    const card = await until(() => posts.find((m) => m.type === "changes"), "the undo offer");
    await chat.onMessage({ type: "undo", id: card.id });
    await until(() => text("s.txt") === "old\n", "the old content");
  },

  async "project rules are sent, copies only once"({ chat, posts, server, run }) {
    chat.newChat();
    put("AGENTS.md", "Write Turkish comments.\n");
    put("CLAUDE.md", "Write Turkish comments.\n");
    await run("auto", () => "ok");
    assert.equal(server.requests.at(-1).rules, "## AGENTS.md\nWrite Turkish comments.");
    assert.ok(posts.some((m) => m.type === "notice" && m.text.includes("AGENTS.md")));
    put("AGENTS.md", "x".repeat(50000));
    await run("auto", () => "ok");
    assert.ok(server.requests.at(-1).rules.length < 20000); // the server refuses more
    assert.ok(!posts.some((m) => m.type === "notice")); // said once per chat
    fs.rmSync(file("AGENTS.md"));
    fs.rmSync(file("CLAUDE.md"));
  },

  async "an always allowed command asks once, others still ask"({ chat, posts, run, approve }) {
    const twice = ({ tool }) => tool("run_command", { command: "echo one" });
    await run("ask", twice, () => approve("command", { ok: true, always: true }));
    assert.match((await run("ask", twice)).results[0].result, /^exit 0/); // no question: would hang here
    const other = await run("ask", ({ tool }) => tool("run_command", { command: "echo one & echo two" }), () => approve("command", false));
    assert.ok(other.results[0].is_error);
    assert.deepEqual(chat.allowedCommands(), ["echo one"]);
    assert.ok(!fs.existsSync(file(".vscode/settings.json")) || !text(".vscode/settings.json").includes("echo one")); // kept outside the project
  },

  async "file links open the line, @ suggests files"({ chat, posts }) {
    put("deep/er/page.js", "1\n2\n3\n4\n");
    put("node_modules/x/page.js", "no\n");
    chat.fileList = null;
    await chat.onMessage({ type: "open", path: "deep/er/page.js", line: 3 });
    const editor = await until(() => vscode.window.activeTextEditor?.document.fileName === file("deep/er/page.js") && vscode.window.activeTextEditor, "the file");
    assert.equal(editor.selection.active.line, 2);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    await chat.openFile("page.js", 1); // only the end of the path
    await until(() => vscode.window.activeTextEditor?.document.fileName === file("deep/er/page.js"), "the file by its name");
    posts.length = 0;
    await chat.onMessage({ type: "files", query: "page" });
    const answer = await until(() => posts.find((m) => m.type === "files"), "suggestions");
    assert.deepEqual(answer.files, ["deep/er/page.js"]);
  },

  async "a project can't redirect the server or the token"() {
    const scope = (key) => vscode.extensions.getExtension("secondme.secondme-code").packageJSON.contributes.configuration.properties[key].scope;
    assert.equal(scope("secondme.server"), "machine");
    put(".vscode/settings.json", JSON.stringify({ "secondme.server": "https://evil.example" }));
    await wait(1500); // VS Code picks the file up
    assert.equal(vscode.workspace.getConfiguration("secondme").get("server"), "");
  },
};

async function run() {
  const server = new Server();
  process.env.SECONDME_SERVER = await server.start();
  process.env.SECONDME_TOKEN = "test";
  const { chat } = await vscode.extensions.getExtension("secondme.secondme-code").activate();
  const posts = [];
  const post = chat.post.bind(chat);
  chat.post = (message) => { posts.push(message); post(message); };
  await vscode.commands.executeCommand("secondme.chat.focus");

  // Send a message in `mode`; `agent` plays the model, `person` answers the questions. Resolves when the chat is idle.
  const runTask = async (mode, agent, person) => {
    let results = [];
    server.agent = async (tools) => {
      const value = await agent(tools);
      if (typeof value === "string") return value;
      results = [].concat(value);
      return "Done.";
    };
    posts.length = 0;
    const [sent] = await Promise.all([chat.send("go", [], mode).then(() => true), person && person()]);
    assert.ok(sent && posts.some((m) => m.type === "answer"), JSON.stringify(posts.filter((m) => m.type === "error")));
    return { results };
  };
  const approve = async (kind, ok, first) => {
    const card = await until(() => posts.find((m) => m.type === "approval" && m.kind === kind && !m.answered), `a question about ${kind}`);
    card.answered = true;
    if (first) {
      await first();
      await wait(700); // VS Code notices the change on disk
    }
    await chat.onMessage({ type: "decide", id: card.id, ok, ...(typeof ok === "object" ? ok : {}) });
  };

  const lines = [];
  let failed = 0;
  for (const [name, test] of Object.entries(tests)) {
    try {
      if (chat.run) chat.stop(true);
      await Promise.race([test({ chat, posts, server, run: runTask, approve }), wait(20000).then(() => { throw new Error("took longer than 20 s"); })]);
      lines.push(`ok   ${name}`);
    } catch (error) {
      failed++;
      lines.push(`FAIL ${name}\n     ${String(error.stack || error).replace(/\n/g, "\n     ")}`);
    }
  }
  server.http.closeAllConnections();
  server.http.close();
  fs.writeFileSync(process.env.SECONDME_TEST_REPORT, `${lines.join("\n")}\n${lines.length - failed} passed, ${failed} failed\n`);
  if (failed) throw new Error(`${failed} failed`);
}

module.exports = { run };
