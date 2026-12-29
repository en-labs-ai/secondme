// The side panel: ask about the open page, its design, your library, settings.

import { ask } from "./lib/assistant.js";
import { brief } from "./lib/design.js";
import * as history from "./lib/history.js";
import { esc, md } from "./lib/markdown.js";
import { cleanUrl, siteOf, urlToRemember } from "./lib/pages.js";
import { refine, searchAnswer, searchUrl } from "./lib/search.js";
import * as server from "./lib/server.js";
import { cancelPick, pickArea, measureTab, readable, readTab, screenshot } from "./lib/tabs.js";

const $ = (id) => document.getElementById(id);
const icon = (name) => `<svg><use href="#i-${name}"/></svg>`;
const favicon = (url) => (url ? `${chrome.runtime.getURL("/_favicon/")}?pageUrl=${encodeURIComponent(url)}&size=32` : "icons/32.png");
const day = (time) => new Date(time).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const host = (url) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } };

let tab = null; // the open page's tab
let windowId = 0;
let savedUrls = new Map(); // address -> the saved resource
let turns = []; // the chat: { role, text, shown, about }
let extraTabs = []; // other tabs the question is about
let withPage = true;
let areas = []; // parts cut out of the page: { title, url, text, image, small, asked }
let picking = 0; // the tab where a part is being cut out
let design = null; // { data, image } of the page that was measured
let withDesign = false;
let running = null; // AbortController of the running question

// ---- small helpers ----

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, 3500);
}

function failed(error) {
  if (error.status === 401) start();
  else toast(error.message);
}

async function copy(text, said = "Copied") {
  await navigator.clipboard.writeText(text);
  toast(said);
}

function paint(root) { // colour dots of `#RRGGBB` in answers
  for (const dot of root.querySelectorAll("[data-color]")) dot.style.background = dot.dataset.color;
}

// ---- start: signed in or not ----

async function start() {
  const { server: address, token, email } = await server.settings();
  $("signin").hidden = Boolean(token);
  $("app").hidden = !token;
  if (!token) {
    const form = $("signinForm");
    form.server.value ||= address;
    form.email.value ||= email;
    (form.server.value ? form.email : form.server).focus();
    return;
  }
  await pageChanged();
  drawChat();
  offer();
  loadSaved();
  pendingQuestion();
}

$("signinForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const [problem, button] = [form.querySelector(".problem"), form.querySelector("button")];
  problem.hidden = true;
  button.disabled = true;
  button.textContent = "Signing in…";
  try {
    await server.signIn(form.server.value, form.email.value.trim(), form.password.value);
    form.password.value = "";
    await start();
  } catch (error) {
    problem.textContent = error.message;
    problem.hidden = false;
  }
  button.disabled = false;
  button.textContent = "Sign in";
});

// ---- the page on top ----

async function pageChanged() {
  [tab] = await chrome.tabs.query({ active: true, windowId });
  const url = tab?.url || "";
  $("pageTitle").textContent = tab?.title || "No page";
  $("pageIcon").src = favicon(url);
  const canRead = readable(url);
  $("save").disabled = !canRead;
  const known = canRead && savedUrls.get(cleanUrl(url));
  const seen = canRead ? await history.seen(urlToRemember(url)).catch(() => null) : null;
  if (tab?.url !== url && tab) return; // changed again meanwhile
  $("save").classList.toggle("saved", Boolean(known));
  $("save").title = known ? "Saved: add a note" : "Save this page (Alt+Shift+S)";
  $("pageInfo").textContent = !canRead ? "This page can't be read" : [
    host(url), known && `saved ${day(known.created_at)}`, seen?.times > 1 && `read ${seen.times} times, first ${day(seen.first)}`,
  ].filter(Boolean).join(" · ");
  if (design && design.data.url.split("#")[0] !== url.split("#")[0]) { design = null; withDesign = false; }
  areas = areas.filter((a) => !a.asked || a.url === url); // an answered one doesn't follow to the next page
  drawChips();
  if (!$("design").hidden) drawDesign();
}

