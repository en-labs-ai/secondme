// Runs inside the chat's page (integration/panel.js): plays host/chat.js and checks what is drawn and sent back.

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
const say = async (type, more = {}) => { window.postMessage({ type, ...more }, "*"); await pause(); };
const last = (type) => posted.filter((m) => m.type === type).at(-1);
const all = (selector) => [...document.querySelectorAll(selector)];
const seen = (el) => Boolean(el) && getComputedStyle(el).display !== "none" && el.getClientRects().length > 0;
const press = async (key, more = {}, target = input) => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more }));
  await pause();
};
const write = async (text) => { input.value = text; input.setSelectionRange(text.length, text.length); input.dispatchEvent(new Event("input")); await pause(); };
const MODELS = [{ id: "m1", name: "Qwen Coder", model: "qwen3-coder", default: true }, { id: "m2", name: "Claude", model: "claude-opus-5-6", default: false }];
const DIFF = [["@", "line 40"], [" ", "def login(user):"], ["-", "    return None"], ["+", "    return find(user) or None"], [" ", ""]];

async function begin() {
  await say("settings", { mode: "ask", effort: "", model: "" });
  await say("models", { models: MODELS });
  await say("connection", { state: "ok", server: "http://127.0.0.1:8765" });
  await say("selection", { on: true, file: "src/auth/login.py", start: 40, end: 44 });
}

