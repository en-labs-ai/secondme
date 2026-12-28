// The chat's page (side bar or editor tab). It only shows things; host/chat.js talks to SecondMe and runs the tools.
// What SecondMe says and does comes in the order it happens and stays: text, thinking, steps, changes, commands.

const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const [log, form, input, menu, slash, thumbs] = ["log", "ask", "input", "menu", "slash", "thumbs"].map($);
const send = (type, more = {}) => vscode.postMessage({ type, ...more });

const svg = (paths) => `<svg viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const ICONS = {
  ask: svg('<circle cx="12" cy="12" r="8.5"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01"/>'),
  acceptEdits: svg('<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/>'),
  auto: svg('<path d="M13 3L5 14h6l-1 7 8-11h-6l1-7z"/>'),
  plan: svg('<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>'),
  file: svg('<path d="M7 3h7l5 5v13H7zM14 3v5h5"/>'),
  hidden: svg('<path d="M4 4l16 16M9.9 5.2A9.6 9.6 0 0 1 12 5c5 0 8.5 4.5 9.5 7a13 13 0 0 1-2.7 3.9M6.3 6.8A13.5 13.5 0 0 0 2.5 12c1 2.5 4.5 7 9.5 7a9.5 9.5 0 0 0 4.3-1"/>'),
};
const MODES = {
  ask: ["Ask before edits", "You accept every change and command"],
  acceptEdits: ["Edit automatically", "Changes apply directly, commands still ask"],
  plan: ["Plan mode", "Only reads, then proposes a plan"],
  auto: ["Auto", "No questions, except for secrets and .git"],
};
const EFFORTS = {
  "": ["Default", "Thinks before it answers"], off: ["Off", "Answer without thinking"], low: ["Low", "Quick"],
  medium: ["Medium", "Balanced"], high: ["High", "Thinks harder"], xhigh: ["XHigh", "Thinks a lot"], max: ["Max", "Deepest, slowest"],
};
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const settings = { mode: "ask", effort: "", model: "" };
let models = [];
let connected = true;
let running = false;
let turn = null; // what SecondMe does for the current message: { el, text, think } (text, think: the open blocks)
let images = []; // pictures waiting to be sent: { media_type, data (base64), url }
let selection = { file: "", on: true };
let sent = []; // earlier messages, for the arrow keys
let recall = -1;

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const find = (selector, id) => log.querySelector(`${selector}[data-id="${CSS.escape(id)}"]`);

function element(className, html = "", tag = "div") {
  const el = document.createElement(tag);
  el.className = className;
  el.innerHTML = html;
  return el;
}

// ---- the list of messages ----

let following = true; // the newest message stays in view until the person scrolls up
let ownScroll = 0;

function follow() {
  if (following) {
    ownScroll = Date.now();
    log.scrollTop = log.scrollHeight;
  }
  $("jump").hidden = following;
}

log.addEventListener("scroll", () => {
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  if (atEnd) following = true;
  else if (Date.now() - ownScroll > 100) following = false;
  $("jump").hidden = following;
});
$("jump").addEventListener("click", () => { following = true; follow(); });
new ResizeObserver(follow).observe(log);

function add(el) {
  $("welcome").hidden = true;
  log.appendChild(el);
  follow();
  return el;
}

const notice = (text) => add(element("notice", esc(text)));

// The block SecondMe's work for this message goes into.
function work() {
  if (!turn) turn = { el: add(element("turn")), text: null, think: null };
  return turn;
}

// Anything but text ends the text before it, so everything stays in the order it happened.
function put(el) {
  const { el: parent } = work();
  endText();
  endThinking();
  parent.appendChild(el);
  follow();
  return el;
}

let frame = 0;
function draw() {
  frame = 0;
  if (turn?.text) turn.text.el.innerHTML = md(turn.text.raw);
  if (turn?.think) turn.think.el.lastElementChild.textContent = turn.think.raw.trim();
  follow();
}
const drawSoon = () => { frame = frame || requestAnimationFrame(draw); };

function endText() {
  if (!turn?.text) return;
  if (turn.text.raw.trim()) turn.text.el.innerHTML = md(turn.text.raw);
  else turn.text.el.remove();
  turn.text = null;
}

function endThinking() {
  if (!turn?.think) return;
  const { el, raw, since } = turn.think;
  turn.think = null;
  if (!raw.trim()) return void el.remove();
  el.lastElementChild.textContent = raw.trim();
  const seconds = Math.round((Date.now() - since) / 1000);
  el.firstElementChild.textContent = seconds > 1 ? `Thought for ${seconds} seconds` : "Thought";
  el.classList.remove("live");
}

function writeText(text) {
  endThinking();
  const block = work();
  if (!block.text) block.text = { el: block.el.appendChild(element("item text")), raw: "" };
  block.text.raw += text;
  drawSoon();
}

function writeThinking(text) {
  endText();
  const block = work();
  if (!block.think) {
    const el = element("item thinking live", "<summary>Thinking…</summary><div></div>", "details");
    block.think = { el: block.el.appendChild(el), raw: "", since: Date.now() };
  }
  block.think.raw += text;
  drawSoon();
}

// The text so far was thinking (a server that sends "…</think>" without the beginning).
function textWasThinking() {
  const raw = turn?.text?.raw || "";
  if (!raw) return;
  turn.text.el.remove();
  turn.text = null;
  writeThinking(raw);
  endThinking();
}

function answer(message) {
  endThinking();
  if (message.text.trim() !== turn?.text?.raw.trim()) { // not streamed, or not completely
    turn?.text?.el.remove();
    if (turn) turn.text = null;
    writeText(message.text);
  }
  endText();
  turn = null;
  if (message.tokens) showTokens(message.tokens);
  if (message.plan) planButtons();
}

function step({ id, verb, target, path, state, summary, detail }) {
  let el = find(".step", id);
  if (!el) el = put(element("item step", '<span class="verb"></span> <span class="target"></span> <span class="dim summary"></span><div class="detail"></div>'));
  el.dataset.id = id;
  el.classList.remove("run", "ok", "error");
  el.classList.add(state);
  if (verb) {
    el.querySelector(".verb").textContent = verb;
    el.querySelector(".target").innerHTML = path ? fileLink(esc(path), "", esc(target)) : esc(target || "");
  }
  if (summary) el.querySelector(".summary").textContent = summary;
  el.querySelector(".detail").textContent = detail || "";
  follow();
}

function userMessage({ text, images: pictures = [], id, queued }) {
  const shown = pictures.map((i) => `<img src="data:${esc(i.media_type)};base64,${esc(i.data)}" alt="">`).join("");
  const el = element("msg user", esc(text) + (shown ? `<div class="pictures">${shown}</div>` : "")
    + (queued ? `<div class="queued dim">Queued: SecondMe reads it at its next step</div>` : ""));
  if (id) el.dataset.id = id;
  if (!queued) { // a queued message belongs to the work that is going on
    endThinking();
    endText();
    turn = null;
    if ($("todos").classList.contains("done")) $("todos").hidden = true;
  }
  if (sent.at(-1) !== text) sent.push(text);
  recall = -1;
  following = true;
  if (queued && turn) put(el);
  else add(el);
}

function queuedNote(id, text) {
  const note = find(".msg.user", id)?.querySelector(".queued");
  if (text) { if (note) note.textContent = text; } else note?.remove();
}

// ---- cards: changes, commands, pictures ----

const diffRows = (lines) => lines.map(([kind, line]) => (kind === "@" ? `<div class="dl gap">${esc(line)}</div>`
  : `<div class="dl ${kind === "+" ? "add" : kind === "-" ? "del" : ""}"><span class="sign">${kind === " " ? "" : kind}</span>${esc(line) || " "}</div>`)).join("");

function diffCard({ lines, kind, isNew, path, stat }) {
  const card = put(element("item card diff", `<summary><span class="kind">${esc(kind || (isNew ? "Created" : "Edited"))}</span>
    <span class="path">${fileLink(esc(path), "", esc(path))}</span><span class="dim">${esc(stat)}</span></summary><div class="code">${diffRows(lines)}</div>`, "details"));
  card.open = lines.length <= 40;
  follow();
}

// Under an answer that changed files: take all of its changes back.
function changesCard({ id, files }) {
  const el = add(element("changes", `<span class="dim" title="${esc(files.join("\n"))}">${plural(files.length, "file")} changed</span>
    <button type="button" class="secondary" title="Puts back every file SecondMe edited, created, deleted or moved for this message. What commands changed stays.">Undo</button>`));
  el.dataset.id = id;
  el.querySelector("button").onclick = () => send("undo", { id });
}

function changesUndone({ id, restored, skipped }) {
  const box = find(".changes", id);
  if (!box) return;
  const left = skipped.map((s) => `<div class="dim">${esc(s.path)} was left as it is: ${esc(s.reason)}</div>`).join("");
  box.querySelectorAll(".result").forEach((el) => el.remove());
  if (restored.length) box.innerHTML = "";
  box.insertAdjacentHTML("beforeend", `<div class="result">${restored.length ? `<div>Undone: ${restored.map(esc).join(", ")}</div>` : ""}${left}</div>`);
}

function imageCard({ media_type: type, data, path }) {
  const card = put(element("item card picture", `<img src="data:${esc(type || "image/png")};base64,${esc(data)}" alt=""><div class="dim">${esc(path)}</div>`));
  card.querySelector("img").onload = follow;
}

// A command with what it prints, while it runs and after. job: it runs in the background and can be stopped here.
function commandCard({ id, command, output, state, code }, job) {
  const live = state === "running";
  const card = (id && find(".card.command", id)) || put(element("item card command", `<div class="io"><span class="tag">IN</span><code></code></div>
    <div class="io"><span class="tag">OUT</span><pre></pre></div><div class="jobbar"></div>`));
  if (id) card.dataset.id = id;
  card.classList.toggle("run", live);
  card.classList.toggle("error", !live && code !== 0);
  card.querySelector("code").textContent = command;
  const out = card.querySelector("pre");
  out.textContent = output || (live ? "…" : "(no output)");
  out.scrollTop = out.scrollHeight;
  card.querySelector(".jobbar").innerHTML = live
    ? `<span class="spin"></span>${job ? `Running in the background<button type="button" class="secondary">Stop</button>` : "Running"}`
    : `<span class="exit ${code === 0 ? "" : "bad"}">exit ${esc(code)}</span>`;
  const stop = card.querySelector(".jobbar button");
  if (stop) stop.onclick = () => send("stopJob", { id });
  follow();
}

log.addEventListener("click", (event) => {
  const copy = event.target.closest(".copy");
  if (!copy) return;
  send("copy", { text: copy.closest(".codeblock").querySelector("code").textContent });
  copy.textContent = "Copied";
  setTimeout(() => { copy.textContent = "Copy"; }, 1500);
});

function openLink(event) {
  const link = event.target.closest?.("a.file");
  if (!link || (event.type === "keydown" && event.key !== "Enter")) return;
  event.preventDefault(); // in a diff card: open the file, don't fold the card
  send("open", { path: link.dataset.path, line: Number(link.dataset.line) || 0 });
}
log.addEventListener("click", openLink);
log.addEventListener("keydown", openLink);

// ---- questions: may I do this, and which way do you want it ----

const CHOICES = { // kind -> [yes, no]
  edit: ["Yes", "No"], command: ["Run", "Don't run"], delete: ["Delete", "Keep"], rename: ["Rename", "Don't rename"],
  image: ["Save", "Discard"], read: ["Allow", "Don't read"],
};
const ALWAYS = {
  edit: ["Yes, and don't ask again for edits", "Switches to “Edit automatically”"],
  command: ["Always allow", "In this project, exactly this command. Undo it with “SecondMe: Allowed Commands”."],
};

function approvalCard({ id, kind, title, detail, lines }) {
  const [yes, no] = CHOICES[kind] || CHOICES.edit;
  const always = ALWAYS[kind];
  const card = put(element("item approval", `<div class="title">${esc(title)}</div>
    ${lines ? `<div class="code">${diffRows(lines)}</div>` : `<pre>${esc(detail)}</pre>`}
    <div class="choices"><button type="button" data-ok="1">${yes}</button>
    ${always ? `<button type="button" data-ok="1" data-always="1" class="secondary" title="${esc(always[1])}">${esc(always[0])}</button>` : ""}
    <button type="button" data-ok="" class="secondary">${no}</button></div>
    <input class="note" placeholder="Or tell SecondMe what to do instead (Enter)">`));
  card.dataset.id = id;
  const note = card.querySelector(".note");
  const decide = (ok, more) => send("decide", { id, ok, note: note.value.trim(), ...more });
  card.querySelectorAll("button").forEach((button) => { button.onclick = () => decide(Boolean(button.dataset.ok), { always: Boolean(button.dataset.always) }); });
  note.onkeydown = (event) => { if (event.key === "Enter" && note.value.trim()) decide(false); };
  numberKeys(card);
}

function questionCard({ id, question, options, multiple }) {
  const card = put(element("item approval question", `<div class="title">${esc(question)}</div>
    <div class="options">${options.map((option, i) => `<button type="button" class="option" aria-pressed="false" data-i="${i}"><span class="label">${esc(option.label)}</span>
      ${option.description ? `<span class="dim">${esc(option.description)}</span>` : ""}</button>`).join("")}</div>
    <input class="note" placeholder="Something else (Enter)">
    <div class="choices">${multiple ? '<button type="button" class="done">Send</button>' : ""}<button type="button" class="secondary skip">Decide for me</button></div>`));
  card.dataset.id = id;
  const note = card.querySelector(".note");
  const decide = (picked, ok = true) => send("decide", { id, ok, picked, other: note.value.trim() });
  const picked = () => [...card.querySelectorAll('.option[aria-pressed="true"]')].map((el) => options[el.dataset.i].label);
  card.querySelectorAll(".option").forEach((el) => {
    el.onclick = () => {
      if (!multiple) decide([options[el.dataset.i].label]);
      else el.setAttribute("aria-pressed", String(el.getAttribute("aria-pressed") !== "true"));
    };
  });
  note.onkeydown = (event) => { if (event.key === "Enter" && note.value.trim()) decide(picked()); };
  card.querySelector(".skip").onclick = () => decide([], false);
  if (multiple) card.querySelector(".done").onclick = () => decide(picked(), picked().length > 0 || note.value.trim() !== "");
  numberKeys(card);
}

// 1, 2, 3 press the card's buttons while nothing is typed.
function numberKeys(card) {
  card.querySelectorAll("button").forEach((button, i) => button.insertAdjacentHTML("afterbegin", `<kbd>${i + 1}</kbd>`));
  showWorking();
}

const openCard = () => log.querySelector(".approval:not(.done)");

document.addEventListener("keydown", (event) => {
  const typing = event.target.matches?.("input, textarea") && (event.target !== input || input.value);
  if (typing || event.ctrlKey || event.altKey || event.metaKey || !/^[1-9]$/.test(event.key)) return;
  const button = openCard()?.querySelectorAll("button")[Number(event.key) - 1];
  if (!button) return;
  event.preventDefault();
  button.click();
});

function decided({ id, ok, picked, other }) {
  const card = find(".approval", id);
  if (!card) return;
  if (ok && !card.classList.contains("question")) { // what happens now has its own card or step
    card.remove();
    return void showWorking();
  }
  card.classList.add("done");
  const said = [picked?.length ? picked.join(", ") : "", other || ""].filter(Boolean).join(" · ");
  const text = card.classList.contains("question") ? (ok ? said : "SecondMe decides") : "Rejected";
  card.querySelectorAll(".choices, .note, .options").forEach((el) => el.remove());
  card.appendChild(element("dim", `${ok ? "✓" : "✗"} ${esc(text)}`));
  showWorking();
}

// ---- after a plan: go ahead in the mode the person picks ----

function planButtons() {
  const box = add(element("plan-actions approval", `<div class="title">Go ahead with this plan?</div><div class="choices">
    <button type="button" data-mode="acceptEdits">Yes, edit automatically</button><button type="button" data-mode="ask" class="secondary">Yes, ask before each edit</button>
    <button type="button" class="secondary">No, keep planning</button></div>`));
  box.querySelectorAll("button").forEach((button) => {
    button.onclick = () => {
      box.remove();
      if (!button.dataset.mode) return input.focus();
      change({ mode: button.dataset.mode });
      return send("send", { text: "Go ahead: implement the plan.", images: [], mode: button.dataset.mode });
    };
  });
  numberKeys(box);
}

// ---- the to-do list above the input ----

function showTodos({ todos }) {
  const box = $("todos");
  const done = todos.filter((t) => t.status === "completed").length;
  const now = todos.find((t) => t.status === "in_progress");
  const all = done === todos.length;
  const open = box.querySelector("details")?.open ?? true;
  box.hidden = false;
  box.classList.toggle("done", all);
  box.innerHTML = `<details ${open && !all ? "open" : ""}><summary><span class="count">${done}/${todos.length}</span> ${esc(all ? "All done" : now ? now.content : "To do")}</summary>
    <ul>${todos.map((t) => `<li class="${esc(t.status)}">${esc(t.content)}</li>`).join("")}</ul></details>`;
  follow();
}

// ---- working: what it is doing, and for how long ----

let since = 0;
let ticking = 0;

function showWorking() {
  $("working").hidden = !running;
  $("stop").hidden = !running;
  $("send").hidden = running && !input.value.trim();
  clearInterval(ticking);
  if (!running) return;
  const tick = () => {
    const seconds = Math.floor((Date.now() - since) / 1000);
    const todo = document.querySelector("#todos:not(.done) .in_progress")?.textContent;
    $("workingText").textContent = openCard() ? "Waiting for your answer" : turn?.think ? "Thinking…" : todo ? `${todo}…` : "Working…";
    $("workingTime").textContent = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    $("working").classList.toggle("asking", Boolean(openCard()));
  };
  tick();
  ticking = setInterval(tick, 500);
}

function showTokens(count) {
  $("tokens").textContent = count ? `${count < 1000 ? "<1" : Math.round(count / 1000)}k tokens` : "";
}

// ---- not connected: sign in, or start SecondMe ----

let retry = 0;

function showConnection({ state, server, canStart, expired }) {
  const box = $("connect");
  connected = state === "ok";
  clearTimeout(retry);
  box.hidden = connected;
  form.classList.toggle("off", !connected);
  if (connected) { box.innerHTML = ""; delete box.dataset.state; return; }
  if (state !== "signin") retry = setTimeout(() => send("connect", { action: "retry" }), 4000); // it may be starting, or the account is being made
  if (box.dataset.state === state) return; // keep what was typed
  box.dataset.state = state;
  const buttons = (list) => `<div class="choices">${list.filter(Boolean).map(([action, label], i) => `<button type="${action === "signin" ? "submit" : "button"}" data-action="${action}"${i ? ' class="secondary"' : ""}>${label}</button>`).join("")}</div>`;
  box.innerHTML = `<form class="approval">${{
    offline: `<div class="title">SecondMe isn't running</div><p class="dim">Nothing answers at ${esc(server)}. ${canStart ? "" : "Start the SecondMe app, or run <code>secondme</code> in a terminal."}</p>
      ${buttons([canStart && ["start", "Start SecondMe"], ["retry", "Try again"], ["other", "Use another server"]])}`,
    setup: `<div class="title">Create your account first</div><p class="dim">This SecondMe is new. Create the first account in the app, then come back here.</p>
      ${buttons([["open", "Open SecondMe"], ["other", "Use another server"]])}`,
    signin: `<div class="title">${expired ? "Sign in again" : "Sign in to SecondMe"}</div>
      <label>Server <input name="server" value="${esc(server)}" spellcheck="false" required></label>
      <label>E-mail <input name="email" type="email" autocomplete="username" required></label>
      <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
      ${buttons([["signin", "Sign in"], ["token", "Use an access token"]])}`,
  }[state]}<div class="problem" role="alert"></div></form>`;
  const card = box.firstElementChild;
  const act = (action) => {
    if (action === "other") return showConnection({ state: "signin", server });
    card.querySelector(".problem").textContent = "";
    card.querySelectorAll("button").forEach((button) => { button.disabled = action !== "open"; });
    if (action === "start") card.querySelector(".title").textContent = "Starting SecondMe…";
    return send("connect", { action, ...Object.fromEntries(new FormData(card)) });
  };
  card.querySelectorAll('button[type="button"]').forEach((button) => { button.onclick = () => act(button.dataset.action); });
  card.onsubmit = (event) => { event.preventDefault(); act("signin"); };
}

function connectError(text) {
  const box = $("connect");
  box.querySelectorAll("button").forEach((button) => { button.disabled = false; });
  const problem = box.querySelector(".problem");
  if (problem) problem.textContent = text;
}

// ---- pickers under the input ----

function drawPickers() {
  $("modeIcon").innerHTML = ICONS[settings.mode];
  $("modeLabel").textContent = MODES[settings.mode][0];
  $("modeButton").classList.toggle("on", settings.mode !== "ask");
  $("effortLabel").textContent = settings.effort && EFFORTS[settings.effort][0]; // the default: only the icon
  const model = models.find((m) => m.id === settings.model) || models.find((m) => m.default);
  $("modelButton").hidden = !model;
  $("modelLabel").textContent = model ? model.name || model.model : "";
}

function change(values) {
  Object.assign(settings, values);
  drawPickers();
  send("settings", values);
}

function openMenu(button, items, current, pick) {
  if (!menu.hidden && menu.dataset.for === button.id) return closeMenu();
  hideSlash();
  menu.dataset.for = button.id;
  menu.innerHTML = Object.entries(items).map(([value, [label, desc]]) => `<button type="button" role="menuitemradio" aria-checked="${value === current}" class="item" data-value="${esc(value)}">
      ${ICONS[value] ? `<span class="ico">${ICONS[value]}</span>` : ""}<span class="label">${esc(label)}</span><span class="desc">${esc(desc)}</span>
      <span class="check">${value === current ? "✓" : ""}</span></button>`).join("");
  menu.hidden = false;
  menu.style.left = `${Math.max(12, Math.min(button.offsetLeft, form.clientWidth - menu.offsetWidth - 12))}px`; // stay inside the panel
  menu.querySelectorAll(".item").forEach((row) => { row.onclick = () => { closeMenu(); pick(row.dataset.value); input.focus(); }; });
  return (menu.querySelector('[aria-checked="true"]') || menu.firstElementChild).focus();
}

function closeMenu() {
  menu.hidden = true;
  menu.dataset.for = "";
}

const pickModel = () => openMenu($("modelButton"), Object.fromEntries(models.map((m) => [m.id, [m.name || m.model, m.default ? `${m.model} · default` : m.model]])),
  (models.find((m) => m.id === settings.model) || models.find((m) => m.default))?.id, (id) => change({ model: models.find((m) => m.id === id)?.default ? "" : id }));
$("modeButton").addEventListener("click", () => openMenu($("modeButton"), MODES, settings.mode, (mode) => change({ mode })));
$("effortButton").addEventListener("click", () => openMenu($("effortButton"), EFFORTS, settings.effort, (effort) => change({ effort })));
$("modelButton").addEventListener("click", pickModel);
menu.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  event.preventDefault();
  const rows = [...menu.children];
  rows[(rows.indexOf(document.activeElement) + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length].focus();
});
document.addEventListener("mousedown", (event) => {
  if (!menu.hidden && !menu.contains(event.target) && !event.target.closest(".pill")) closeMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  if (!menu.hidden) { closeMenu(); input.focus(); } else if (running) send("stop"); // like Claude Code: Esc stops
});

// The open file or the selected lines, sent with the message; a click leaves them out.
function showSelection() {
  const { file, start, end, on } = selection;
  const pill = $("selection");
  pill.hidden = !file;
  pill.classList.toggle("off", !on);
  pill.innerHTML = `${on ? ICONS.file : ICONS.hidden}<span>${start ? plural(end - start + 1, "line") : esc((file || "").split("/").pop())}</span>`;
  pill.title = on ? `SecondMe sees ${file}${start ? `, lines ${start}–${end}` : ""}. Click to leave it out.` : "SecondMe doesn't see what is open in the editor. Click to include it.";
}
$("selection").addEventListener("click", () => send("withEditor", { on: !selection.on }));

// ---- images: paste, drop or the + button ----

function addImages(files) {
  for (const file of files) {
    if (!IMAGE_TYPES.includes(file.type)) continue;
    if (images.length >= 5) { notice("Up to 5 images per message."); break; }
    if (file.size > 5 * 1024 * 1024) { notice(`${file.name || "Image"} is larger than 5 MB.`); continue; }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      images.push({ media_type: file.type, data: url.slice(url.indexOf(",") + 1), url });
      drawThumbs();
    };
    reader.readAsDataURL(file);
  }
}

function drawThumbs() {
  thumbs.innerHTML = images.map((image, i) => `<span class="thumb"><img src="${image.url}" alt=""><button type="button" data-i="${i}" title="Remove">×</button></span>`).join("");
  thumbs.querySelectorAll("button").forEach((button) => {
    button.onclick = () => { images.splice(Number(button.dataset.i), 1); drawThumbs(); };
  });
}

$("attach").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", () => { addImages($("file").files); $("file").value = ""; });
input.addEventListener("paste", (event) => {
  const files = [...(event.clipboardData?.items || [])].filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter(Boolean);
  if (files.length) { event.preventDefault(); addImages(files); }
});
document.addEventListener("dragover", (event) => event.preventDefault());
document.addEventListener("drop", (event) => { event.preventDefault(); addImages(event.dataTransfer?.files || []); });

// ---- messages from host/chat.js ----

const HANDLERS = {
  user: userMessage,
  joined: ({ id }) => queuedNote(id, "✓ SecondMe has read it"),
  sent: ({ id }) => { // waited for the task before it: now its answer comes
    queuedNote(id, "");
    turn = null;
  },
  dropped: ({ ids }) => ids.forEach((id) => queuedNote(id, "Not sent: SecondMe was stopped")),
  turn: () => { endThinking(); endText(); },
  token: ({ text }) => writeText(text),
  think: ({ text }) => writeThinking(text),
  thought: textWasThinking,
  text: ({ text }) => { writeText(text); endText(); },
  answer,
  step,
  diff: diffCard,
  command: (message) => commandCard(message, false),
  job: (message) => commandCard(message, true),
  image: imageCard,
  changes: changesCard,
  undone: changesUndone,
  todos: showTodos,
  approval: approvalCard,
  question: questionCard,
  answered: ({ question, answer: text }) => put(element("item approval question done", `<div class="title">${esc(question)}</div><div class="dim">${esc(text.replace(/^The user (picked|wrote): /gm, ""))}</div>`)),
  decided,
  error: ({ text }) => { endThinking(); endText(); turn = null; add(element("msg error", esc(text))); },
  notice: ({ text }) => (turn ? put(element("item notice", esc(text))) : notice(text)),
  tokens: ({ tokens }) => showTokens(tokens),
  files: ({ query, files }) => { if (currentMention()?.query === query) showPopup(files.map((file) => ({ name: file, desc: "", file }))); },
  settings: ({ mode, effort, model }) => {
    Object.assign(settings, { mode: MODES[mode] ? mode : "ask", effort: EFFORTS[effort] ? effort : "", model: model || "" });
    drawPickers();
  },
  models: (message) => { models = message.models; drawPickers(); },
  selection: (message) => { selection = message; showSelection(); },
  connection: showConnection,
  connectError: ({ text }) => connectError(text),
  recent: ({ chats }) => {
    $("recent").innerHTML = chats.length ? `<div class="dim">Recent chats</div>${chats.map((c) => `<button type="button" class="recent" data-id="${esc(c.id)}"><span>${esc(c.title)}</span><span class="dim">${esc(c.when)}</span></button>`).join("")}` : "";
    $("recent").querySelectorAll(".recent").forEach((row) => { row.onclick = () => send("openChat", { id: row.dataset.id }); });
  },
  chat: ({ id }) => vscode.setState({ ...vscode.getState(), chat: id }), // a tab opens it again after a reload
  status: (message) => {
    if (message.running && !running) since = Date.now();
    running = message.running;
    if (!running) { endThinking(); endText(); }
    showWorking();
  },
  opened: () => { turn = null; following = true; follow(); },
  clear: () => {
    [...log.children].forEach((el) => { if (el.id !== "welcome") el.remove(); });
    $("welcome").hidden = false;
    $("todos").hidden = true;
    $("todos").innerHTML = "";
    turn = null;
    following = true;
    showTokens(0);
  },
  prefill: ({ text, insert }) => {
    if (insert) {
      const at = input.selectionStart ?? input.value.length;
      const space = at && !/\s/.test(input.value[at - 1]) ? " " : "";
      input.setRangeText(space + text, at, input.selectionEnd ?? at, "end");
    } else {
      input.value = text;
    }
    input.focus();
    typed();
  },
  focus: () => input.focus(),
};

window.addEventListener("message", ({ data }) => { if (Object.hasOwn(HANDLERS, data?.type)) HANDLERS[data.type](data); });

// ---- popup above the input: "/" commands and "@" files ----
// send: sent to host/chat.js as text (some are requests to the model). mode / run: done here.

const COMMANDS = [
  { name: "/clear", desc: "Start a new chat", send: true },
  { name: "/compact", desc: "Summarize the chat so far to free context", send: true },
  { name: "/history", desc: "Open a past chat", send: true },
  { name: "/init", desc: "Write an AGENTS.md: the project's guide for SecondMe", send: true },
  { name: "/review", desc: "Review the changes that aren't committed yet", send: true },
  { name: "/test", desc: "Run the project's tests and fix what fails", send: true },
  { name: "/model", desc: "Pick the model", run: () => pickModel() },
  { name: "/plan", desc: "Mode: plan first", mode: "plan" },
  { name: "/ask", desc: "Mode: ask before edits", mode: "ask" },
  { name: "/accept-edits", desc: "Mode: edit automatically", mode: "acceptEdits" },
  { name: "/auto", desc: "Mode: auto (no questions)", mode: "auto" },
];
let matches = []; // what the popup offers: commands, or { name, file }
let active = 0;

function typed() {
  input.style.height = "auto"; // the box grows with the text
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  $("send").hidden = running && !input.value.trim();
  vscode.setState({ ...vscode.getState(), draft: input.value });
  const mention = currentMention();
  // commands: only while the whole input is one word that starts with "/"
  if (/^\/\S*$/.test(input.value)) showPopup(COMMANDS.filter((c) => c.name.startsWith(input.value.toLowerCase())));
  else if (mention) send("files", { query: mention.query }); // the answer opens the popup
  else hideSlash();
}

// The "@name" being typed right before the cursor: { start, query }, or null.
function currentMention() {
  const before = input.value.slice(0, input.selectionStart);
  const at = before.match(/(?:^|\s)@([^\s@"]*)$/);
  return at && { start: before.length - at[1].length - 1, query: at[1] };
}

function showPopup(items) {
  matches = items;
  active = Math.min(active, Math.max(matches.length - 1, 0));
  slash.hidden = !matches.length;
  slash.innerHTML = matches.map((c, i) => {
    const cut = c.file ? c.name.lastIndexOf("/") + 1 : 0;
    return `<div role="option" aria-selected="${i === active}" class="cmd${i === active ? " active" : ""}" data-i="${i}"><span class="name">${esc(c.name.slice(cut))}</span><span class="desc">${esc(c.file ? c.name.slice(0, cut) : c.desc)}</span></div>`;
  }).join("");
  slash.querySelectorAll(".cmd").forEach((row) => {
    row.onmousedown = (event) => { event.preventDefault(); pickMatch(matches[Number(row.dataset.i)]); };
  });
  slash.querySelector(".active")?.scrollIntoView({ block: "nearest" });
}

function pickMatch(match) {
  if (!match.file) return runCommand(match);
  const mention = currentMention();
  hideSlash();
  if (mention) input.setRangeText(`@${/\s/.test(match.file) ? `"${match.file}"` : match.file} `, mention.start, input.selectionStart, "end");
  typed();
  return input.focus();
}

function hideSlash() {
  matches = [];
  slash.hidden = true;
}

function empty() {
  input.value = "";
  images = [];
  drawThumbs();
  typed();
}

function runCommand(command) {
  if (command.send && !connected) return;
  empty();
  if (command.run) return void command.run();
  if (command.mode) change({ mode: command.mode });
  else send("send", { text: command.name, images: [] });
  input.focus();
}

input.addEventListener("input", () => { active = 0; recall = -1; typed(); });
input.addEventListener("blur", hideSlash);
$("slashButton").addEventListener("click", () => {
  input.value = "/";
  input.focus();
  active = 0;
  typed();
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = input.value.trim();
  const command = COMMANDS.find((c) => c.name === text.toLowerCase());
  if (command) return runCommand(command);
  if (!text || !connected) return undefined; // not connected: the text stays
  send("send", { text, images: images.map(({ media_type, data }) => ({ media_type, data })) });
  return empty();
});

input.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  if (matches.length) { // the popup is open: arrows pick, Enter/Tab run, Escape closes
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      active = (active + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length;
      showPopup(matches);
      return;
    }
    if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
      event.preventDefault();
      pickMatch(matches[active]);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      hideSlash();
      return;
    }
  }
  if (event.key === "Tab" && event.shiftKey) { // like Claude Code: Shift+Tab switches the mode
    event.preventDefault();
    const modes = Object.keys(MODES);
    change({ mode: modes[(modes.indexOf(settings.mode) + 1) % modes.length] });
  } else if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    form.requestSubmit();
  } else if ((event.key === "ArrowUp" && (!input.value || recall >= 0)) || (event.key === "ArrowDown" && recall >= 0)) { // earlier messages
    const next = event.key === "ArrowUp" ? (recall < 0 ? sent.length - 1 : Math.max(recall - 1, 0)) : recall + 1;
    if (!sent.length) return;
    event.preventDefault();
    recall = next < sent.length ? next : -1;
    input.value = recall < 0 ? "" : sent[recall];
    typed();
    hideSlash();
  }
});

$("stop").addEventListener("click", () => send("stop"));

input.value = vscode.getState()?.draft || "";
typed();
hideSlash();
drawPickers();
send("ready");