chrome.tabs.onActivated.addListener((info) => { if (info.windowId === windowId) { $("noteBar").hidden = true; pageChanged(); } });
chrome.tabs.onUpdated.addListener((id, change) => { if (id === tab?.id && (change.title || change.url || change.status === "complete")) pageChanged(); });

async function loadSaved() {
  try {
    savedUrls = new Map((await server.saved("", 1000)).filter((r) => r.url).map((r) => [r.url, r]));
    pageChanged();
    if (!(await server.models()).length) toast("No AI model is set up yet: choose one in SecondMe > Settings");
  } catch (error) { failed(error); }
}

// ---- saving ----

$("save").addEventListener("click", async () => {
  if (savedUrls.has(cleanUrl(tab.url))) return openNote();
  $("save").classList.add("busy");
  const result = await chrome.runtime.sendMessage({ type: "save", tabId: tab.id });
  $("save").classList.remove("busy");
  if (!result.error) openNote();
});

function openNote() {
  $("noteBar").hidden = !$("noteBar").hidden;
  if (!$("noteBar").hidden) $("noteText").focus();
}

$("noteBar").addEventListener("submit", async (event) => {
  event.preventDefault();
  const note = $("noteText").value.trim();
  const tags = $("noteTags").value.split(",").map((t) => t.trim()).filter(Boolean);
  $("noteBar").hidden = true;
  if (!note && !tags.length) return;
  $("noteText").value = $("noteTags").value = "";
  try {
    await server.savePage({ url: cleanUrl(tab.url) }, { note, tags });
    toast("Added");
  } catch (error) { failed(error); }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "save-failed") toast(message.message);
  if (message.type !== "saved") return;
  toast(message.created ? "Saved" : "Already saved");
  if (message.resource.url) savedUrls.set(message.resource.url, message.resource);
  pageChanged();
  if (!$("library").hidden) drawList();
});

// ---- views ----

function show(view) {
  for (const id of ["ask", "design", "library", "settings"]) $(id).hidden = id !== view;
  for (const button of document.querySelectorAll("nav button")) button.setAttribute("aria-selected", button.dataset.view === view);
  if (view === "design") drawDesign();
  if (view === "library") drawList();
  if (view === "settings") drawSettings();
  if (view === "ask") $("message").focus();
}
for (const button of document.querySelectorAll("nav button")) button.addEventListener("click", () => show(button.dataset.view));
$("openSettings").addEventListener("click", () => show($("settings").hidden ? "settings" : "ask"));

// ---- ask ----

const ACTIONS = [
  ["Summarize", "Summarize this page: first the main point in one sentence, then the most important points."],
  ["Key facts", "List the concrete facts of this page: names, numbers, dates, prices, conditions."],
  ["Explain simply", "Explain what this page is about in simple words, for someone new to the topic."],
  ["Check it critically", "What on this page is claimed without proof, one-sided or missing? What should I check before I rely on it?"],
  ["What to do next", "What can I do with this page? Give the concrete next steps it asks for or makes possible."],
];

async function answerLanguage() {
  const { language } = await server.settings();
  if (language === "page") return "Answer in the language of the page.";
  return `Answer in ${new Intl.DisplayNames(["en"], { type: "language" }).of(language || navigator.language)}.`;
}

for (const [label, prompt] of ACTIONS) {
  const button = document.createElement("button");
  button.textContent = label;
  button.addEventListener("click", async () => send(`${prompt} ${await answerLanguage()}`, label));
  $("actions").append(button);
}

