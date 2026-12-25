// The file changes of one message, so they can be taken back together. No vscode here, so it can be tested.
//
// io (what undo needs from the editor): exists(path), read(path) -> bytes or null when there is no such file,
// write(path, bytes), remove(path), move(from, to), dirty(path) -> true when it has unsaved edits.

class Journal {
  constructor() {
    this.steps = [];
  }

  // before: the old bytes, null = the file is new
  wrote(path, before, after) {
    this.steps.push({ type: "wrote", path, before, after });
  }

  // before: null = a folder (its content isn't kept here, only in the recycle bin)
  removed(path, before) {
    this.steps.push({ type: "removed", path, before });
  }

  moved(from, to) {
    this.steps.push({ type: "moved", path: to, from });
  }

  files() {
    return [...new Set(this.steps.map((s) => s.path))];
  }

  // Newest change first. A file that changed since is left alone, with every earlier step on it.
  async undo(io) {
    const restored = new Set();
    const skipped = new Map(); // path -> why
    const blocked = new Set();
    for (const step of [...this.steps].reverse()) {
      const { path } = step;
      if (blocked.has(path)) {
        if (step.type === "moved") blocked.add(step.from);
        continue;
      }
      const reason = await this.undoStep(step, io).catch((error) => String(error.message || error));
      if (reason) {
        skipped.set(path, reason);
        restored.delete(path);
        blocked.add(path);
        if (step.type === "moved") blocked.add(step.from);
      } else {
        if (step.type === "moved") restored.delete(path);
        restored.add(step.type === "moved" ? step.from : path);
      }
    }
    return { restored: [...restored], skipped: [...skipped].map(([path, reason]) => ({ path, reason })) };
  }

  // Returns why it could not be undone, "" when it was.
  async undoStep(step, io) {
    const { path, before } = step;
    if (io.dirty(path)) return "it has unsaved changes";
    if (step.type === "moved") {
      if (await io.exists(step.from)) return "there is something with the old name again";
      await io.move(path, step.from);
      return "";
    }
    const now = await io.read(path);
    if (step.type === "removed") {
      if (!before) return "restore the folder from the recycle bin";
      if (now) return "there is a new file with this name";
      await io.write(path, before);
      return "";
    }
    if (same(now, before)) return ""; // already back (Ctrl+Z)
    if (!same(now, step.after)) return now ? "it changed since" : "it was deleted since";
    if (before) await io.write(path, before);
    else await io.remove(path);
    return "";
  }
}

function same(a, b) {
  return a && b ? Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0 : !a && !b;
}

module.exports = { Journal };
