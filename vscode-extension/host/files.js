// The project as the chat sees it: reading, changing and searching its files through VS Code.
// Everything here works on paths inside the open folder (lib/safety.js refuses the rest).

const vscode = require("vscode");
const path = require("path");
const { inside, isSecret, realRelative } = require("../lib/safety");
const search = require("../lib/search");
const { systemLine } = require("../lib/shell");
const { cut, plural } = require("../lib/text");

const RULE_FILES = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"]; // the project's rules for assistants
const MAX_RULES = 16000; // characters of them sent with a message
const SKIP = "**/{.git,node_modules,.venv,venv,__pycache__,dist,build,target,out,.idea,.gradle}/**"; // without ripgrep

function projectRoot() {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!folder) throw new Error("No folder is open in VS Code");
  return folder.uri;
}

function fileUri(root, rel) {
  return vscode.Uri.file(inside(root.fsPath, rel));
}

function relative(root, uri) {
  return path.relative(root.fsPath, uri.fsPath).split(path.sep).join("/");
}

// A file's path in the project and where it really leads (a link can point to a protected file).
function pathsOf(root, uri) {
  return [relative(root, uri), realRelative(root.fsPath, uri.fsPath)];
}

async function exists(uri) {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

function openDocument(uri) {
  return vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri.toString());
}

// An open document's text includes the user's unsaved changes. Files that aren't UTF-8 are read by the editor,
// which knows their encoding (files.encoding).
async function readText(uri) {
  const open = openDocument(uri);
  if (open) return open.getText();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    return (await vscode.workspace.openTextDocument(uri)).getText();
  }
}

// The text of a file that is going to be changed, exactly as the editor will save it.
async function editableText(uri) {
  const text = (await vscode.workspace.openTextDocument(uri)).getText();
  if (text.includes("\uFFFD") && !Buffer.from(await vscode.workspace.fs.readFile(uri)).includes("\uFFFD")) {
    throw new Error(`${path.basename(uri.fsPath)} is not in the encoding VS Code reads it with, so saving it would break its special `
      + "letters. Nothing was changed. Ask the user to set the right files.encoding (e.g. windows1254) in VS Code first.");
  }
  return text;
}

// A file's content before SecondMe changes it. Unsaved edits are the person's work, so they are saved first:
// undo then brings them back too.
async function savedBytes(uri) {
  const open = openDocument(uri);
  if (open && open.isDirty) await open.save();
  return vscode.workspace.fs.readFile(uri);
}

async function writeBytes(uri, bytes) {
  await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
  await vscode.workspace.fs.writeFile(uri, bytes);
}

async function moveFile(source, target) {
  await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target.fsPath)));
  const edit = new vscode.WorkspaceEdit(); // through the editor: open tabs follow the file
  edit.renameFile(source, target, { overwrite: false });
  if (!(await vscode.workspace.applyEdit(edit))) throw new Error(`VS Code could not rename ${path.basename(source.fsPath)}`);
}

// What Journal.undo (lib/undo.js) needs from the editor.
const undoFiles = {
  exists: (file) => exists(vscode.Uri.file(file)),
  read: async (file) => ((await exists(vscode.Uri.file(file))) ? vscode.workspace.fs.readFile(vscode.Uri.file(file)) : null),
  write: (file, bytes) => writeBytes(vscode.Uri.file(file), bytes),
  remove: (file) => vscode.workspace.fs.delete(vscode.Uri.file(file), { useTrash: true }),
  move: (from, to) => moveFile(vscode.Uri.file(from), vscode.Uri.file(to)),
  dirty: (file) => Boolean((openDocument(vscode.Uri.file(file)) || {}).isDirty),
};

// Full paths as the chat shows them.
function names(files) {
  const root = projectRoot();
  return files.map((file) => relative(root, vscode.Uri.file(file)));
}