function drawChips() {
  const chips = [];
  if (withPage && readable(tab?.url)) chips.push(["This page", () => { withPage = false; }]);
  for (const extra of extraTabs) chips.push([extra.title, () => { extraTabs = extraTabs.filter((t) => t !== extra); }]);
  if (withDesign) chips.push(["Design and screenshot", () => { withDesign = false; }]);
  areas.forEach((area, i) => chips.push([`Area ${i + 1}`, () => { areas = areas.filter((a) => a !== area); }, area.small]));
  $("chips").replaceChildren(...chips.map(([name, remove, picture]) => {
    const chip = document.createElement("div");
    chip.className = "chip";
    chip.innerHTML = `${picture ? `<img alt="" src="${picture}">` : ""}<span>${esc(name)}</span><button type="button" aria-label="Leave out">${icon("close")}</button>`;
    chip.querySelector("button").addEventListener("click", () => { remove(); drawChips(); });
    return chip;
  }));
  $("message").placeholder = areas.length ? "Ask about this area" : withPage && readable(tab?.url) ? "Ask about this page" : "Ask anything";
}

function drawTurn(turn) {
  if (turn.role === "user") {
    const bubble = document.createElement("div");
    bubble.className = "user";
    bubble.textContent = turn.shown || turn.text;
    for (const src of turn.pictures || []) bubble.append(Object.assign(document.createElement("img"), { src, alt: "Part of the page" }));
    $("log").append(bubble);
    if (turn.about) {
      const about = document.createElement("div");
      about.className = "about muted";
      about.textContent = turn.about;
      $("log").append(about);
    }
    return;
  }
  const answer = document.createElement("div");
  answer.className = "answer";
  answer.innerHTML = `<div class="md">${md(turn.text)}</div><div class="tools"><button class="quiet">Copy</button><button class="quiet">Save as note</button></div>`;
  paint(answer);
  const [copyButton, noteButton] = answer.querySelectorAll(".tools button");
  copyButton.addEventListener("click", () => copy(turn.text));
  noteButton.addEventListener("click", async () => {
    noteButton.disabled = true;
    const asked = turns[turns.indexOf(turn) - 1];
    try {
      await server.saveNote(`${asked?.shown || asked?.text || "Answer"}: ${asked?.about || ""}`.slice(0, 200), turn.text);
      toast("Saved as a note");
    } catch (error) { noteButton.disabled = false; failed(error); }
  });
  $("log").append(answer);
}

function drawChat() {
  for (const el of [...$("log").children]) if (el.id !== "welcome") el.remove();
  $("welcome").hidden = turns.length > 0;
  $("newChat").hidden = !turns.length;
  turns.forEach(drawTurn);
  $("log").scrollTop = $("log").scrollHeight;
}

const keepChat = () => chrome.storage.session.set({ [`chat${windowId}`]: turns.slice(-40) }); // until the browser closes

async function context() {
  const pages = [];
  if (withPage && readable(tab?.url)) pages.push(await readTab(tab.id));
  for (const extra of extraTabs) pages.push(await readTab(extra.id).catch(() => ({ url: extra.url, title: extra.title, text: "" })));
  return { pages, design: withDesign ? design.data : null, image: withDesign ? design.image : "", areas };
}

// Finds the words for what the user described and opens the search: next to the page, or in it when it's a search or empty.
async function searchFor(text, history, known, signal) {
  const found = await refine(text, { history, page: known.pages[0], pictures: (known.areas || []).map((a) => a.image), signal });
  const url = searchUrl(found.query);
  if (/^(chrome|edge|about):|^https:\/\/www\.google\.[a-z.]+\/(search\b|$)/.test(tab?.url || "")) await chrome.tabs.update(tab.id, { url });
  else await chrome.tabs.create({ url, windowId, index: tab ? tab.index + 1 : undefined });
  return { text: searchAnswer(found) };
}

