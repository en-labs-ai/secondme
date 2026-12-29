// What you searched and read, kept in this browser only (IndexedDB). Filled only while remembering is on.

import { lower, stem, wordsOf } from "./pages.js";

const DAY = 24 * 3600 * 1000;
let opened = null;

function database() {
  opened ||= new Promise((resolve, reject) => {
    const request = indexedDB.open("secondme", 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("visits", { keyPath: "id" }); // id: "page <url>" or "search <words>"
      store.createIndex("last", "last");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = null; reject(request.error); };
  });
  return opened;
}

async function run(mode, work) {
  const transaction = (await database()).transaction("visits", mode);
  return new Promise((resolve, reject) => {
    let result;
    work(transaction.objectStore("visits"), (value) => { result = value; });
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = transaction.onabort = () => reject(transaction.error);
  });
}

const read = (work) => run("readonly", work);
const change = (work) => run("readwrite", work);

// One entry per page and per search: seeing it again moves it up.
export function remember({ kind, url, title = "", query = "", site = "", text = "" }, now = Date.now()) {
  const id = kind === "search" ? `search ${lower(query)}` : `page ${url}`;
  return change((store) => {
    store.get(id).onsuccess = ({ target: { result: old } }) => store.put({
      id, kind, url, query, site: site || new URL(url).hostname.replace(/^www\./, ""), title: (title || old?.title || "").slice(0, 300),
      text: (text || old?.text || "").slice(0, 4000), first: old?.first || now, last: now, times: (old?.times || 0) + 1,
    });
  });
}

export const seen = (url) => read((store, done) => { store.get(`page ${url}`).onsuccess = (e) => done(e.target.result); });
export const everything = () => read((store, done) => { store.getAll().onsuccess = (e) => done(e.target.result); });
export const forget = (id) => change((store) => store.delete(id));
export const forgetAll = () => change((store) => store.clear());

// Everything last seen in [from, to] (times in ms).
function forgetBetween(from, to) {
  return change((store) => {
    store.index("last").openCursor(IDBKeyRange.bound(from, to)).onsuccess = ({ target: { result: cursor } }) => {
      if (cursor) { cursor.delete(); cursor.continue(); }
    };
  });
}

export const forgetSince = (ms, now = Date.now()) => forgetBetween(now - ms, now);
export const forgetOlderThan = (days, now = Date.now()) => forgetBetween(0, now - days * DAY);

// Best matches first; without a query the newest first.
export function pick(visits, { query = "", kind = "", days = 0, limit = 50 } = {}, now = Date.now()) {
  const words = wordsOf(query);
  const recent = visits.filter((v) => (!kind || v.kind === kind) && (!days || v.last >= now - days * DAY)).sort((a, b) => b.last - a.last);
  if (!query.trim()) return recent.slice(0, limit);
  return recent.map((visit) => {
    const head = lower(`${visit.title} ${visit.query} ${visit.url}`);
    const text = lower(visit.text);
    return { visit, score: words.reduce((sum, w) => sum + (head.includes(w) ? 3 : 0) + (head.includes(stem(w)) ? 2 : 0) + (text.includes(stem(w)) ? 1 : 0), 0) };
  }).filter((v) => v.score).sort((a, b) => b.score - a.score || b.visit.last - a.visit.last).slice(0, limit).map((v) => v.visit);
}

export const search = async (options) => pick(await everything(), options);
