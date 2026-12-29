// Only registered while "Remember what I search and read" is on. A page counts as read after 10 visible seconds;
// a search counts at once. The background decides whether it is remembered (private sites never are).

if (!globalThis.secondmeWatching) {
  globalThis.secondmeWatching = true;
  const READ_SECONDS = 10;
  const SEARCH_SECONDS = 2;
  let url = "";
  let seconds = 0;
  const timer = setInterval(() => {
    if (!chrome.runtime?.id) return clearInterval(timer); // the extension was updated or removed
    if (location.href !== url) { url = location.href; seconds = 0; } // also pages that change without loading
    if (document.visibilityState !== "visible") return;
    seconds += 1;
    if (seconds !== SEARCH_SECONDS && seconds !== READ_SECONDS) return;
    const { title, text, sensitive } = globalThis.secondmeRead();
    chrome.runtime.sendMessage({
      type: "seen", url, title, sensitive, read: seconds === READ_SECONDS, text: text.slice(0, 4000),
    }).catch(() => {});
  }, 1000);
}