const tests = {
  async "the order things happen in stays"(ok) {
    await say("user", { text: "fix the login bug" });
    await say("status", { running: true });
    await say("think", { text: "The bug may be in " });
    ok(/Thinking/.test(all(".thinking")[0].textContent));
    await say("think", { text: "login()." });
    await say("token", { text: "I'll look " });
    await say("token", { text: "at the **login**." });
    await say("turn");
    await say("step", { id: "t1", verb: "Read", target: "src/auth/login.py", path: "src/auth/login.py", state: "run" });
    await say("step", { id: "t1", verb: "Read", target: "src/auth/login.py", path: "src/auth/login.py", state: "ok", summary: "120 lines" });
    await say("diff", { path: "src/auth/login.py", stat: "+1 −1 lines", lines: DIFF });
    await say("command", { id: "c1", command: "pytest -q", output: "", state: "running" });
    await say("command", { id: "c1", command: "pytest -q", output: "12 passed", state: "done", code: 0 });
    await say("token", { text: "Fix" });
    await say("answer", { text: "Fixed.", tokens: 12000 });
    await say("status", { running: false });
    const kinds = all(".turn > *").map((el) => ["thinking", "text", "step", "diff", "command"].find((k) => el.classList.contains(k)));
    ok(kinds.join() === "thinking,text,step,diff,command,text", kinds);
    const [first, second] = all(".turn > .text");
    ok(first.innerHTML === "<p>I'll look at the <strong>login</strong>.</p>" && second.textContent === "Fixed.", [first.innerHTML, second.innerHTML]);
    ok(all(".thinking > div")[0].textContent === "The bug may be in login()." && /^Thought/.test(all(".thinking")[0].textContent) && !all(".thinking")[0].open);
    ok(all(".step").length === 1 && /Read src\/auth\/login\.py 120 lines/.test(all(".step")[0].textContent), all(".step").map((e) => e.textContent));
    ok(all(".card.command").length === 1 && /12 passed/.test(all(".card.command")[0].textContent) && /exit 0/.test(all(".card.command")[0].textContent));
    ok($("tokens").textContent === "12k tokens");
  },

  async "text that turns out to be thinking moves there"(ok) {
    await say("token", { text: "Hmm, let me see" });
    await say("thought");
    await say("token", { text: "Answer" });
    await say("answer", { text: "Answer" });
    ok(all(".turn > .text").length === 1 && all(".thinking > div")[0].textContent === "Hmm, let me see", all(".turn")[0].innerHTML);
  },

  async "an answer that wasn't streamed is shown once"(ok) {
    await say("answer", { text: "All at once" });
    await say("text", { text: "From the history" });
    await say("step", { id: "h1", verb: "Read", target: "a", state: "ok" });
    await say("answer", { text: "Last" });
    ok(all(".turn > .text").map((e) => e.textContent).join("|") === "All at once|From the history|Last", all(".turn").map((e) => e.innerHTML));
  },

  async "working: the status line, Stop and Escape"(ok) {
    ok(!seen($("stop")) && !seen($("working")) && seen($("send")));
    await say("status", { running: true });
    ok(seen($("stop")) && seen($("working")) && !seen($("send")));
    ok($("workingText").textContent === "Working…" && /^\d+s$/.test($("workingTime").textContent), $("working").textContent);
    await write("one more thing");
    ok(seen($("send")) && seen($("stop")));
    await press("Enter");
    ok(last("send").text === "one more thing" && input.value === "");
    await press("Escape");
    ok(last("stop"));
    await say("status", { running: false });
    ok(!seen($("stop")) && !seen($("working")));
  },

  async "a change is asked about with its diff; edits can be accepted from now on"(ok) {
    await say("approval", { id: "a1", kind: "edit", title: "Change src/a.py?", detail: "+1 −1", lines: DIFF });
    ok(all(".approval .dl.add").length === 1 && all(".approval .dl.del").length === 1);
    ok(all(".approval button").map((b) => b.textContent).join("|") === "1Yes|2Yes, and don't ask again for edits|3No", all(".approval button").map((b) => b.textContent));
    await write("x");
    await press("2");
    ok(!last("decide")); // a digit in the text is no answer
    await write("");
    await press("2");
    ok(last("decide").id === "a1" && last("decide").ok && last("decide").always, last("decide"));
    await say("decided", { id: "a1", ok: true, always: true });
    ok(!all(".approval").length); // the change itself follows
  },

  async "a no can come with a reason"(ok) {
    await say("status", { running: true });
    await say("approval", { id: "a2", kind: "command", title: "Run this command?", detail: "rm -rf <b>build</b>" });
    ok($("workingText").textContent === "Waiting for your answer" && all(".approval pre")[0].textContent === "rm -rf <b>build</b>");
    ok(all(".approval button").map((b) => b.textContent).join("|") === "1Run|2Always allow|3Don't run");
    const note = all(".approval .note")[0];
    note.value = "use make clean";
    await press("Enter", {}, note);
    ok(last("decide").ok === false && last("decide").note === "use make clean");
    await say("decided", { id: "a2", ok: false });
    ok(/Rejected/.test(all(".approval.done")[0].textContent) && !all(".approval button").length);
    await say("approval", { id: "a3", kind: "read", title: "Let SecondMe read .env?", detail: "It may hold passwords." });
    ok(all('.approval[data-id="a3"] button').length === 2); // never "always" for secrets
    await say("status", { running: false });
  },

  async "questions: one choice, several, or own words"(ok) {
    const options = [{ label: "SQLite", description: "one file" }, { label: "Postgres", description: "" }];
    await say("question", { id: "q1", question: "Which database?", options, multiple: false });
    await press("1");
    ok(JSON.stringify(last("decide").picked) === '["SQLite"]' && last("decide").ok, last("decide"));
    await say("decided", { id: "q1", ok: true, picked: ["SQLite"], other: "" });
    ok(/✓ SQLite/.test(all(".question.done")[0].textContent));
    await say("question", { id: "q2", question: "Which tests?", options, multiple: true });
    const card = document.querySelector('[data-id="q2"]');
    card.querySelectorAll(".option").forEach((el) => el.click());
    card.querySelectorAll(".option")[0].click();
    card.querySelector(".note").value = "and speed";
    card.querySelector(".done").click();
    ok(JSON.stringify(last("decide").picked) === '["Postgres"]' && last("decide").other === "and speed", last("decide"));
    await say("question", { id: "q3", question: "Sure?", options, multiple: false });
    document.querySelector('[data-id="q3"] .skip').click();
    ok(last("decide").id === "q3" && last("decide").ok === false);
    await say("answered", { question: "Old question?", answer: "The user picked: A" });
    ok(/Old question\?A$/.test(all(".question").at(-1).textContent));
  },

  async "the to-do list"(ok) {
    ok(!seen($("todos")));
    await say("status", { running: true });
    await say("todos", { todos: [{ content: "Read", status: "completed" }, { content: "Fix <it>", status: "in_progress" }, { content: "Test", status: "pending" }] });
    ok(/1\/3 Fix <it>/.test($("todos").textContent) && all("#todos li").length === 3, $("todos").textContent);
    await pause(550);
    ok($("workingText").textContent === "Fix <it>…", $("workingText").textContent);
    await say("todos", { todos: [{ content: "Read", status: "completed" }] });
    ok(/All done/.test($("todos").textContent) && !document.querySelector("#todos details").open);
    await say("status", { running: false });
    await say("user", { text: "next" });
    ok(!seen($("todos")));
  },

  async "messages sent meanwhile say what became of them"(ok) {
    await say("user", { text: "go" });
    await say("status", { running: true });
    await say("step", { id: "s1", verb: "Read", target: "a", state: "ok" });
    await say("user", { text: "also this", id: "u1", queued: true });
    await say("user", { text: "and that", id: "u2", queued: true });
    ok(all(".turn .msg.user").length === 2);
    await say("joined", { id: "u1" });
    await say("dropped", { ids: ["u2"] });
    ok(/has read it/.test(document.querySelector('[data-id="u1"]').textContent) && /Not sent/.test(document.querySelector('[data-id="u2"]').textContent));
    await say("step", { id: "s2", verb: "Read", target: "b", state: "ok" });
    ok(all(".turn").length === 1);
    await say("status", { running: false });
  },

  async "not connected: sign in, and the text stays"(ok) {
    await say("connection", { state: "signin", server: "http://127.0.0.1:8765" });
    const field = (name) => $("connect").querySelector(`[name=${name}]`);
    ok(seen($("connect")) && field("server").value === "http://127.0.0.1:8765" && field("password").type === "password");
    await write("my long question");
    await press("Enter");
    ok(!last("send") && input.value === "my long question");
    field("email").value = "me@example.com";
    field("password").value = "secret";
    await say("connection", { state: "signin", server: "http://127.0.0.1:8765" }); // asked again: what was typed stays
    $("connect").querySelector("form").requestSubmit();
    ok(last("connect").action === "signin" && last("connect").password === "secret" && last("connect").email === "me@example.com", last("connect"));
    ok($("connect").querySelector("button").disabled);
    await say("connectError", { text: "Wrong password" });
    ok(/Wrong password/.test($("connect").textContent) && !$("connect").querySelector("button").disabled);
    await say("connection", { state: "offline", server: "http://127.0.0.1:8765", canStart: true });
    ok(/Start SecondMe/.test($("connect").textContent));
    $("connect").querySelector("button").click();
    ok(last("connect").action === "start");
    await say("connection", { state: "ok" });
    ok(!seen($("connect")) && !$("connect").innerHTML);
    await press("Enter");
    ok(last("send").text === "my long question");
  },

  async "pickers: mode, thinking, model"(ok) {
    ok($("modelLabel").textContent === "Qwen Coder" && $("modeLabel").textContent === "Ask before edits");
    await press("Tab", { shiftKey: true });
    ok(last("settings").mode === "acceptEdits" && $("modeLabel").textContent === "Edit automatically");
    $("modelButton").click();
    ok(seen(menu) && all("#menu .item").length === 2);
    all("#menu .item")[1].click();
    ok(last("settings").model === "m2" && $("modelLabel").textContent === "Claude" && !seen(menu));
    $("modelButton").click();
    all("#menu .item")[0].click();
    ok(last("settings").model === ""); // the default model stays the default when an admin changes it
    $("effortButton").click();
    all("#menu .item").find((i) => /High/.test(i.textContent)).click();
    ok(last("settings").effort === "high" && $("effortLabel").textContent === "High");
    $("modeButton").click();
    await press("Escape", {}, document.activeElement);
    ok(!seen(menu));
    ok($("selection").textContent === "5 lines");
    $("selection").click();
    ok(last("withEditor").on === false);
  },

  async "/ commands and @ files"(ok) {
    await write("/pl");
    ok(seen(slash) && all("#slash .cmd").length === 1);
    await press("Enter");
    ok(last("settings").mode === "plan" && input.value === "");
    await write("/review");
    await press("Enter");
    ok(last("send").text === "/review");
    await write("look at @log");
    ok(last("files").query === "log");
    await say("files", { query: "old", files: ["wrong.py"] });
    ok(!seen(slash));
    await say("files", { query: "log", files: ["src/auth/login.py", "my docs/log file.md"] });
    await press("ArrowDown");
    await press("Enter");
    ok(input.value === 'look at @"my docs/log file.md" ', input.value);
    await write("mail me@example.com");
    ok(last("files").query === "log" && !seen(slash));
    await write("fix ");
    await say("prefill", { text: "@src/a.py:1-3 ", insert: true });
    ok(input.value === "fix @src/a.py:1-3 ", input.value);
  },

  async "earlier messages with the arrow keys"(ok) {
    await say("user", { text: "first" });
    await say("user", { text: "second" });
    await press("ArrowUp");
    await press("ArrowUp");
    ok(input.value === "first", input.value);
    await press("ArrowDown");
    await press("ArrowDown");
    ok(input.value === "");
    await write("typed");
    await press("ArrowUp");
    ok(input.value === "typed"); // never over what was typed
  },

  async "links, copy, undo"(ok) {
    await say("answer", { text: "See src/a.py:42 and `b/c.py`.\n\n```py\nx = 1 < 2\n```\n<img src=x onerror=alert(1)>" });
    all(".text a.file")[0].click();
    ok(last("open").path === "src/a.py" && last("open").line === 42);
    ok(!document.querySelector(".text img"));
    document.querySelector(".copy").click();
    ok(last("copy").text === "x = 1 < 2");
    await say("diff", { path: "src/a.py", stat: "+1", lines: DIFF });
    const card = document.querySelector(".card.diff");
    card.querySelector("a.file").click();
    ok(last("open").line === 0 && card.open);
    await say("changes", { id: "r1", files: ["src/a.py", "b.py"] });
    document.querySelector(".changes button").click();
    ok(last("undo").id === "r1");
    await say("undone", { id: "r1", restored: [], skipped: [{ path: "b.py", reason: "it has unsaved changes" }] });
    ok(document.querySelector(".changes button"));
    await say("undone", { id: "r1", restored: ["src/a.py"], skipped: [{ path: "b.py", reason: "it changed since" }] });
    ok(/Undone: src\/a\.py/.test(document.querySelector(".changes").textContent) && all(".changes .result").length === 1 && !document.querySelector(".changes button"));
  },

  async "scrolling up stays there; the button goes back down"(ok) {
    for (let i = 0; i < 30; i++) await say("notice", { text: `line ${i}\n`.repeat(3) });
    const end = () => log.scrollHeight - log.scrollTop - log.clientHeight;
    ok(end() < 5 && !seen($("jump")), end());
    await pause(150);
    log.scrollTop = 0;
    await pause(150);
    await say("notice", { text: "new" });
    ok(log.scrollTop === 0 && seen($("jump")), log.scrollTop);
    $("jump").click();
    await pause();
    ok(end() < 5 && !seen($("jump")), end());
  },

  async "after a plan: go ahead"(ok) {
    await say("answer", { text: "1. Do it", plan: true });
    ok(all(".plan-actions button").length === 3);
    await press("1");
    ok(last("send").mode === "acceptEdits" && last("settings").mode === "acceptEdits" && !all(".plan-actions").length, last("send"));
  },

  async "a new chat is empty, recent chats open, the chat is remembered"(ok) {
    await say("chat", { id: "c9" });
    await write("draft");
    ok(state.chat === "c9" && state.draft === "draft", state);
    await say("clear");
    await say("recent", { chats: [{ id: "c1", title: "Fix <b>login</b>", when: "5 min ago" }] });
    ok(seen($("welcome")) && document.querySelector("button.recent span").textContent === "Fix <b>login</b>");
    document.querySelector("button.recent").click();
    ok(last("openChat").id === "c1");
  },
};

