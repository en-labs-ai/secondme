// Addresses and page texts: what may be remembered, what was searched, what fits into a question.

const TRACKING = /^(utm_.*|fbclid|gclid|gbraid|wbraid|dclid|msclkid|yclid|mc_eid|igshid|ref_src|_hs\w+)$/i;
const SECRET = /(token|secret|passw|session|sid$|auth|api_?key|^key$|^code$|signature|^sig$|otp|jwt|credential)/i;

// Without what follows people around; without the "#part" (unless the page's address lives in it: "#/inbox").
export function cleanUrl(address) {
  const url = new URL(address);
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
  if (!/^#[!/]/.test(url.hash)) url.hash = "";
  return url.href;
}

// For the memory: also without secrets that some sites put into addresses.
export function urlToRemember(address) {
  const url = new URL(cleanUrl(address));
  url.username = url.password = "";
  for (const name of [...url.searchParams.keys()]) if (SECRET.test(name)) url.searchParams.delete(name);
  return url.href;
}

// ---- searches: { query, engine }, or null when the address is no search ----

const PARAMS = ["q", "query", "search_query", "search", "text", "p", "k", "keyword", "keywords", "term", "s"];
const ENGINES = /(^|\.)(google|bing|duckduckgo|yandex|yahoo|ecosia|startpage|brave|qwant|baidu|kagi)\./;
const SEARCH_PATH = /\/(search|results|ara|arama|sr|s|find|suche|recherche|buscar)\b/i;

export function searchOf(address) {
  let url;
  try { url = new URL(address); } catch { return null; }
  const host = url.hostname.replace(/^www\./, "");
  const engine = ENGINES.test(`.${host}`) && (SEARCH_PATH.test(url.pathname) || url.pathname === "/");
  if (!engine && !SEARCH_PATH.test(url.pathname)) return null;
  const name = PARAMS.find((p) => url.searchParams.get(p)?.trim());
  if (!name) return null;
  return { query: url.searchParams.get(name).trim().slice(0, 300), site: host, url: `${url.origin}${url.pathname}?${new URLSearchParams({ [name]: url.searchParams.get(name) })}` };
}

// ---- never remembered: mail, chats, money, health, sign-in pages, this computer and the company's own network ----

const PRIVATE_HOST = new RegExp([
  String.raw`(^|\.)(mail|webmail|email|outlook|accounts?|login|signin|auth|sso|idp|pay|payments?|checkout|banking|wallet)\.`,
  String.raw`(^|\.)(gmail|protonmail|paypal|stripe|wise|revolut|papara|binance|coinbase|btcturk)\.`,
  String.raw`(^|\.)(web\.whatsapp|web\.telegram|messages\.google|teams\.microsoft|teams\.live|messenger|discord|signal)\.`,
  String.raw`bank|banka|garantibbva|garanti\.|yapikredi|teb\.com|denizbank|qnb|turkiye\.gov|enabiz|e-?nabiz|mhrs|hastane|hospital|onepassword|1password|bitwarden|lastpass`,
].join("|"), "i");
const PRIVATE_PATH = /\/(login|log-in|signin|sign-in|signup|register|oauth2?|authorize|checkout|payment|odeme|giris|oturum|uye-girisi|reset-?password|password)(\/|$|\?|\.)/i;

export function isPrivate(address, never = []) {
  let url;
  try { url = new URL(address); } catch { return true; }
  const host = url.hostname.toLowerCase();
  if (!/^https?:$/.test(url.protocol)) return true;
  if (!host.includes(".") || host.startsWith("[") || /^[\d.]+$/.test(host) || /\.(local|lan|internal|intranet|corp|home)$/.test(host)) return true;
  return PRIVATE_HOST.test(host) || PRIVATE_PATH.test(`${url.pathname}?`) || never.some((site) => host === site || host.endsWith(`.${site}`));
}

// "https://www.Example.com/x" or "example.com" -> "example.com"
export function siteOf(text) {
  const site = String(text).trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[/:?#]/)[0];
  return /^[^\s.]+(\.[^\s.]+)+$/.test(site) ? site : "";
}

// ---- words: Turkish endings differ ("ayakkabılar", "ayakkabı"), so the start of a long word is what is compared ----

const COMMON = new Set(("the and for with from that this what which when where who how was were did does have about page site search searched "
  + "looked look read find show tell last week month yesterday today neydi nedir hangi hangisi bir bu şu için hakkında ile olan sayfa sayfayı "
  + "site aradım arama baktım okudum geçen hafta gün dün bugün göster bul").split(" "));

export const lower = (text) => String(text || "").replace(/İ/g, "i").toLowerCase();

export function wordsOf(text) {
  const words = [...new Set(lower(text).match(/[\p{L}\p{N}]+/gu) || [])].filter((w) => w.length > 1);
  const telling = words.filter((w) => !COMMON.has(w));
  return (telling.length ? telling : words).slice(0, 12);
}

export const stem = (word) => (word.length <= 5 ? word : word.slice(0, Math.max(5, Math.floor((word.length * 2) / 3))));

// ---- a long page: its beginning and the parts that fit the question (without any: parts from everywhere) ----

export function fitting(text, question, limit) {
  if (text.length <= limit) return text;
  const SIZE = 1500;
  const parts = [];
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + SIZE, text.length);
    const line = text.lastIndexOf("\n", end);
    if (end < text.length && line > at + SIZE / 2) end = line;
    parts.push(text.slice(at, end));
    at = end;
  }
  const stems = wordsOf(question).map(stem);
  const room = Math.max(1, Math.floor(limit / SIZE));
  const step = parts.length / room;
  const spread = new Set(Array.from({ length: room }, (_, i) => Math.floor(i * step)));
  const ranked = parts.map((part, i) => {
    const words = lower(part);
    const hits = stems.filter((s) => words.includes(s)).length;
    return { i, score: (i < 2 ? 1000 : 0) + hits * 10 + (spread.has(i) ? 1 : 0) };
  }).sort((a, b) => b.score - a.score || a.i - b.i);
  const kept = ranked.slice(0, room).map((p) => p.i).sort((a, b) => a - b);
  return kept.map((i, n) => (n && kept[n - 1] !== i - 1 ? `\n[… part of the page left out …]\n${parts[i]}` : parts[i])).join("");
}
