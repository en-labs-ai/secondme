import assert from "node:assert/strict";
import test from "node:test";
import { cleanUrl, fitting, isPrivate, searchOf, siteOf, stem, urlToRemember, wordsOf } from "../lib/pages.js";

test("addresses: tracking goes, what the page needs stays", () => {
  assert.equal(cleanUrl("https://a.com/x?id=5&utm_source=mail&fbclid=9#part"), "https://a.com/x?id=5");
  assert.equal(cleanUrl("https://a.com/#/inbox"), "https://a.com/#/inbox");
  assert.equal(urlToRemember("https://me:pw@a.com/x?id=5&access_token=abc&code=1&sessionid=7"), "https://a.com/x?id=5");
});

test("searches are recognised", () => {
  const query = (url) => searchOf(url)?.query;
  assert.equal(query("https://www.google.com/search?q=ko%C5%9Fu+ayakkab%C4%B1s%C4%B1&sca_esv=1"), "koşu ayakkabısı");
  assert.equal(query("https://duckduckgo.com/?q=fastapi+sse"), "fastapi sse");
  assert.equal(query("https://www.trendyol.com/sr?q=kulakl%C4%B1k&os=1"), "kulaklık");
  assert.equal(query("https://www.hepsiburada.com/ara?q=masa"), "masa");
  assert.equal(query("https://www.youtube.com/results?search_query=lofi"), "lofi");
  assert.equal(query("https://www.amazon.com.tr/s?k=ssd&ref=nb"), "ssd");
  assert.equal(query("https://github.com/search?type=code&q=httpx"), "httpx");
  for (const url of ["https://www.google.com/", "https://a.com/article?p=12", "https://maps.google.com/maps?q=x", "https://a.com/research?q=1", "nonsense"]) assert.equal(searchOf(url), null, url);
  assert.equal(searchOf("https://www.google.com/search?q=a&gs_lcrp=secret").url, "https://www.google.com/search?q=a");
});

test("private pages are never remembered", () => {
  for (const url of ["https://mail.google.com/mail/u/0/", "https://outlook.office.com/mail", "https://web.whatsapp.com/", "https://www.isbank.com.tr/", "https://sube.garantibbva.com.tr/x",
    "https://accounts.google.com/x", "https://shop.com/checkout/step2", "https://shop.com/login", "https://shop.com/giris?x=1", "https://enabiz.gov.tr/", "http://localhost:3000/", "http://192.168.1.5/",
    "http://intranet/", "http://wiki.corp/x", "chrome://settings", "https://paypal.com/x"]) assert.equal(isPrivate(url), true, url);
  for (const url of ["https://en.wikipedia.org/wiki/Bridge", "https://www.trendyol.com/x", "https://github.com/a/b", "https://news.site.com/loginless-future"]) assert.equal(isPrivate(url), false, url);
  assert.equal(isPrivate("https://forum.example.com/x", ["example.com"]), true);
  assert.equal(isPrivate("https://notexample.com/x", ["example.com"]), false);
});

test("site names", () => {
  assert.equal(siteOf(" https://www.Example.com/a?b "), "example.com");
  assert.equal(siteOf("nonsense"), "");
});

test("words: common ones go, Turkish endings don't matter", () => {
  assert.deepEqual(wordsOf("Geçen hafta baktığım AYAKKABI sayfası neydi?"), ["baktığım", "ayakkabi", "sayfası"]);
  assert.equal("ayakkabılar".startsWith(stem("ayakkabı")), true);
});

test("a long page: the beginning and the parts that fit the question", () => {
  const filler = Array.from({ length: 400 }, (_, i) => `Line ${i} about nothing in particular, just words.`);
  filler[300] = "The warranty lasts 27 months.";
  const text = filler.join("\n");
  const kept = fitting(text, "How long is the warranty?", 6000);
  assert.ok(kept.length < 7500 && kept.startsWith("Line 0") && kept.includes("27 months") && kept.includes("left out"));
  assert.ok(fitting(text, "Summarize", 9000).includes("Line 39")); // also from the end
  assert.equal(fitting("short", "x", 100), "short");
});
