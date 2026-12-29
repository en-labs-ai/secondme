// The answers' text as HTML. Everything is escaped first. Pictures are never loaded: a page could use one to send
// something out. Links only go to http(s) and open in a new tab.

export function esc(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// ---- blocks ----

export function md(text) {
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
    + `<pre><code>${esc(code)}</code></pre></div>`;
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

function code(text) {
  const swatch = /^#[0-9a-f]{6}$/i.test(text) ? `<i class="dot" data-color="${text}"></i>` : "";
  return `<code>${swatch}${text}</code>`;
}

function webLinks(html) {
  const links = []; // kept aside, so **bold** and *italic* also work around a link
  const text = html.split(/(!?\[[^\]]*\]\([^()\s]+(?:\([^()\s]*\))?\)|\bhttps?:\/\/[^\s<>]*[^\s<>.,;:!?)'"\]*])/).map((part, i) => {
    if (!(i % 2)) return part;
    const [, label, target] = part.match(/^!?\[([^\]]*)\]\((.+)\)$/) || [null, part, part];
    if (!/^https?:\/\//i.test(target)) return label;
    links.push(`<a href="${target}" title="${target}" target="_blank" rel="noopener noreferrer">${label === part ? label : emphasis(label || target)}</a>`);
    return `\uE000${links.length - 1}\uE001`;
  }).join("");
  return emphasis(text).replace(/\uE000(\d+)\uE001/g, (mark, n) => links[n] ?? mark);
}

function emphasis(text) {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?!\s)([^_]+?)_(?!\w)/g, "$1<em>$2</em>");
}