async function send(text, shown = "", search = false) {
  if (running || !text.trim()) return;
  running = new AbortController();
  $("send").innerHTML = icon("stop");
  $("send").setAttribute("aria-label", "Stop");
  show("ask");
  const before = turns.slice();
  const turn = { role: "user", text, shown, pictures: areas.map((a) => a.small) };
  turns.push(turn);
  $("message").value = "";
  grow();
  const status = document.createElement("div");
  status.className = "status";
  try {
    const known = await context().catch((error) => { toast(error.message); return { pages: [], areas }; });
    turn.about = known.pages.map((p) => (p.selection ? `Selected text on ${p.title}` : p.title)).join(" · ");
    drawChat();
    status.textContent = search ? "Finding the right words" : "Thinking";
    $("log").append(status);
    $("log").scrollTop = $("log").scrollHeight;
    const answer = search ? await searchFor(text, before, known, running.signal) : await ask(text, { history: before, context: known, signal: running.signal, onStep: (step) => { status.textContent = step; } });
    for (const area of known.areas || []) area.asked = true;
    turns.push({ role: "assistant", text: answer.text });
    drawChat();
    const asked = [...document.querySelectorAll(".user")].at(-1); // a long answer is read from its start
    asked.scrollIntoView({ block: "start" });
  } catch (error) {
    turns = before;
    drawChat();
    $("message").value = shown ? "" : text;
    grow();
    if (error.name !== "AbortError") failed(error);
  } finally {
    running = null;
    $("send").innerHTML = icon("send");
    $("send").setAttribute("aria-label", "Send");
    keepChat();
  }
}

const grow = () => { $("message").style.height = "auto"; $("message").style.height = `${$("message").scrollHeight}px`; };
$("message").addEventListener("input", grow);
$("message").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(event.target.value); }
});
$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  if (running) running.abort();
  else if (!$("message").value.trim() && areas.length) answerLanguage().then((language) => send(`Explain this area of the page. ${language}`, "Explain this area"));
  else send($("message").value);
});

$("addArea").addEventListener("click", async () => {
  if (picking) { cancelPick(picking); return; }
  if (!readable(tab?.url)) { toast("Open a website first"); return; }
  if (areas.length >= 4) { toast("4 areas at most: remove one first"); return; }
  const { id, title, url } = tab;
  picking = id;
  $("addArea").setAttribute("aria-pressed", "true");
  toast("Draw a box on the page, or click a picture. Esc cancels.");
  try {
    const picked = await pickArea(id, windowId);
    $("toast").hidden = true;
    if (picked) areas.push({ title, url, ...picked });
  } catch (error) { toast(error.message); }
  picking = 0;
  $("addArea").setAttribute("aria-pressed", "false");
  drawChips();
  $("message").focus();
});
addEventListener("keydown", (event) => { if (event.key === "Escape" && picking) cancelPick(picking); });
$("webSearch").addEventListener("click", () => {
  const text = $("message").value.trim() || (areas.length ? "Find this" : "");
  if (text) send(text, "", true);
  else { toast("Describe what you want to find, then click Search"); $("message").focus(); }
});
$("newChat").addEventListener("click", () => {
  running?.abort();
  turns = [];
  extraTabs = [];
  withPage = true;
  withDesign = false;
  areas = [];
  keepChat();
  drawChat();
  drawChips();
  $("message").focus();
});

$("log").addEventListener("click", (event) => {
  if (event.target.matches(".codebar .copy")) copy(event.target.closest(".codeblock").querySelector("code").textContent);
});

$("addTab").addEventListener("click", async () => {
  const open = (await chrome.tabs.query({ windowId })).filter((t) => t.id !== tab?.id && readable(t.url) && !extraTabs.some((e) => e.id === t.id));
  $("tabList").replaceChildren(...open.map((t) => {
    const button = document.createElement("button");
    button.innerHTML = `<img alt="" width="16" height="16" src="${esc(favicon(t.url))}"><span>${esc(t.title)}</span>`;
    button.addEventListener("click", () => {
      if (extraTabs.length < 5) extraTabs.push({ id: t.id, url: t.url, title: t.title });
      $("tabPicker").close();
      drawChips();
    });
    return button;
  }));
  if (!open.length) $("tabList").innerHTML = '<p class="muted">No other page is open in this window.</p>';
  $("tabPicker").showModal();
});
$("tabPicker").addEventListener("click", (event) => { if (event.target === $("tabPicker")) $("tabPicker").close(); });

