import assert from "node:assert/strict";
import test from "node:test";
import { pick } from "../lib/history.js";

const DAY = 24 * 3600 * 1000;
const NOW = 1000 * DAY;
const visit = (kind, title, days, more = {}) => ({ id: title, kind, title, query: "", url: "https://x.com/", text: "", last: NOW - days * DAY, ...more });
const visits = [
  visit("page", "Koşu ayakkabıları rehberi", 9, { text: "taban ve yastıklama" }),
  visit("page", "FastAPI docs", 1, { text: "server-sent events" }),
  visit("search", "", 2, { id: "s", query: "ayakkabı numarası" }),
  visit("page", "Old news", 80, { text: "events" }),
];
const titles = (options) => pick(visits, options, NOW).map((v) => v.title || v.query);

test("newest first without a query, best match first with one", () => {
  assert.deepEqual(titles(), ["FastAPI docs", "ayakkabı numarası", "Koşu ayakkabıları rehberi", "Old news"]);
  assert.deepEqual(titles({ query: "koşu ayakkabısı" }), ["Koşu ayakkabıları rehberi", "ayakkabı numarası"]);
  assert.deepEqual(titles({ query: "events" }), ["FastAPI docs", "Old news"]);
  assert.deepEqual(titles({ query: "zebra" }), []);
});

test("filters: kind, days, limit", () => {
  assert.deepEqual(titles({ kind: "search" }), ["ayakkabı numarası"]);
  assert.deepEqual(titles({ query: "events", days: 7 }), ["FastAPI docs"]);
  assert.equal(titles({ limit: 2 }).length, 2);
});
