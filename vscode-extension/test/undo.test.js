const test = require("node:test");
const assert = require("node:assert/strict");
const { Journal } = require("../lib/undo");

// A tiny file system: path -> text.
function disk(files, dirty = []) {
  return {
    files,
    dirty: (p) => dirty.includes(p),
    exists: async (p) => p in files,
    read: async (p) => (p in files ? Buffer.from(files[p]) : null),
    write: async (p, bytes) => { files[p] = bytes.toString(); },
    remove: async (p) => { delete files[p]; },
    move: async (from, to) => {
      if (!(from in files)) throw new Error("gone");
      files[to] = files[from];
      delete files[from];
    },
  };
}
const b = (text) => Buffer.from(text);

test("edits, new, deleted and moved files all go back, newest first", async () => {
  const journal = new Journal();
  journal.wrote("a", b("1"), b("2"));
  journal.wrote("a", b("2"), b("3"));
  journal.moved("a", "b");
  journal.wrote("b", b("3"), b("4"));
  journal.wrote("new", null, b("n"));
  journal.wrote("empty", b(""), b("x")); // an empty file is a file, not a missing one
  journal.removed("old", b("o"));
  const io = disk({ b: "4", new: "n", empty: "x" });
  const result = await journal.undo(io);
  assert.deepEqual(io.files, { a: "1", empty: "", old: "o" });
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.restored.sort(), ["a", "empty", "new", "old"]);
});

test("a file the person changed since is left alone, the others go back", async () => {
  const journal = new Journal();
  journal.wrote("a", b("1"), b("2"));
  journal.wrote("b", b("1"), b("2"));
  journal.wrote("b", b("2"), b("3"));
  const io = disk({ a: "2", b: "mine" });
  const result = await journal.undo(io);
  assert.deepEqual(io.files, { a: "1", b: "mine" });
  assert.deepEqual(result, { restored: ["a"], skipped: [{ path: "b", reason: "it changed since" }] });
});

test("nothing is overwritten: unsaved edits, a new file in the old place, a deleted folder", async () => {
  const journal = new Journal();
  journal.wrote("dirty", b("1"), b("2"));
  journal.removed("again", b("old"));
  journal.moved("from", "to");
  journal.removed("folder", null);
  const io = disk({ dirty: "2", again: "newer", from: "newer", to: "x" }, ["dirty"]);
  const result = await journal.undo(io);
  assert.deepEqual(io.files, { dirty: "2", again: "newer", from: "newer", to: "x" });
  assert.deepEqual(result.restored, []);
  assert.equal(result.skipped.length, 4);
});

test("already undone by hand (Ctrl+Z) counts as undone", async () => {
  const journal = new Journal();
  journal.wrote("a", b("1"), b("2"));
  journal.wrote("a", b("2"), b("3"));
  const io = disk({ a: "2" });
  assert.deepEqual(await journal.undo(io), { restored: ["a"], skipped: [] });
  assert.equal(io.files.a, "1");
});