// "Ask SecondMe about ..." in the right-click menu
async function pendingQuestion() {
  const { pending } = await chrome.storage.session.get("pending");
  if (!pending || pending.windowId !== windowId || $("app").hidden) return;
  await chrome.storage.session.remove("pending");
  show("ask");
  send(`Explain this selected text in the context of the page: “${pending.selection.slice(0, 4000)}” ${await answerLanguage()}`, `Explain “${pending.selection.slice(0, 160)}”`);
}
chrome.storage.session.onChanged.addListener((changes) => { if (changes.pending?.newValue) pendingQuestion(); });

async function offer() {
  const { remember, offered } = await server.settings();
  $("offer").hidden = remember || offered;
}
$("offerYes").addEventListener("click", async () => { await server.change({ remember: true, offered: true }); offer(); toast("On. Pages you open from now on are remembered."); });
$("offerNo").addEventListener("click", async () => { await server.change({ offered: true }); offer(); });

// ---- design ----

async function drawDesign() {
  const view = $("designView");
  if (!readable(tab?.url)) { view.innerHTML = '<p class="empty">Open a website to see its design.</p>'; return; }
  if (!design) {
    view.innerHTML = '<p class="empty">Measuring the page…</p>';
    const measured = tab;
    try {
      const data = await measureTab(measured.id);
      const image = await screenshot(windowId);
      if (measured.id !== tab.id || measured.url !== tab.url) return;
      design = { data, image };
    } catch (error) { view.innerHTML = `<p class="empty">${esc(error.message)}</p>`; return; }
  }
  const { data } = design;
  const swatch = (color, note) => `<button class="swatch" data-copy="${color}" title="Copy ${color}"><i data-color="${color}"></i><b>${color}</b><small>${note}</small></button>`;
  const colors = [
    ...data.colors.accent.slice(0, 3).map((c) => swatch(c, "accent")),
    ...data.colors.background.slice(0, 4).map((c) => swatch(c.color, `background ${c.percent}%`)),
    ...data.colors.text.slice(0, 3).map((c) => swatch(c.color, `text ${c.percent}%`)),
  ].join("");
  const fact = (name, values) => (values.length ? `<dt>${name}</dt><dd>${values.map(esc).join(", ")}</dd>` : "");
  view.innerHTML = `
    <div class="row wrap"><button class="primary" id="ideas">Get design ideas</button><button id="briefCopy">Copy as brief</button><button id="briefSave">Save</button></div>
    <div><h2>Colours</h2><div class="swatches">${colors}</div></div>
    <div><h2>Type</h2>${Object.entries(data.type).map(([role, t]) => `<div class="specimen"><div data-type="${esc(role)}">${esc(t.font)}</div>`
      + `<div class="muted">${role} · ${esc(t.size)} · weight ${esc(t.weight)} · line ${esc(t.line)}</div></div>`).join("")}</div>
    <div><h2>Shapes and space</h2><dl class="facts">${fact("Radius", data.radius)}${fact("Shadow", data.shadows.slice(0, 1))}${fact("Spacing", data.spacing)}
      ${fact("Content width", data.layout.contentWidth)}${fact("Animated", data.animated ? [`${data.animated} elements`] : [])}</dl></div>`;
  paint(view);
  for (const line of view.querySelectorAll("[data-type]")) { // the font itself when this computer has it
    const type = data.type[line.dataset.type];
    line.style.fontFamily = `"${type.font.replace(/["\\]/g, "")}", system-ui`;
    line.style.fontSize = `${Math.min(28, Math.max(12, parseFloat(type.size)))}px`;
    line.style.fontWeight = type.weight;
  }
  for (const button of view.querySelectorAll("[data-copy]")) button.addEventListener("click", () => copy(button.dataset.copy, `${button.dataset.copy} copied`));
  $("ideas").addEventListener("click", async () => {
    withDesign = true;
    withPage = false; // the design is what counts, not the text
    drawChips();
    await send(`What can I learn from this page's design for my own project? ${await answerLanguage()}`, "Design ideas from this page");
  });
  $("briefCopy").addEventListener("click", () => copy(brief(data), "Copied: paste it into Claude or SecondMe Code"));
  $("briefSave").addEventListener("click", async (event) => {
    event.target.disabled = true;
    try { await server.saveNote(`Design: ${data.title}`, brief(data), ["design", "inspiration"]); toast("Saved as a note, tagged design"); } catch (error) { failed(error); }
    event.target.disabled = false;
  });
}

