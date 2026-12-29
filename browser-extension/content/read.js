// Runs in the page (in the extension's own isolated world): what a person can read on it.

globalThis.secondmeRead = () => {
  const MAX = 200000;
  const tidy = (text) => (text || "").replace(/[ \t\u00a0]+/g, " ").replace(/\n\s*\n\s*/g, "\n\n").trim();
  // The article or main part when the page has a real one, else everything that is visible.
  const main = [...document.querySelectorAll("article, main, [role=main]")]
    .map((el) => tidy(el.innerText)).sort((a, b) => b.length - a.length)[0] || "";
  const all = tidy(document.body?.innerText);
  const text = main.length > 500 && main.length > all.length * 0.3 ? main : all;
  const description = document.querySelector('meta[name="description"], meta[property="og:description"]')?.content || "";
  return {
    url: location.href,
    title: document.title || location.hostname,
    description: description.slice(0, 600),
    text: text.slice(0, MAX),
    selection: String(getSelection() || "").trim().slice(0, 20000),
    // a page that asks for a password or a card is never remembered
    sensitive: Boolean(document.querySelector('input[type="password"], input[autocomplete^="cc-"]')),
  };
};
