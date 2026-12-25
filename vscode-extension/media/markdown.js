// The answers' text as HTML: markdown, links to the project's files, coloured code. Everything is escaped first.
// A plain script for the chat's page; tests load it as a module.

function esc(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// ---- blocks ----

function md(text) {
  const html = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let plain = [];
  const flush = () => { if (plain.length) html.push(blocks(plain)); plain = []; };
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^(\s*)(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/);
    if (!fence) { plain.push(lines[i]); continue; }
    flush();
    const [, indent, mark, language] = fence;
    const code = [];
    for (i++; i < lines.length && !(lines[i].trim().startsWith(mark) && !lines[i].trim().replaceAll(mark[0], "")); i++) {
      code.push(lines[i].startsWith(indent) ? lines[i].slice(indent.length) : lines[i].trimStart());
    }
    html.push(codeBlock(code.join("\n"), language)); // also when the end hasn't arrived yet
  }
  flush();
  return html.join("");
}

function codeBlock(code, language) {
  return `<div class="codeblock"><div class="codebar"><span>${esc(language || "")}</span><button type="button" class="copy" title="Copy">Copy</button></div>`
    + `<pre><code>${highlight(code, language)}</code></pre></div>`;
}

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function blocks(lines) {
  const html = [];
  let text = [];
  const flush = () => { if (text.length) html.push(`<p>${text.map(inline).join("<br>")}</p>`); text = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (!line.trim()) flush();
    else if (heading) { flush(); html.push(`<h${Math.min(heading[1].length + 1, 5)}>${inline(heading[2])}</h${Math.min(heading[1].length + 1, 5)}>`); }
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); html.push("<hr>"); }
    else if (LIST.test(line)) {
      flush();
      const items = [];
      for (; i < lines.length; i++) { // the list, with what is indented under its items and single blank lines
        if (LIST.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length)) items.push(lines[i]);
        else if (!lines[i].trim() && LIST.test(lines[i + 1] || "")) continue;
        else break;
      }
      i--;
      html.push(list(items));
    } else if (/^\s*>/.test(line)) {
      flush();
      const quote = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ""));
      i--;
      html.push(`<blockquote>${blocks(quote)}</blockquote>`);
    } else if (/^\s*\|/.test(line) && /^[\s|:-]*-[\s|:-]*$/.test(lines[i + 1] || "")) {
      flush();
      const rows = [];
      for (; i < lines.length && /^\s*\|/.test(lines[i]); i++) rows.push(lines[i]);
      i--;
      html.push(table(rows));
    } else text.push(line);
  }
  flush();
  return html.join("");
}

function list(lines) {
  const indent = lines[0].match(LIST)[1].length;
  const items = [];
  for (const line of lines) {
    const [, space, , content] = line.match(LIST) || [];
    if (content !== undefined && space.length <= indent + 1) items.push({ content, below: [] });
    else items[items.length - 1].below.push(line);
  }
  const start = lines[0].match(/^\s*(\d+)/)?.[1];
  const html = items.map(({ content, below }) => {
    const [, box, rest] = content.match(/^\[([ xX])\]\s+(.*)$/) || [];
    const nested = below.findIndex((line) => LIST.test(line));
    const more = nested < 0 ? below : below.slice(0, nested);
    return `<li${box ? ` class="task"` : ""}>${box ? `<span class="box">${box === " " ? "☐" : "☑"}</span> ` : ""}${inline(box ? rest : content)}`
      + more.map((line) => `<br>${inline(line.trim())}`).join("") + (nested < 0 ? "" : list(below.slice(nested))) + "</li>";
  }).join("");
  return start ? `<ol${start === "1" ? "" : ` start="${start}"`}>${html}</ol>` : `<ul>${html}</ul>`;
}

function table(rows) {
  const cells = (row) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
  const head = cells(rows[0]).map((c) => `<th>${inline(c)}</th>`).join("");
  const body = rows.slice(2).map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("");
  return `<div class="table"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

// ---- inside a line: `code` stays as it is; bold, italic and links only outside of it ----

function inline(text) {
  return esc(text).split(/(`[^`]+`)/).map((part, i) => (i % 2 ? code(part.slice(1, -1)) : webLinks(part))).join("");
}

function webLinks(html) {
  return html.split(/(\[[^\]]+\]\([^()\s]+(?:\([^()\s]*\))?\)|\bhttps?:\/\/[^\s<>]*[^\s<>.,;:!?)'"\]])/).map((part, i) => {
    if (!(i % 2)) return fileLinks(emphasis(part));
    const [, label, target] = part.match(/^\[([^\]]+)\]\((.+)\)$/) || [null, part, part];
    if (/^https?:\/\//.test(target)) return `<a href="${target}" title="${target}">${emphasis(label)}</a>`;
    const [, path, line] = target.match(/^([^#:]+?)(?:(?:#L|:)(\d+).*)?$/) || [];
    return path && !/^[a-z]+:/i.test(target) ? fileLink(path, line, emphasis(label)) : part;
  }).join("");
}

function emphasis(text) {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?!\s)([^_]+?)_(?!\w)/g, "$1<em>$2</em>");
}