// ---- library ----

let list = "saved";
let drawing = 0;

for (const button of document.querySelectorAll(".segments button")) {
  button.addEventListener("click", () => {
    list = button.dataset.list;
    for (const b of document.querySelectorAll(".segments button")) b.setAttribute("aria-selected", b === button);
    drawList();
  });
}
let typing;
$("query").addEventListener("input", () => { clearTimeout(typing); typing = setTimeout(drawList, 250); });

function item({ url, title, text, info, remove, note = false }) {
  const el = document.createElement("div");
  el.className = "item";
  const safe = /^https?:/.test(url || "") ? url : "";
  el.innerHTML = `${safe ? `<img alt="" src="${esc(favicon(safe))}">` : icon(note ? "note" : "search")}<div>`
    + `${safe ? `<a class="name" target="_blank" rel="noopener" href="${esc(safe)}" title="${esc(safe)}">${esc(title || safe)}</a>` : `<span class="name">${esc(title)}</span>`}`
    + `${text ? `<p>${esc(text)}</p>` : ""}<div class="muted">${esc(info)}</div></div><button aria-label="Delete" title="Delete">${icon("close")}</button>`;
  el.querySelector("button").addEventListener("click", async () => {
    try { if (await remove() !== false) el.remove(); } catch (error) { failed(error); }
  });
  return el;
}

async function drawList() {
  const mine = ++drawing;
  const query = $("query").value.trim();
  const box = $("list");
  try {
    if (list === "saved") {
      if (!box.children.length) box.innerHTML = '<p class="empty">Loading…</p>';
      const found = await server.saved(query, 100);
      if (mine !== drawing) return;
      const all = document.createElement("button");
      all.className = "quiet";
      all.textContent = "Save all tabs of this window";
      all.addEventListener("click", () => saveAllTabs(all));
      box.replaceChildren(...(query ? [] : [all]), ...found.map((r) => item({
        url: r.url, title: r.title, text: r.summary, info: [host(r.url), day(r.created_at), r.tags.slice(0, 4).join(", ")].filter(Boolean).join(" · "), note: !r.url,
        remove: async () => {
          if (!confirm(`Delete “${r.title}” from SecondMe?`)) return false;
          await server.unsave(r.id);
          savedUrls.delete(r.url);
          pageChanged();
        },
      })));
      if (!found.length) box.insertAdjacentHTML("beforeend", `<p class="empty">${query ? "Nothing found." : "Nothing saved yet. Save a page with the bookmark above or Alt+Shift+S."}</p>`);
      return;
    }
    const found = await history.search({ query, kind: list, limit: 200 });
    const { remember } = await server.settings();
    if (mine !== drawing) return;
    const rows = [];
    let last = "";
    for (const v of found) {
      if (!query && day(v.last) !== last) {
        last = day(v.last);
        const head = document.createElement("div");
        head.className = "day";
        head.textContent = last;
        rows.push(head);
      }
      const time = query ? day(v.last) : new Date(v.last).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
      rows.push(item({ url: v.url, title: v.kind === "search" ? v.query : v.title, info: [v.site, time, v.times > 1 && `${v.times} times`].filter(Boolean).join(" · "), remove: () => history.forget(v.id) }));
    }
    box.replaceChildren(...rows);
    if (!remember) {
      box.insertAdjacentHTML("afterbegin", '<div class="card"><strong>Remembering is off</strong><p>Turn it on and the pages you read and what you search for show up here. They stay in this browser.</p><button class="primary">Turn on</button></div>');
      box.querySelector(".card button").addEventListener("click", async () => { await server.change({ remember: true, offered: true }); offer(); drawList(); });
    } else if (!found.length) box.innerHTML = `<p class="empty">${query ? "Nothing found." : "Nothing yet. A page counts as read after 10 seconds."}</p>`;
  } catch (error) { if (mine === drawing) { box.replaceChildren(); failed(error); } }
}

