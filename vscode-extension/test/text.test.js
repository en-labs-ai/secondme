const test = require("node:test");
const assert = require("node:assert/strict");
const { applyEdit, applyEdits, cut, diffLines, diffStat, plural, rankFiles, tail } = require("../lib/text");

const edit = (text, old_text, new_text, replace_all) => applyEdit(text, { old_text, new_text, replace_all }, "x.py");

test("an edit replaces exactly one occurrence, literally", () => {
  assert.equal(edit("a = 1\nb = 2", "b = 2", "b = $& $1"), "a = 1\nb = $& $1");
  assert.throws(() => edit("a\nb\na", "a", "c"), /occurs 2 times in x\.py \(lines 1, 3\)/);
  assert.throws(() => edit("a", "z", "b"), /not found in x\.py/);
  assert.throws(() => edit("a", "", "b"), /empty/);
  assert.throws(() => edit("a", "a", "a"), /the same/);
  assert.equal(edit("a b a", "a", "$&", true), "$& b $&");
});

test("an edit keeps Windows line endings", () => {
  assert.equal(edit("a\r\nb\r\nc", "a\nb", "x\ny\nz"), "x\r\ny\r\nz\r\nc");
  assert.equal(edit("if x:\r\n    a\r\n    b\r\n", "a\nb", "c"), "if x:\r\n    c\r\n");
});

test("line numbers copied from read_file are ignored", () => {
  assert.equal(edit("def f():\n    return 1\n", "    1  def f():\n    2      return 1", "    1  def f():\n    2      return 2"), "def f():\n    return 2\n");
  assert.equal(edit("def f():\n    return 1\n", "    2      return 1", "    return 2"), "def f():\n    return 2\n");
  assert.equal(edit("1  one\n2  two", "1  one", "1  uno"), "1  uno\n2  two"); // really in the file
});

test("wrong indentation and spaces at line ends still fit, and the new text is indented like the file", () => {
  const file = "class A:\n    def f(self):  \n        x = 1\n\n        return x\n";
  assert.equal(edit(file, "def f(self):\n    x = 1\n\n    return x", "def f(self):\n    if y:\n        x = 2\n\n    return x"),
    "class A:\n    def f(self):\n        if y:\n            x = 2\n\n        return x\n");
  assert.equal(edit("a\n  b\n", "    a\n      b\n", "    a\n      c\n"), "a\n  c\n"); // indented too much
  assert.throws(() => edit("a:\n    b\n", "  a:\n        b\n", "x"), /not found/); // not the same shift: could change the meaning
  assert.throws(() => edit(" a\n  a\n", "a ", "b"), /occurs 2 times.*lines 1, 2/);
  assert.equal(edit(" a\n  a\n", "a ", "b", true), " b\n  b\n");
  assert.equal(edit("x\n  gone \ny", "gone\n", ""), "x\ny");
});

test("a failed edit says what the file really has there", () => {
  assert.throws(() => edit("one\ndef f(a, b):\n    return a + b\nend", "def f(a):\n    return a + b", "x"),
    (error) => /from line 2/.test(error.message) && error.message.includes("def f(a, b):\n    return a + b"));
});

test("several edits: all or none", () => {
  const edits = [{ old_text: "a", new_text: "b" }, { old_text: "b", new_text: "c" }];
  assert.equal(applyEdits("a", edits, "x"), "c");
  assert.throws(() => applyEdits("a", [edits[0], { old_text: "zz", new_text: "" }], "x"), /^Error: Edit 2 of 2: .*None of the edits was made/s);
});

test("diffs show every changed place with context, not what lies between", () => {
  assert.equal(diffStat("1\n2\n3", "1\nx\ny\n3"), "+2 −1 lines");
  assert.deepEqual(diffLines("1\n2\n3", "1\nx\n3"), [[" ", "1"], ["-", "2"], ["+", "x"], [" ", "3"]]);
  const before = Array.from({ length: 30 }, (_, i) => `l${i + 1}`);
  const after = before.map((l) => (l === "l5" || l === "l25" ? `${l}!` : l));
  assert.equal(diffStat(before.join("\n"), after.join("\n")), "+2 −2 lines");
  assert.deepEqual(diffLines(before.join("\n"), after.join("\n"), 1), [["@", "line 4"], [" ", "l4"], ["-", "l5"], ["+", "l5!"], [" ", "l6"],
    ["@", "line 24"], [" ", "l24"], ["-", "l25"], ["+", "l25!"], [" ", "l26"]]);
  assert.equal(diffLines("", Array(400).fill("a").join("\n")).length, 301);
  assert.equal(diffStat("a", ""), "+0 −1 lines");
});

test("a diff turns the old text into the new one", () => {
  let seed = 7;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 300; round++) {
    const a = Array.from({ length: random(12) + 1 }, () => "abcd"[random(4)]);
    const b = Array.from({ length: random(12) + 1 }, () => "abcd"[random(4)]);
    const lines = diffLines(a.join("\n"), b.join("\n"), 100);
    assert.equal(lines.filter(([k]) => k !== "+").map(([, l]) => l).join("\n"), a.join("\n") === b.join("\n") ? "" : a.join("\n"));
    assert.equal(lines.filter(([k]) => k !== "-").map(([, l]) => l).join("\n"), a.join("\n") === b.join("\n") ? "" : b.join("\n"));
  }
});

test("long text is shortened at the start or the end", () => {
  assert.equal(tail("abcdef", 3), "… (start cut)\ndef");
  assert.equal(cut("abcdef", 3), "abc\n… (3 more characters)");
  assert.equal(cut("abc", 3), "abc");
  assert.equal(plural(1, "match", "matches") + plural(2, "file"), "1 match2 files");
});

test("file suggestions: best names first", () => {
  const files = ["docs/chat/notes.md", "src/webchat.js", "media/chat.css", "media/chat.js", "src/a.py"];
  assert.deepEqual(rankFiles(files, "chat"), ["media/chat.js", "media/chat.css", "src/webchat.js", "docs/chat/notes.md"]);
  assert.deepEqual(rankFiles(files, "media/ch"), ["media/chat.js", "media/chat.css"]);
  assert.equal(rankFiles(files, "", 2).length, 2);
  assert.deepEqual(rankFiles(files, "zzz"), []);
});
