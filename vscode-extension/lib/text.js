// Text helpers: replacements, diffs, shortening, ranking file names. No vscode here, so they can be tested.

// ---- replacing text: exact first, then forgiving about what models often get wrong ----

// edit: { old_text, new_text, replace_all }. Throws with a message that helps the model to do better.
function applyEdit(text, edit, name) {
  const oldText = edit.old_text || "";
  const newText = edit.new_text || "";
  if (!oldText) throw new Error("old_text is empty");
  if (oldText === newText) throw new Error("old_text and new_text are the same");
  for (const [from, to] of [[oldText, newText], withoutLineNumbers(oldText, newText)].filter(Boolean)) {
    const result = replaceExact(text, from, to, edit.replace_all, name) ?? replaceLines(text, from, to, edit.replace_all, name);
    if (result !== null) return result;
  }
  throw new Error(`old_text was not found in ${name}. ${closest(text, oldText)}`);
}

// Several edits, each on the result of the one before; none counts when one fails.
function applyEdits(text, edits, name) {
  return edits.reduce((result, edit, i) => {
    try {
      return applyEdit(result, edit, name);
    } catch (error) {
      throw new Error(edits.length > 1 ? `Edit ${i + 1} of ${edits.length}: ${error.message} None of the edits was made.` : error.message);
    }
  }, text);
}

function tooMany(count, lines, name) {
  return new Error(`old_text occurs ${count} times in ${name} (lines ${lines.slice(0, 8).join(", ")}${lines.length > 8 ? ", …" : ""}); `
    + "it must occur exactly once: add the lines around it, or set replace_all");
}

// null = not found. In a Windows file "\n" in oldText also matches "\r\n".
function replaceExact(text, oldText, newText, all, name) {
  if (!text.includes(oldText) && text.includes("\r\n") && !oldText.includes("\r\n")) {
    oldText = oldText.replace(/\n/g, "\r\n");
    newText = newText.replace(/\r?\n/g, "\r\n");
  }
  const parts = text.split(oldText);
  if (parts.length === 1) return null;
  if (parts.length > 2 && !all) {
    let line = 1;
    throw tooMany(parts.length - 1, parts.slice(0, -1).map((part) => (line += part.split("\n").length - 1) && line), name);
  }
  return parts.join(newText);
}

// read_file shows "   12  code": the numbers are no part of the file.
function withoutLineNumbers(oldText, newText) {
  const numbered = /^ *\d+(?: {2}|$)/;
  const strip = (text) => {
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
    return lines.every((line) => numbered.test(line)) ? lines.map((line) => line.replace(numbered, "")).join("\n") : null;
  };
  const old = strip(oldText);
  return old && [old, strip(newText) ?? newText];
}

// Whole lines that differ only in their indentation (all by the same amount) or in spaces at their end.
function replaceLines(text, oldText, newText, all, name) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const wanted = oldText.replace(/\r?\n$/, "").split(/\r?\n/);
  const hits = [];
  for (let at = 0; at + wanted.length <= lines.length; at++) {
    const shift = indentShift(lines, at, wanted);
    if (!shift) continue;
    hits.push({ at, shift });
    at += wanted.length - 1;
  }
  if (!hits.length) return null;
  if (hits.length > 1 && !all) throw tooMany(hits.length, hits.map((hit) => hit.at + 1), name);
  for (const { at, shift } of hits.reverse()) {
    const fresh = newText === "" ? [] : newText.replace(/\r?\n$/, "").split(/\r?\n/).map(shift);
    lines.splice(at, wanted.length, ...fresh);
  }
  return lines.join(eol);
}

// How to indent the new lines so they fit where `wanted` matches the lines at `at`; null = it doesn't match there.
function indentShift(lines, at, wanted) {
  const indent = (line) => line.match(/^[ \t]*/)[0];
  let shift = null; // [what the file has more, what it has less]
  for (let i = 0; i < wanted.length; i++) {
    const [have, want] = [lines[at + i], wanted[i]];
    if (have.trim() !== want.trim()) return null;
    if (!want.trim()) continue;
    const [a, b] = [indent(have), indent(want)];
    const now = a.endsWith(b) ? [a.slice(0, a.length - b.length), ""] : b.endsWith(a) ? ["", b.slice(0, b.length - a.length)] : null;
    if (!now || (shift && (shift[0] !== now[0] || shift[1] !== now[1]))) return null;
    shift = now;
  }
  if (!shift) return null; // only empty lines
  const [more, less] = shift;
  return (line) => (!line.trim() ? line : more + (line.startsWith(less) ? line.slice(less.length) : line.trimStart()));
}

