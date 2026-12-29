// Always there, also when the panel is closed: right-click menu, shortcut, saving, remembering.

import { forgetOlderThan, remember } from "./lib/history.js";
import { cleanUrl, isPrivate, searchOf, urlToRemember } from "./lib/pages.js";
import { refine, searchUrl } from "./lib/search.js";
import { saveNote, savePage, settings } from "./lib/server.js";
import { readTab, readable } from "./lib/tabs.js";

chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }); // web pages' side never sees the sign-in
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({ id: "ask", title: "Ask SecondMe about “%s”", contexts: ["selection"] });
  chrome.contextMenus.create({ id: "note", title: "Save selection as a note", contexts: ["selection"] });
  chrome.contextMenus.create({ id: "link", title: "Save this link", contexts: ["link"] });
  chrome.contextMenus.create({ id: "page", title: "Save this page", contexts: ["page"] });
  await watch();
});
chrome.runtime.onStartup.addListener(async () => {
  await watch();
  await forgetOlderThan((await settings()).keepDays);
});

// ---- saving: the badge on the icon shows how it went ----

async function saving(tabId, work) {
  const badge = (text, color) => Promise.all([chrome.action.setBadgeBackgroundColor({ color }), chrome.action.setBadgeText({ text, tabId })]).catch(() => {});
  const alive = setInterval(chrome.runtime.getPlatformInfo, 20000); // else the browser may end this script while it waits
  await badge("…", "#8E8F87");
  try {
    const result = await work();
    await badge("✓", "#4F6B00");
    chrome.runtime.sendMessage({ type: "saved", ...result }).catch(() => {}); // the panel may be closed
    return result;
  } catch (error) {
    await badge("!", "#C2410C");
    chrome.runtime.sendMessage({ type: "save-failed", message: error.message }).catch(() => {});
    return { error: error.message };
  } finally {
    clearInterval(alive);
    setTimeout(() => badge("", "#8E8F87"), 4000);
  }
}

const saveTab = (tab, extra) => saving(tab.id, async () => {
  if (!readable(tab.url)) throw new Error("This page can't be saved");
  const page = await readTab(tab.id).catch(() => ({ title: tab.title, text: "", description: "" }));
  return savePage({ ...page, url: cleanUrl(tab.url) }, extra);
});

chrome.commands.onCommand.addListener((command, tab) => { if (command === "save-page" && tab) saveTab(tab); });

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "ask") {
    chrome.sidePanel.open({ windowId: tab.windowId }); // first: only allowed right after the click
    chrome.storage.session.set({ pending: { windowId: tab.windowId, selection: info.selectionText } });
  } else if (info.menuItemId === "page") saveTab(tab);
  else if (info.menuItemId === "link") saving(tab.id, () => savePage({ url: cleanUrl(info.linkUrl), text: "" }));
  else if (info.menuItemId === "note") {
    saving(tab.id, async () => ({ resource: await saveNote(tab.title, `${info.selectionText}\n\nFrom: ${cleanUrl(tab.url)}`), created: true }));
  }
});

// ---- address bar: "sm", space, then describe what you look for ----

chrome.omnibox.setDefaultSuggestion({ description: "Describe it: SecondMe finds the right words and searches Google" });
chrome.omnibox.onInputEntered.addListener(async (text, where) => {
  // not signed in, no answer: the words are searched as they are
  const { query } = await refine(text, { signal: AbortSignal.timeout(20000) }).catch(() => ({ query: text }));
  const url = searchUrl(query);
  if (where === "currentTab") chrome.tabs.update({ url });
  else chrome.tabs.create({ url, active: where === "newForegroundTab" });
});

// ---- remembering what you search and read (off until you turn it on) ----

async function watch() {
  const { remember: on } = await settings();
  const [now] = await chrome.scripting.getRegisteredContentScripts({ ids: ["watch"] });
  if (on && !now) {
    await chrome.scripting.registerContentScripts([{
      id: "watch", matches: ["http://*/*", "https://*/*"], js: ["content/read.js", "content/watch.js"], runAt: "document_idle",
    }]);
  } else if (!on && now) await chrome.scripting.unregisterContentScripts({ ids: ["watch"] });
}

chrome.storage.onChanged.addListener((changes, area) => { if (area === "local" && changes.remember) watch(); });

async function seen({ url, title, text, sensitive, read }) {
  const { remember: on, never, server } = await settings();
  if (!on || sensitive || isPrivate(url, never) || (server && new URL(url).origin === server)) return;
  const search = searchOf(url);
  if (search && !read) await remember({ kind: "search", title, ...search });
  else if (!search && read) await remember({ kind: "page", url: urlToRemember(url), title, text });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message.type === "seen" && sender.tab && !sender.tab.incognito) seen({ ...message, url: sender.tab.url }); // the address the browser shows
  else if (message.type === "save" && sender.url?.startsWith(chrome.runtime.getURL(""))) {
    chrome.tabs.get(message.tabId).then((tab) => saveTab(tab, message.extra)).then(reply);
    return true; // the reply comes later
  }
});
