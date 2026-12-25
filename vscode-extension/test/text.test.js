const test = require("node:test");
const assert = require("node:assert/strict");
const { cut, diffLines, diffStat, rankFiles, replaceOnce, tail } = require("../lib/text");

test("replaceOnce replaces exactly one occurrence, literally", () => {
  assert.equal(replaceOnce("a = 1\nb = 2", "b = 2", "b = $& $1", "x.py"), "a = 1\nb = $& $1");
  assert.throws(() => replaceOnce("aa", "a", "b", "x.py"), /occurs 2 times in x\.py/);
  assert.throws(() => replaceOnce("a", "z", "b", "x.py"), /occurs 0 times/);
  assert.throws(() => replaceOnce("a", "", "b", "x.py"), /empty/);
});

test("replaceOnce keeps Windows line endings", () => {
  assert.equal(replaceOnce("a\r\nb\r\nc", "a\nb", "x\ny\nz", "f"), "x\r\ny\r\nz\r\nc");
});

test("diffs show the changed lines with context", () => {
  assert.equal(diffStat("1\n2\n3", "1\nx\ny\n3"), "+2 −1 lines");
  assert.deepEqual(diffLines("1\n2\n3", "1\nx\n3"), [[" ", "1"], ["-", "2"], ["+", "x"], [" ", "3"]]);
  assert.equal(diffLines("", Array(400).fill("a").join("\n")).length, 301);
});

test("long text is shortened at the start or the end", () => {
  assert.equal(tail("abcdef", 3), "… (start cut)\ndef");
  assert.equal(cut("abcdef", 3), "abc\n… (3 more characters)");
  assert.equal(cut("abc", 3), "abc");
});

test("file suggestions: best names first", () => {
  const files = ["docs/chat/notes.md", "src/webchat.js", "media/chat.css", "media/chat.js", "src/a.py"];
  assert.deepEqual(rankFiles(files, "chat"), ["media/chat.js", "media/chat.css", "src/webchat.js", "docs/chat/notes.md"]);
  assert.deepEqual(rankFiles(files, "media/ch"), ["media/chat.js", "media/chat.css"]);
  assert.equal(rankFiles(files, "", 2).length, 2);
  assert.deepEqual(rankFiles(files, "zzz"), []);
});