// ---- links to the project's files: "src/app.py:12" anywhere, `src/app.py` in code ----

const FILE = String.raw`[\p{L}\p{N}_.@+\-\\/]*[\p{L}\p{N}_+\-]\.[A-Za-z]\w{0,9}`;
const FILE_IN_TEXT = new RegExp(String.raw`(^|[\s(>])(${FILE}):(\d+)(-\d+)?`, "gu");
const FILE_IN_CODE = new RegExp(String.raw`^(${FILE})(?::(\d+)(?:-\d+)?)?$`, "u");

function fileLink(path, line, label) { // the arguments are escaped already
  return `<a class="file" role="link" tabindex="0" data-path="${path}" data-line="${line || ""}">${label}</a>`;
}

function fileLinks(html) {
  return html.replace(FILE_IN_TEXT, (all, before, path, line, to = "") => before + fileLink(path, line, `${path}:${line}${to}`));
}

function code(text) {
  const [, path, line] = text.match(FILE_IN_CODE) || [];
  return path && (line || /[\\/]/.test(path)) ? `<code>${fileLink(path, line, text)}</code>` : `<code>${text}</code>`;
}

// ---- colours for code: comments, strings, numbers, words of the language ----

const WORDS = "abstract and as async await break case catch class const continue def default del delete do elif else enum except export extends "
  + "false False final finally fn for foreach from func function global go if impl implements import in instanceof interface is lambda let "
  + "match mod module mut namespace new nil None not null of or override package pass private protected pub public raise readonly return "
  + "select self static struct super switch this throw throws trait true True try type typeof undefined union use using var virtual void "
  + "when where while with yield begin end then fi done esac local echo exit set unset SELECT FROM WHERE JOIN LEFT RIGHT INNER OUTER ON AS "
  + "AND OR NOT NULL INSERT INTO VALUES UPDATE SET DELETE CREATE ALTER DROP TABLE VIEW INDEX ORDER GROUP BY HAVING LIMIT UNION DISTINCT CASE "
  + "WHEN THEN ELSE END IN IS LIKE BETWEEN int float double string str bool boolean char long short byte";
const KEYWORDS = new Set(WORDS.split(" "));
const HASH = /^(py|python|rb|ruby|sh|bash|shell|zsh|console|yaml|yml|toml|ini|conf|dockerfile|makefile|make|r|perl|pl|ps1|powershell|env|properties)$/;
const DASH = /^(sql|psql|tsql|plsql|lua|haskell|hs)$/;
const MARKUP = /^(html|xml|svg|vue|xaml)$/;
const NO_COLOUR = /^(|text|txt|plain|plaintext|output|log|markdown|md)$/;

function highlight(code, language = "") {
  language = language.toLowerCase();
  if (/^(diff|patch)$/.test(language)) {
    return code.split("\n").map((line) => (/^[+-]/.test(line) ? `<span class="${line[0] === "+" ? "add" : "del"}">${esc(line)}</span>` : esc(line))).join("\n");
  }
  if (NO_COLOUR.test(language) || code.length > 50000) return esc(code);
  const comment = HASH.test(language) ? "(?<=^|\\s)#.*" : DASH.test(language) ? "--.*|/\\*[\\s\\S]*?\\*/"
    : MARKUP.test(language) ? "<!--[\\s\\S]*?-->" : /^(css|json)$/.test(language) ? "/\\*[\\s\\S]*?\\*/" : "//.*|/\\*[\\s\\S]*?\\*/";
  const string = "\"\"\"[\\s\\S]*?\"\"\"|'''[\\s\\S]*?'''|\"(?:\\\\.|[^\"\\\\\\n])*\"|'(?:\\\\.|[^'\\\\\\n])*'|`(?:\\\\.|[^`\\\\])*`";
  const token = new RegExp(`(${comment})|(${string})|(\\b\\d[\\w.]*)|([A-Za-z_][\\w]*)(?=(\\s*\\()?)`, "gm");
  let html = "";
  let at = 0;
  for (const m of code.matchAll(token)) {
    const kind = m[1] ? "com" : m[2] ? "str" : m[3] ? "num" : KEYWORDS.has(m[4]) ? "key" : m[5] ? "fun" : "";
    html += esc(code.slice(at, m.index)) + (kind ? `<span class="${kind}">${esc(m[0])}</span>` : esc(m[0]));
    at = m.index + m[0].length;
  }
  return html + esc(code.slice(at));
}

if (typeof module !== "undefined") module.exports = { esc, highlight, md };
