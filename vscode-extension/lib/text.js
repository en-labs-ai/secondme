// Text helpers: exact replacement, diffs, shortening, ranking file names. No vscode here, so they can be tested.

function occurrences(text, part) {
  return text.split(part).length - 1;
}

// Replace the only occurrence of oldText; in a Windows file "\n" in oldText also matches "\r\n".
function replaceOnce(text, oldText, newText, name) {
  if (!oldText) throw new Error("old_text is empty");
  let count = occurrences(text, oldText);
  if (count === 0 && text.includes("\r\n") && !oldText.includes("\r\n")) {
    oldText = oldText.replace(/\n/g, "\r\n");
    newText = newText.replace(/\r?\n/g, "\r\n");
    count = occurrences(text, oldText);
  }
  if (count !== 1) {
    throw new Error(`old_text occurs ${count} times in ${name}; it must occur exactly once (read the file and copy the text exactly)`);
  }
  return text.replace(oldText, () => newText);
}

// The lines that differ: a[start..endA) became b[start..endB).
function changedRange(before, after) {
  const a = before ? before.split(/\r?\n/) : [];
  const b = after.split(/\r?\n/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return { a, b, start, endA, endB };
}

function diffStat(before, after) {
  const { start, endA, endB } = changedRange(before, after);
  return `+${endB - start} −${endA - start} lines`;
}

// The changed lines with 2 lines of context: [[" " | "+" | "-", line], ...] for the chat's diff card.
function diffLines(before, after) {
  const { a, b, start, endA, endB } = changedRange(before, after);
  const lines = [
    ...a.slice(Math.max(0, start - 2), start).map((l) => [" ", l]),
    ...a.slice(start, endA).map((l) => ["-", l]),
    ...b.slice(start, endB).map((l) => ["+", l]),
    ...b.slice(endB, endB + 2).map((l) => [" ", l]),
  ];
  return lines.length > 300 ? [...lines.slice(0, 300), [" ", `… ${lines.length - 300} more lines`]] : lines;
}

function tail(text, size) {
  return text.length > size ? `… (start cut)\n${text.slice(-size)}` : text;
}

function cut(text, size) {
  return text.length > size ? `${text.slice(0, size)}\n… (${text.length - size} more characters)` : text;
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

module.exports = { cut, diffLines, diffStat, rankFiles, replaceOnce, tail };
