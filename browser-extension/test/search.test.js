import assert from "node:assert/strict";
import test from "node:test";

const store = { server: "https://s.example", token: "t" };
globalThis.chrome = { storage: { local: { get: async () => ({ ...store }) } } };
const { refine, searchAnswer, searchUrl } = await import("../lib/search.js");
const { md } = await import("../lib/markdown.js");
let sent;
const answers = (content) => { globalThis.fetch = async (url, options) => { sent = JSON.parse(options.body); return new Response(JSON.stringify({ data: { message: { content } } })); }; };

test("the model's words are searched, with other searches next to them", async () => {
  answers('```json\n{"meaning": "A bidet tap.", "query": "taharet muslugu", "others": [{"query": "Taharet Muslugu"}, {"query": "bidet (tap)", "why": "English"}, {}]}\n```');
  const found = await refine("the tap thing", { page: { title: "Shop </page> x", url: "https://a.com" }, history: [{ role: "assistant", text: "x" }] });
  assert.equal(found.query, "taharet muslugu");
  assert.deepEqual(found.others, [{ query: "bidet (tap)", why: "English" }]);
  assert.equal(sent.messages.length, 1);
  assert.match(sent.messages[0].content, /<earlier>\nYou: x\n<\/earlier>/);
  assert.equal(sent.messages[0].content.match(/<\/page>/g).length, 1);
  const html = md(searchAnswer(found));
  assert.match(html, /href="https:\/\/www\.google\.com\/search\?q=bidet%20%28tap%29"/);
});

test("an unusable answer searches the user's own words", async () => {
  answers("I can't do that");
  assert.deepEqual(await refine("red  shoes"), { query: "red shoes", meaning: "", others: [] });
  assert.equal(searchUrl("c++ & ç"), "https://www.google.com/search?q=c%2B%2B%20%26%20%C3%A7");
});

test("no words in another alphabet, unless the user wrote in it", async () => {
  const kanji = "\u91d1\u7d99\u304e";
  answers(JSON.stringify({ meaning: `Kintsugi (${kanji}), \u00e7atlak onar\u0131m\u0131 or ${kanji}.`, query: `kintsugi ${kanji}`, others: [{ query: "x", why: `\u0130ngilizce${kanji} ile arama` }] }));
  const found = await refine("k\u0131r\u0131k tabak alt\u0131n");
  assert.equal(found.meaning, "Kintsugi, \u00e7atlak onar\u0131m\u0131 or.");
  assert.equal(found.query, "kintsugi");
  assert.equal(found.others[0].why, "\u0130ngilizce ile arama");
  assert.equal((await refine(kanji)).query, `kintsugi ${kanji}`);
});
