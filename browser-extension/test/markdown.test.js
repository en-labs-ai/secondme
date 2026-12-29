import assert from "node:assert/strict";
import test from "node:test";
import { md } from "../lib/markdown.js";

test("nothing from a page or a model becomes live HTML", () => {
  assert.ok(!/<(img|script)/.test(md('<img src=x onerror=alert(1)> <script>x</script> ![pic](https://evil.com/?q=secret)')));
  assert.ok(!md("[click](javascript:alert(1)) [x](data:text/html,1)").includes("href"));
  assert.ok(!/href="[^"]*" onmouseover="/.test(md('[a](https://a.com/"onmouseover="x)')));
});

test("links, lists, tables, code and colours", () => {
  assert.match(md("see [docs](https://a.com/x)"), /<a href="https:\/\/a\.com\/x"[^>]*rel="noopener noreferrer">docs<\/a>/);
  assert.match(md("- a\n- b"), /<ul><li>a<\/li><li>b<\/li><\/ul>/);
  assert.match(md("| a | b |\n|---|---|\n| 1 | 2 |"), /<td>1<\/td>/);
  assert.match(md("```css\n:root { --a: 1 }\n```"), /<pre><code>:root/);
  assert.match(md("`#FF7A00`"), /data-color="#FF7A00"/);
});

test("bold and italic around links", () => {
  assert.match(md("Searched: **[red shoes](https://a.com/?q=a_b_c)** now"), /<strong><a href="https:\/\/a\.com\/\?q=a_b_c"[^>]*>red shoes<\/a><\/strong> now/);
  assert.match(md("**See https://a.com/x** and *[b](https://b.com)*"), /<strong>See <a href="https:\/\/a\.com\/x"[^>]*>https:\/\/a\.com\/x<\/a><\/strong> and <em><a /);
  assert.match(md("[**x**](https://a.com) and [y](javascript:1) **z**"), /<a [^>]*><strong>x<\/strong><\/a> and y <strong>z<\/strong>/);
});
