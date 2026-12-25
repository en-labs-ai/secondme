// What SecondMe may do on its own, and which files always need the person's OK. No vscode here, so it can be tested.

const fs = require("fs");
const path = require("path");

// Files that usually hold passwords, tokens or private keys: reading one sends it to the model and the saved chat.
const SECRET_NAMES = [
  /^\.env(\..+|rc)?$/, /\.env$/, /\.(pem|key|pfx|p12|jks|keystore|ppk|kdbx)$/, /^id_(rsa|dsa|ecdsa|ed25519)$/,
  /^\.(npmrc|pypirc|netrc|git-credentials|htpasswd)$/, /^credentials(\.json)?$/, /^client_secret.*\.json$/,
  /^service[-_]?account.*\.json$/, /^secrets?\.(json|ya?ml|toml|ini)$/,
];
const EXAMPLE = /\.(example|sample|template|dist)$/; // .env.example: made to be shared
// Changing these can make git or the editor run something later.
const PROTECTED_FOLDERS = new Set([".git", ".vscode", ".husky"]);

// "Folder/.ENV. " -> ["folder", ".env"]: Windows ignores case, trailing dots and spaces, and ":stream" endings.
function segments(rel) {
  return String(rel).toLowerCase().split(/[\\/]+/).map((s) => (s === "." || s === ".." ? s : s.split(":")[0].replace(/[. ]+$/, ""))).filter(Boolean);
}

function isSecret(rel) {
  const parts = segments(rel);
  const name = parts[parts.length - 1] || "";
  if (name === "config" && parts[parts.length - 2] === ".git") return true; // can hold a token in a remote's URL
  return !EXAMPLE.test(name) && SECRET_NAMES.some((pattern) => pattern.test(name));
}

function isProtected(rel) {
  return segments(rel).some((s) => PROTECTED_FOLDERS.has(s));
}

// kind: read | edit | image | delete | rename | command. paths: every path the action touches.
function needsApproval(kind, mode, ...paths) {
  if (kind !== "read" && paths.some(isProtected)) return true;
  if ((kind === "read" || kind === "rename") && paths.some(isSecret)) return true; // renamed, it would no longer look secret
  if (kind === "read" || mode === "auto") return false;
  if (mode === "acceptEdits") return kind !== "edit" && kind !== "image";
  return true;
}

// The full path of a project file; throws for anything outside the project.
function inside(root, rel) {
  if (!rel || path.isAbsolute(rel)) throw new Error(`Use a path relative to the project root, not ${JSON.stringify(rel || "")}`);
  const full = path.resolve(root, rel);
  const back = path.relative(root, full);
  if (back === ".." || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) throw new Error(`${rel} is outside the project folder`);
  return full;
}

// Where a path really leads (links and Windows short names followed), relative to the project: "notes.txt" -> ".env".
// Parts that don't exist yet are kept as they are.
function realRelative(root, full) {
  const real = (file) => {
    try {
      return fs.realpathSync.native(file);
    } catch {
      const parent = path.dirname(file);
      return parent === file ? file : path.join(real(parent), path.basename(file));
    }
  };
  return path.relative(real(root), real(full));
}

module.exports = { inside, isProtected, isSecret, needsApproval, realRelative };
