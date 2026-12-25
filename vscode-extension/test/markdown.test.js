const test = require("node:test");
const assert = require("node:assert/strict");
const { highlight, md } = require("../media/markdown");

test("text, headings, lists in lists, tables and quotes", () => {
  assert.equal(md("a\nb\n\n**c** and *d*, `e*f*`"), "<p>a<br>b</p><p><strong>c</strong> and <em>d</em>, <code>e*f*</code></p>");
  assert.equal(md("## Title\n---\n> quoted"), "<h3>Title</h3><hr><blockquote><p>quoted</p></blockquote>");
  assert.equal(md("1. one\n   - a\n   - b\n\n2. two\ntext"), "<ol><li>one<ul><li>a</li><li>b</li></ul></li><li>two</li></ol><p>text</p>");
  assert.equal(md("3. three\n- [x] done\n- [ ] open"), '<ol start="3"><li>three</li><li class="task"><span class="box">☑</span> done</li><li class="task"><span class="box">☐</span> open</li></ol>');
  assert.match(md("| a | b |\n|---|:-:|\n| 1 \\| 2 | `x` |"), /<th>a<\/th><th>b<\/th>.*<td>1 \| 2<\/td><td><code>x<\/code><\/td>/);
  assert.equal(md("| no table"), "<p>| no table</p>");
});

test("code blocks, also while they are still being written", () => {
  assert.match(md("Run:\n```bash\nls # all\n```\nDone"), /<p>Run:<\/p>.*<span>bash<\/span>.*<pre><code>ls <span class="com"># all<\/span><\/code><\/pre><\/div><p>Done<\/p>/);
  assert.match(md("```js\nlet a = 1;\n"), /<span class="key">let<\/span> a = <span class="num">1<\/span>;/);
  assert.match(md("````md\n```\ninner\n```\n````"), /<code>```\ninner\n```<\/code>/);
  assert.match(md("- step:\n\n  ```\n  indented\n    more\n  ```"), /<code>indented\n {2}more<\/code>/);
});

test("nothing in the text becomes HTML", () => {
  const bad = '<img src=x onerror=alert(1)> [x](javascript:alert(1)) [y](https://a.b/"onclick="x) `<b>` "q"';
  const html = md(`${bad}\n\n\`\`\`"><script>\n${bad}\n\`\`\`\n\n| ${bad} |\n|---|\n| <i> |`);
  assert.ok(!/<(img|script|b|i)\b/i.test(html), html);
  assert.ok(!/href="javascript|"onclick="/.test(html), html);
});

test("links: the web, and files with their line", () => {
  assert.equal(md("[docs](https://a.b/c_(d)) https://x.y/z_1_2."), '<p><a href="https://a.b/c_(d)" title="https://a.b/c_(d)">docs</a> <a href="https://x.y/z_1_2" title="https://x.y/z_1_2">https://x.y/z_1_2</a>.</p>');
  const link = (path, line, label) => `<a class="file" role="link" tabindex="0" data-path="${path}" data-line="${line}">${label}</a>`;
  assert.equal(md("see src/a.py:12"), `<p>see ${link("src/a.py", 12, "src/a.py:12")}</p>`);
  assert.equal(md("[the code](src/a.py#L7-L9) and [b](docs/b.md)"), `<p>${link("src/a.py", 7, "the code")} and ${link("docs/b.md", "", "b")}</p>`);
  assert.equal(md("`src/a.py`, `print(x)`"), `<p><code>${link("src/a.py", "", "src/a.py")}</code>, <code>print(x)</code></p>`);
});

test("colours never change the code", () => {
  const text = (html) => html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  const code = "# x \"y\"\ndef f(a='<b>'):  # ünïcode\n  return \"\"\"a\n'b\"\"\" + `c` // 2 /* 3 */ -- 4 <!-- 5 -->\n&amp; 'open";
  for (const language of ["python", "js", "sql", "html", "json", "", "diff", "nonsense"]) assert.equal(text(highlight(code, language)), code, language);
  assert.match(highlight("def f(): return 'a#b'", "python"), /<span class="key">def<\/span> <span class="fun">f<\/span>.*<span class="str">&#39;a#b&#39;<\/span>/);
});
