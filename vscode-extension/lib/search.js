// Finding files and lines with ripgrep, the search program inside VS Code (no vscode import, so it can be tested).
// It is fast in big projects and leaves out what .gitignore leaves out.

const cp = require("child_process");
const fs = require("fs");
const path = require("path");
const { isSecret } = require("./safety");
const { plural } = require("./text");

const ALWAYS_SKIP = ["node_modules", ".venv", "venv", "__pycache__"];
const BUILD_FOLDERS = ["dist", "build", "target", "out", ".idea", ".gradle"]; // skipped when no .gitignore says what is built
const MAX_HITS = 100; // lines sent back to the model
const MAX_FILES = 500;

function ripgrep(appRoot) {
  const program = process.platform === "win32" ? "rg.exe" : "rg";
  for (const modules of ["node_modules.asar.unpacked", "node_modules"]) {
    for (const place of [`ripgrep-universal/bin/${process.platform}-${process.arch}`, "ripgrep/bin"]) {
      const file = path.join(appRoot, modules, "@vscode", place, program);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

// "**/*" and "" = every file; "src" or "src/" = everything in that folder.
function globOf(root, pattern) {
  const glob = String(pattern || "").replace(/\\/g, "/").replace(/^(\.?\/)+/, "").replace(/\/+$/, "/**");
  if (!glob || glob === "**/*" || glob === "**" || glob === ".") return null;
  if (!/[*?[{]/.test(glob) && fs.statSync(path.join(root, glob), { throwIfNoEntry: false })?.isDirectory()) return `${glob}/**`;
  return glob;
}

function skipping(root, ignored) {
  const skip = [".git"];
  if (!ignored) skip.push(...ALWAYS_SKIP, ...(fs.existsSync(path.join(root, ".gitignore")) ? [] : BUILD_FOLDERS));
  return ["--no-config", "--hidden", "--no-require-git", ...(ignored ? ["--no-ignore"] : [])]
    .concat(skip.flatMap((name) => ["-g", `!**/${name}/**`]));
}

// Runs in the project's folder; resolves with its output, "" when nothing was found.
function rg(program, root, args) {
  return new Promise((resolve, reject) => {
    cp.execFile(program, [...args, "./"], { cwd: root, maxBuffer: 20 * 1024 * 1024, timeout: 30000, windowsHide: true }, (error, stdout, stderr) => {
      if (!error || error.code === 1 || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || stdout) resolve(stdout);
      else if (error.killed) reject(new Error("The search took too long: use a narrower pattern"));
      else reject(new Error(String(stderr || error.message).replace(/^rg: /, "").trim().slice(0, 500)));
    });
  });
}

const inProject = (file) => file.replace(/\\/g, "/").replace(/^\.\//, "");

async function files(program, root, { pattern, ignored } = {}) {
  const glob = globOf(root, pattern);
  const out = await rg(program, root, ["--files", ...(glob ? ["-g", glob] : []), ...skipping(root, ignored)]);
  return out.split(/\r?\n/).filter(Boolean).map(inProject).sort();
}

// [{ file, line, text, hit }] in the order of files and lines (hit: false = a line around a hit), and how many files
// were left out because they may hold secrets.
async function lines(program, root, { text, pattern, regex, context = 0, ignored }) {
  const secrets = (await files(program, root, { pattern, ignored })).filter(isSecret); // never searched: a hit would tell what is in them
  const glob = globOf(root, pattern);
  const out = await rg(program, root, ["--line-number", "--no-heading", "--null", "--color=never", "--ignore-case", "--engine=auto",
    "--max-columns=300", "--max-columns-preview", "--max-filesize=2M", `--max-count=${MAX_HITS}`, `--context=${context}`,
    ...(regex ? [] : ["--fixed-strings"]), ...(glob ? ["-g", glob] : []), ...skipping(root, ignored),
    ...secrets.flatMap((file) => ["-g", `!/${file.replace(/[[\]{}*?!\\]/g, "\\$&")}`]), "-e", text]);
  const found = [];
  for (const row of out.split("\n")) {
    const [, file, line, kind, content] = row.match(/^([^\0]+)\0(\d+)([:-])(.*?)\r?$/) || [];
    if (file) found.push({ file: inProject(file), line: Number(line), text: content, hit: kind === ":" });
  }
  found.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
  return { found, secrets: secrets.length };
}

// Lines found in the text of a file that is open with unsaved changes.
function linesIn(file, content, { text, regex, context = 0 }) {
  const pattern = new RegExp(regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const all = content.split(/\r?\n/);
  const hits = all.map((line) => pattern.test(line));
  return all.map((line, i) => ({ file, line: i + 1, text: line.slice(0, 300), hit: hits[i] }))
    .filter((_, i) => hits.slice(Math.max(0, i - context), i + context + 1).some(Boolean));
}

// The answer for the model, and a few words for the chat.
function report({ found, secrets }, text, context = 0) {
  const total = found.filter((l) => l.hit).length;
  const count = new Set(found.map((l) => l.file)).size;
  const rows = [];
  let hits = 0;
  let last = null;
  for (const l of found) {
    if (l.hit && ++hits > MAX_HITS) break;
    if (context && last && (last.file !== l.file || last.line + 1 !== l.line)) rows.push("--");
    rows.push(`${l.file}:${l.line}${l.hit ? ":" : "-"} ${context ? l.text : l.text.trim()}`);
    last = l;
  }
  if (total > MAX_HITS) rows.push(`… (the first ${MAX_HITS} hits: use a narrower pattern or text)`);
  if (!total) rows.push(`No matches for "${text}" (files that .gitignore leaves out are only searched with include_ignored)`);
  if (secrets) rows.push(`(${secrets} file(s) that may hold secrets were not searched)`);
  return { result: rows.join("\n"), summary: total ? `${plural(total, "match", "matches")} in ${plural(count, "file")}` : "no matches" };
}

module.exports = { MAX_FILES, files, lines, linesIn, report, ripgrep };