// AGENTS.md and friends in the project's main folder: { names, text }.
async function projectRules(root) {
  const found = [];
  for (const name of RULE_FILES) {
    const uri = fileUri(root, name);
    if (!(await exists(uri)) || pathsOf(root, uri).some(isSecret)) continue;
    const content = (await readText(uri).catch(() => "")).trim();
    if (content && !found.some((f) => f.content === content)) found.push({ name, content }); // often a copy of the other one
  }
  return { names: found.map((f) => f.name), text: cut(found.map((f) => `## ${f.name}\n${f.content}`).join("\n\n"), MAX_RULES) };
}

// ---- finding: with VS Code's ripgrep, or slowly without it ----

const ripgrep = () => search.ripgrep(vscode.env.appRoot);

async function allFiles(root, options = {}) {
  if (ripgrep()) return search.files(ripgrep(), root.fsPath, options);
  const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, options.pattern || "**/*"), SKIP, 20000);
  return uris.map((uri) => relative(root, uri)).sort();
}

// The tools return { result, summary }: the answer for the model, and a few words for the chat.

async function listFiles(root, pattern) {
  const found = await allFiles(root, { pattern });
  if (!found.length) return { result: `No files match ${pattern} (files that .gitignore leaves out are not listed)`, summary: "no files" };
  const more = found.length > search.MAX_FILES ? `\n… (${found.length - search.MAX_FILES} more files: use a narrower pattern)` : "";
  return { result: found.slice(0, search.MAX_FILES).join("\n") + more, summary: plural(found.length, "file") };
}

async function readFile(root, rel, start, end) {
  const uri = fileUri(root, rel);
  if (!(await exists(uri))) throw new Error(`No such file: ${rel}`);
  const lines = (await readText(uri)).split(/\r?\n/);
  const from = Math.max(1, start);
  const to = Math.min(lines.length, Math.max(from, end));
  const body = lines.slice(from - 1, to).map((line, i) => `${String(from + i).padStart(5)}  ${line}`).join("\n");
  return {
    result: body + (lines.length > to ? `\n… ${lines.length - to} more lines (continue with start_line=${to + 1})` : ""),
    summary: from === 1 && to === lines.length ? plural(lines.length, "line") : `lines ${from}–${to} of ${lines.length}`,
  };
}

async function searchText(root, args) {
  const options = {
    text: args.text, pattern: args.pattern, regex: Boolean(args.regex), context: args.context_lines || 0, ignored: Boolean(args.include_ignored),
  };
  if (!options.text) throw new Error("Give the text to search for");
  const answer = ripgrep() ? await search.lines(ripgrep(), root.fsPath, options) : await slowLines(root, options);
  // Files with unsaved changes: what the person sees counts, not what is on the disk.
  const selector = { pattern: new vscode.RelativePattern(root, options.pattern || "**/*") };
  for (const doc of vscode.workspace.textDocuments) {
    if (!doc.isDirty || doc.uri.scheme !== "file" || !vscode.languages.match(selector, doc) || pathsOf(root, doc.uri).some(isSecret)) continue;
    const file = relative(root, doc.uri);
    const at = answer.found.findIndex((line) => line.file >= file);
    const others = answer.found.filter((line) => line.file !== file);
    others.splice(at < 0 ? others.length : at, 0, ...search.linesIn(file, doc.getText(), options));
    answer.found = others;
  }
  return search.report(answer, options.text, options.context);
}

async function slowLines(root, options) {
  const found = [];
  let secrets = 0;
  for (const file of await allFiles(root, options)) {
    const uri = fileUri(root, file);
    if (pathsOf(root, uri).some(isSecret)) {
      secrets++;
      continue;
    }
    const { size } = await vscode.workspace.fs.stat(uri);
    const content = size > 1000000 ? "\0" : new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    if (!content.includes("\0")) found.push(...search.linesIn(file, content, options));
  }
  return { found, secrets };
}

