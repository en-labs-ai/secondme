const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const search = require("../lib/search");

// ripgrep of the VS Code on this computer (RIPGREP: another one)
const versions = path.join(process.env.LOCALAPPDATA || "", "Programs/Microsoft VS Code");
const apps = [path.join(versions, "resources/app"), "/usr/share/code/resources/app", "/Applications/Visual Studio Code.app/Contents/Resources/app",
  ...(fs.existsSync(versions) ? fs.readdirSync(versions).map((d) => path.join(versions, d, "resources/app")) : [])];
const rg = process.env.RIPGREP || apps.map(search.ripgrep).find(Boolean);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "secondme-search-"));
const put = (rel, content) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), content); };
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

put("src/app.py", "def get_user():\n    pass\n\ndef set_user():\n    pass\n");
put("src/a [x]/şık.py", "# TODO: get_user\r\n");
put("web/app.js", "// Get_User\n");
put("node_modules/lib/index.js", "get_user\n");
put("dist/out.js", "get_user\n");
put(".env", "KEY=get_user\n");
put("keys [1]/id_rsa", "get_user\n");
put(".git/config", "get_user\n");
put("logo.png", Buffer.from([0x89, 0, 1, 2, 0]));

const find = async (options) => (await search.lines(rg, root, options)).found.map((l) => `${l.file}:${l.line}`);

test("files: hidden ones too, without git's, packages and build output", { skip: !rg }, async () => {
  assert.deepEqual(await search.files(rg, root), [".env", "keys [1]/id_rsa", "logo.png", "src/a [x]/şık.py", "src/app.py", "web/app.js"]);
  assert.deepEqual(await search.files(rg, root, { pattern: "*.py" }), ["src/a [x]/şık.py", "src/app.py"]);
  assert.deepEqual(await search.files(rg, root, { pattern: "src/*.py" }), ["src/app.py"]);
  for (const folder of ["web", "web/", "./web", "web\\"]) assert.deepEqual(await search.files(rg, root, { pattern: folder }), ["web/app.js"], folder);
  assert.deepEqual(await search.files(rg, root, { pattern: "*.rs" }), []);
});

test("lines: any case, sorted, never from files that may hold secrets", { skip: !rg }, async () => {
  assert.deepEqual(await find({ text: "get_user" }), ["src/a [x]/şık.py:1", "src/app.py:1", "web/app.js:1"]);
  const { result, summary } = search.report(await search.lines(rg, root, { text: "get_user" }), "get_user");
  assert.equal(result, "src/a [x]/şık.py:1: # TODO: get_user\nsrc/app.py:1: def get_user():\nweb/app.js:1: // Get_User\n"
    + "(2 file(s) that may hold secrets were not searched)");
  assert.equal(summary, "3 matches in 3 files");
  // the answer is the same whether the secret file has a hit or not
  const without = search.report(await search.lines(rg, root, { text: "KEY=", pattern: ".env" }), "KEY=").result;
  assert.equal(without.replace("KEY=", "x"), search.report(await search.lines(rg, root, { text: "nothing", pattern: ".env" }), "x").result);
});

test("lines: plain text is no pattern, regular expressions are", { skip: !rg }, async () => {
  assert.deepEqual(await find({ text: "get_user()" }), ["src/app.py:1"]);
  assert.deepEqual(await find({ text: "def (get|set)_user", regex: true }), ["src/app.py:1", "src/app.py:4"]);
  assert.deepEqual(await find({ text: "def (?!get)", regex: true }), ["src/app.py:4"]); // look-around works too
  assert.deepEqual(await find({ text: "--files" }), []); // no option for ripgrep
  await assert.rejects(find({ text: "(", regex: true }), /regex parse error|unclosed|parenthes/i);
});

test("lines around a hit", { skip: !rg }, async () => {
  const { result } = search.report(await search.lines(rg, root, { text: "set_user", context: 1 }), "set_user", 1);
  assert.match(result, /^src\/app\.py:3- \nsrc\/app\.py:4: def set_user\(\):\nsrc\/app\.py:5- {5}pass/);
});

test(".gitignore counts, unless told otherwise", { skip: !rg }, async () => {
  put(".gitignore", "web/\n");
  try {
    assert.deepEqual(await find({ text: "get_user" }), ["dist/out.js:1", "src/a [x]/şık.py:1", "src/app.py:1"]);
    assert.deepEqual(await find({ text: "get_user", ignored: true }),
      ["dist/out.js:1", "node_modules/lib/index.js:1", "src/a [x]/şık.py:1", "src/app.py:1", "web/app.js:1"]);
  } finally {
    fs.rmSync(path.join(root, ".gitignore"));
  }
});

test("unsaved text is searched the same way", () => {
  const found = search.linesIn("a.js", "one\nTwo (x)\nthree\nfour", { text: "two (", context: 1 });
  assert.deepEqual(found.map((l) => [l.line, l.hit]), [[1, false], [2, true], [3, false]]);
});

test("many hits are cut", () => {
  const found = Array.from({ length: 150 }, (_, i) => ({ file: "a", line: i + 1, text: "x", hit: true }));
  assert.match(search.report({ found, secrets: 0 }, "x").result, /a:100: x\n… \(the first 100 hits/);
});