async function runTests() {
  const lines = [];
  const errors = [];
  window.addEventListener("error", (event) => errors.push(event.message));
  await pause(50);
  if (!last("ready")) errors.push("the page did not say it is ready");
  for (const [name, test] of Object.entries(tests)) {
    await say("clear");
    await write("");
    await begin();
    posted.length = 0;
    errors.length && lines.push(...errors.splice(0).map((e) => `FAIL ${e}`));
    let check = 0;
    try {
      await test((good, extra) => { check++; if (!good) throw new Error(`check ${check}: ${JSON.stringify(extra) ?? ""}`); });
      if (errors.length) throw new Error(errors.splice(0).join("; "));
      lines.push(`ok   ${name}`);
    } catch (error) {
      lines.push(`FAIL ${name}: ${error.message}`);
      errors.length = 0;
      await say("status", { running: false });
    }
  }
  const failed = lines.filter((line) => line.startsWith("FAIL")).length;
  await fetch("/report", { method: "POST", body: `${lines.join("\n")}\n${lines.length - failed} passed, ${failed} failed` });
}

// ---- for pictures of the page (SHOTS) ----

const scenes = {
  async welcome() {
    await begin();
    await say("recent", { chats: [{ id: "1", title: "Fix the discount for orders of 1000 TL", when: "5 min ago" }, { id: "2", title: "Add tests for the stock check", when: "2 h ago" }] });
  },
  async work() {
    await begin();
    await say("user", { text: "The discount isn't applied at exactly 1000 TL. Fix it and run the tests." });
    await say("status", { running: true });
    await say("think", { text: "The limit is probably checked with > instead of >=." });
    await say("token", { text: "I'll look at how the discount is calculated." });
    await say("step", { id: "1", verb: "Search", target: "discount", state: "ok", summary: "6 matches in 3 files" });
    await say("step", { id: "2", verb: "Read", target: "shop/prices.py", path: "shop/prices.py", state: "ok", summary: "48 lines" });
    await say("token", { text: "The check in shop/prices.py:21 uses `>`, so exactly 1000 TL gets no discount." });
    await say("diff", { path: "shop/prices.py", stat: "+1 −1 lines", lines: [["@", "line 20"], [" ", "def discount(total):"], ["-", "    if total > LIMIT:"], ["+", "    if total >= LIMIT:"], [" ", "        return total * RATE"]] });
    await say("step", { id: "3", verb: "Read", target: "tests/old.py", path: "tests/old.py", state: "error", detail: "No such file: tests/old.py" });
    await say("command", { id: "c", command: "python -m pytest -q", output: "........\n8 passed in 0.12s", state: "done", code: 0 });
    await say("todos", { todos: [{ content: "Find the discount rule", status: "completed" }, { content: "Fix the limit", status: "completed" }, { content: "Add a test for exactly 1000 TL", status: "in_progress" }] });
    await say("token", { text: "All tests pass. Now a test for the limit itself:\n\n```python\ndef test_limit():  # exactly 1000 TL\n    assert discount(1000) == 100\n```" });
    await say("tokens", { tokens: 18400 });
  },
  async ask() {
    await begin();
    await say("user", { text: "Fix the limit" });
    await say("status", { running: true });
    await say("token", { text: "The limit has to include 1000 TL itself." });
    await say("approval", { id: "a", kind: "edit", title: "Change shop/prices.py?", detail: "", lines: [["@", "line 20"], [" ", "def discount(total):"], ["-", "    if total > LIMIT:"], ["+", "    if total >= LIMIT:"]] });
    await say("approval", { id: "b", kind: "command", title: "Run this command?", detail: "python -m pytest -q" });
  },
  async question() {
    await begin();
    await say("user", { text: "Save the orders somewhere" });
    await say("status", { running: true });
    await say("question", { id: "q", question: "Where should the orders be saved?", multiple: false,
      options: [{ label: "SQLite", description: "One file, nothing to install" }, { label: "PostgreSQL", description: "For many users at the same time" }] });
  },
  async signin() {
    await say("connection", { state: "signin", server: "http://127.0.0.1:8765" });
  },
  async narrow() {
    await scenes.ask();
    await say("status", { running: false });
    document.getElementById("modeButton").click();
  },
};