function diagnostics(root, rel) {
  const entries = rel ? [[fileUri(root, rel), vscode.languages.getDiagnostics(fileUri(root, rel))]] : vscode.languages.getDiagnostics();
  const lines = [];
  for (const [uri, list] of entries) {
    if (uri.scheme !== "file" || relative(root, uri).startsWith("..")) continue;
    for (const d of list) {
      if (d.severity > vscode.DiagnosticSeverity.Warning) continue;
      const kind = d.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning";
      lines.push(`${relative(root, uri)}:${d.range.start.line + 1}:${d.range.start.character + 1} ${kind}: ${d.message}`);
    }
  }
  if (lines.length) return { result: lines.slice(0, 150).join("\n"), summary: plural(lines.length, "problem") };
  return {
    result: rel ? `No errors or warnings in ${rel}` : "No errors or warnings (the editor checks open files; run the build or tests for the rest)",
    summary: "no problems",
  };
}

async function applyText(uri, text, isNew) {
  if (isNew) {
    await writeBytes(uri, new TextEncoder().encode(text));
    return;
  }
  const doc = await vscode.workspace.openTextDocument(uri);
  const edit = new vscode.WorkspaceEdit(); // through the editor: open tabs update and Ctrl+Z undoes it
  edit.replace(uri, new vscode.Range(0, 0, doc.lineCount, 0), text);
  if (!(await vscode.workspace.applyEdit(edit))) throw new Error(`VS Code could not change ${uri.fsPath}`);
  await doc.save();
}

function closeDiff(proposed) {
  const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.toString() === proposed.toString());
  if (tabs.length) vscode.window.tabGroups.close(tabs);
}

// ---- what the person is looking at: sent with every message, unless they switched it off ----

// The editor used last: while the chat or a diff has the focus, VS Code itself knows none.
let last = null;
function lastEditor() {
  const active = vscode.window.activeTextEditor;
  if (active && active.document.uri.scheme === "file") last = active;
  if (last && (last.document.isClosed || !vscode.window.visibleTextEditors.some((editor) => editor.document === last.document))) last = null;
  return last;
}

// { file, start, end } (start and end: the selected lines, 0 = nothing selected), or null.
function selection() {
  const editor = lastEditor();
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!editor || !folder) return null;
  const { start, end, isEmpty } = editor.selection;
  const to = end.character === 0 && end.line > start.line ? end.line : end.line + 1; // a whole line ends at the start of the next one
  return { file: vscode.workspace.asRelativePath(editor.document.uri, false), start: isEmpty ? 0 : start.line + 1, end: isEmpty ? 0 : to };
}

// The system commands run on, the open file, the selection and its errors.
function editorContext(withEditor) {
  const parts = [systemLine()];
  const editor = withEditor && lastEditor();
  if (!editor) return parts[0];
  const doc = editor.document;
  parts.push(`Open file: ${vscode.workspace.asRelativePath(doc.uri, false)} (${doc.languageId}), cursor on line ${editor.selection.active.line + 1}`);
  if (!editor.selection.isEmpty && isSecret(doc.uri.fsPath)) {
    parts.push("The selected text was not sent: this file may hold secrets");
  } else if (!editor.selection.isEmpty) {
    const { start, end } = editor.selection;
    parts.push(`Selected text (lines ${start.line + 1}-${end.line + 1}):\n${doc.getText(editor.selection).slice(0, 12000)}`);
  }
  const errors = vscode.languages.getDiagnostics(doc.uri).filter((d) => d.severity === vscode.DiagnosticSeverity.Error).slice(0, 20);
  if (errors.length) parts.push(`Errors in this file:\n${errors.map((d) => `line ${d.range.start.line + 1}: ${d.message}`).join("\n")}`);
  return parts.join("\n\n");
}

module.exports = {
  allFiles, applyText, closeDiff, diagnostics, editableText, editorContext, exists, fileUri, listFiles, moveFile, names, pathsOf, projectRoot,
  projectRules, readFile, relative, savedBytes, searchText, selection, undoFiles, writeBytes,
};