// "The closest text is ...": what the file really says where old_text most likely belongs.
function closest(text, oldText) {
  const lines = text.split(/\r?\n/);
  const wanted = oldText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const places = new Map(); // where old_text would start -> how many of its lines are there
  wanted.slice(0, 40).forEach((line, i) => lines.forEach((have, at) => {
    if (have.trim() === line) places.set(at - i, (places.get(at - i) || 0) + line.length);
  }));
  const [best] = [...places].sort((a, b) => b[1] - a[1]);
  if (!best) return "Read the file again and copy the text exactly.";
  const from = Math.max(0, best[0]);
  const part = lines.slice(from, from + Math.min(wanted.length + 2, 20));
  return `The closest text is this (from line ${from + 1}):\n${part.join("\n")}\n`;
}

// ---- diffs ----

const MAX_CHANGES = 1500; // lines: a bigger difference is shown as one block

// The steps from the lines `a` to the lines `b`: [[" " | "-" | "+", line], ...] (Myers' algorithm).
function lineSteps(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const same = (lines) => lines.map((line) => [" ", line]);
  return [...same(a.slice(0, start)), ...changedSteps(a.slice(start, a.length - end), b.slice(start, b.length - end)),
    ...same(a.slice(a.length - end))];
}

function changedSteps(a, b) {
  const block = () => [...a.map((line) => ["-", line]), ...b.map((line) => ["+", line])];
  if (!a.length || !b.length) return block();
  const trace = [];
  let reach = new Map([[1, 0]]); // diagonal -> how far it goes in a
  for (let d = 0; d <= Math.min(a.length + b.length, MAX_CHANGES); d++) {
    trace.push(reach);
    const next = new Map(reach);
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (reach.get(k - 1) ?? -1) < (reach.get(k + 1) ?? -1)) ? reach.get(k + 1) : reach.get(k - 1) + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      next.set(k, x);
      if (x >= a.length && x - k >= b.length) return walkBack(a, b, trace, d, k);
    }
    reach = next;
  }
  return block();
}

function walkBack(a, b, trace, d, k) {
  const steps = [];
  let x = a.length;
  let y = b.length;
  for (; d >= 0; d--) {
    const reach = trace[d];
    const from = k === -d || (k !== d && (reach.get(k - 1) ?? -1) < (reach.get(k + 1) ?? -1)) ? k + 1 : k - 1;
    const startX = d ? reach.get(from) : 0;
    const startY = d ? startX - from : 0;
    for (; x > startX && y > startY; y--) steps.push([" ", a[--x]]);
    if (d) steps.push(from === k + 1 ? ["+", b[--y]] : ["-", a[--x]]);
    k = from;
  }
  return steps.reverse();
}

function steps(before, after) {
  return lineSteps(before ? before.split(/\r?\n/) : [], after ? after.split(/\r?\n/) : []);
}

function diffStat(before, after) {
  const all = steps(before, after);
  return `+${all.filter(([kind]) => kind === "+").length} −${all.filter(([kind]) => kind === "-").length} lines`;
}

// The changed lines with 2 lines of context for the chat's diff card: [[" " | "+" | "-", line], ...].
// ["@", "line 120"] stands where unchanged lines are left out.
function diffLines(before, after, context = 2) {
  const all = steps(before, after);
  const near = new Set();
  all.forEach(([kind], i) => {
    if (kind !== " ") for (let j = i - context; j <= i + context; j++) near.add(j);
  });
  const lines = [];
  let line = 1; // in the new file
  let left = false;
  all.forEach(([kind, text], i) => {
    if (near.has(i)) {
      if (left) lines.push(["@", `line ${line}`]);
      lines.push([kind, text]);
    }
    left = !near.has(i);
    if (kind !== "-") line++;
  });
  return lines.length > 300 ? [...lines.slice(0, 300), [" ", `… ${lines.length - 300} more lines`]] : lines;
}

// ---- shortening ----

function tail(text, size) {
  return text.length > size ? `… (start cut)\n${text.slice(-size)}` : text;
}

function cut(text, size) {
  return text.length > size ? `${text.slice(0, size)}\n… (${text.length - size} more characters)` : text;
}

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

// Files for "@query": names that start with it, then names containing it, then paths containing it.
function rankFiles(files, query, limit = 12) {
  const needle = query.toLowerCase();
  const rank = (file) => {
    const lower = file.toLowerCase();
    const name = lower.slice(lower.lastIndexOf("/") + 1);
    return name.startsWith(needle) ? 0 : name.includes(needle) ? 1 : lower.includes(needle) ? 2 : 3;
  };
  return files.map((file) => ({ file, rank: rank(file) })).filter((f) => f.rank < 3)
    .sort((x, y) => x.rank - y.rank || x.file.length - y.file.length || (x.file < y.file ? -1 : 1))
    .slice(0, limit).map((f) => f.file);
}

module.exports = { applyEdit, applyEdits, cut, diffLines, diffStat, plural, rankFiles, tail };
