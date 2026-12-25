const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { inside, isProtected, isSecret, needsApproval, realRelative } = require("../lib/safety");

test("secret files are recognised, example files are not", () => {
  for (const name of [".env", ".env.local", "api/.ENV.Production", "prod.env", ".envrc", ".env.", ".env::$DATA", "certs\\server.key", "a.pem",
    ".ssh/id_rsa", ".npmrc", "credentials.json", ".aws/credentials", "client_secret_123.json", "service-account-prod.json",
    "config/secrets.yaml", ".git/config"]) assert.ok(isSecret(name), name);
  for (const name of [".env.example", ".env.server.example", ".env.sample", "environment.ts", "env.d.ts", "id_rsa.pub", "keys.py",
    "secrets.py", "src/config", "keyboard.js", "README.md"]) assert.ok(!isSecret(name), name);
});

test("git, editor and hook folders are protected at any depth", () => {
  for (const name of [".git/hooks/pre-commit", "sub/.git/config", ".VSCODE\\tasks.json", ".husky/pre-push", ".git./hooks/x"]) assert.ok(isProtected(name), name);
  for (const name of [".github/workflows/ci.yml", ".gitignore", "src/git/a.py", "../x"]) assert.ok(!isProtected(name), name);
});

test("what asks in each mode", () => {
  const asks = (kind, ...paths) => ["ask", "acceptEdits", "auto", "plan"].filter((mode) => needsApproval(kind, mode, ...paths));
  const always = ["ask", "acceptEdits", "auto", "plan"];
  assert.deepEqual(asks("edit", "src/a.js"), ["ask", "plan"]);
  assert.deepEqual(asks("image", "logo.png"), ["ask", "plan"]);
  for (const kind of ["delete", "rename", "command"]) assert.deepEqual(asks(kind, "a"), ["ask", "acceptEdits", "plan"], kind);
  assert.deepEqual(asks("read", "src/a.js"), []);
  assert.deepEqual(asks("read", ".git/HEAD"), []);
  assert.deepEqual(asks("read", ".env"), always);
  assert.deepEqual(asks("edit", ".git/hooks/pre-commit"), always);
  assert.deepEqual(asks("rename", ".env", "notes.txt"), always); // else it could be read under the new name
  assert.deepEqual(asks("rename", "x", ".husky/pre-push"), always);
  assert.deepEqual(asks("edit", "notes.txt", ".vscode/tasks.json"), always); // a link into a protected folder
});

test("paths stay inside the project", () => {
  const root = path.resolve("/project");
  assert.equal(inside(root, "src/a.js"), path.join(root, "src", "a.js"));
  assert.equal(inside(root, "..config/a"), path.join(root, "..config", "a")); // a real name, not a way out
  for (const bad of ["../other/a", "..", "", undefined, path.resolve("/etc/passwd"), "a/../../b"]) assert.throws(() => inside(root, bad));
});

test("links are followed to the real file", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "secondme-ext-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
  fs.symlinkSync(path.join(root, ".git", "hooks"), path.join(root, "tools"), "junction"); // needs no admin rights on Windows
  assert.equal(realRelative(root, path.join(root, "tools", "new", "pre-commit")), path.join(".git", "hooks", "new", "pre-commit"));
  assert.equal(realRelative(root, path.join(root, "not", "there.txt")), path.join("not", "there.txt"));
});