async function saveAllTabs(button) {
  const open = (await chrome.tabs.query({ windowId })).filter((t) => readable(t.url));
  if (!open.length || !confirm(`Save ${open.length} open page(s)?`)) return;
  button.disabled = true;
  let done = 0;
  for (const t of open) {
    button.textContent = `Saving ${++done} of ${open.length}…`;
    await chrome.runtime.sendMessage({ type: "save", tabId: t.id, extra: { tags: [`tabs-${new Date().toISOString().slice(0, 10)}`] } });
  }
  drawList();
}

// ---- settings ----

async function drawSettings() {
  const now = await server.settings();
  const view = $("settingsView");
  view.innerHTML = `
    <section><h2>Memory</h2>
      <label class="switch"><input type="checkbox" id="remember"> Remember what I search and read</label>
      <p class="muted">Kept in this browser only. When you ask about it, the matching entries go to your SecondMe's AI model. Never remembered: private windows, mail, chats, banking, health, sign-in and payment pages, addresses of your own network.</p>
      <label>Also never remember these sites <input id="never" placeholder="example.com, other.com" spellcheck="false"></label>
      <label>Keep for <select id="keepDays"><option value="30">30 days</option><option value="90">90 days</option><option value="365">1 year</option><option value="3650">10 years</option></select></label>
      <div class="row wrap"><button data-forget="1">Forget the last hour</button><button data-forget="24">Last 24 hours</button><button data-forget="0">Everything</button></div>
    </section>
    <section><h2>Answers</h2>
      <label>Language of the quick buttons <select id="language"><option value="">Browser language</option><option value="page">Language of the page</option><option value="en">English</option><option value="tr">Türkçe</option></select></label>
      <label>AI model <select id="model"><option value="">Default</option></select></label>
      <p class="muted">Your own questions are answered in the language you write.</p>
    </section>
    <section><h2>Account</h2><p>${esc(now.email)}<br><span class="muted">${esc(now.server)}</span></p><div><button id="signOut">Sign out</button></div></section>`;
  $("remember").checked = now.remember;
  $("never").value = now.never.join(", ");
  $("keepDays").value = now.keepDays;
  $("language").value = now.language;
  $("remember").addEventListener("change", async (event) => { await server.change({ remember: event.target.checked, offered: true }); offer(); });
  $("never").addEventListener("change", async (event) => {
    const never = [...new Set(event.target.value.split(/[\s,]+/).map(siteOf).filter(Boolean))];
    event.target.value = never.join(", ");
    await server.change({ never });
    for (const v of await history.everything()) if (never.some((s) => v.site === s || v.site.endsWith(`.${s}`))) await history.forget(v.id);
  });
  $("keepDays").addEventListener("change", async (event) => { await server.change({ keepDays: Number(event.target.value) }); await history.forgetOlderThan(Number(event.target.value)); });
  $("language").addEventListener("change", (event) => server.change({ language: event.target.value }));
  $("model").addEventListener("change", (event) => server.change({ model: event.target.value }));
  for (const button of view.querySelectorAll("[data-forget]")) {
    button.addEventListener("click", async () => {
      const hours = Number(button.dataset.forget);
      if (!hours && !confirm("Forget everything you searched and read? This can't be undone.")) return;
      await (hours ? history.forgetSince(hours * 3600 * 1000) : history.forgetAll());
      toast("Forgotten");
    });
  }
  $("signOut").addEventListener("click", async () => { await server.signOut(); savedUrls = new Map(); show("ask"); start(); });
  try {
    for (const m of await server.models()) $("model").add(new Option(m.name || m.model, m.id));
    $("model").value = now.model;
  } catch (error) { failed(error); }
}

// ---- go ----

windowId = (await chrome.windows.getCurrent()).id;
turns = (await chrome.storage.session.get(`chat${windowId}`))[`chat${windowId}`] || [];
await start();
