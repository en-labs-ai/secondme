// The chat's web page (side bar and editor tab): the frame only; media/chat.js fills it.

const vscode = require("vscode");
const crypto = require("crypto");

const icon = (paths) => `<svg viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;

function page(webview, extensionUri) {
  const media = (file) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", file));
  const nonce = crypto.randomBytes(16).toString("hex");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${media("chat.css")}">
</head>
<body>
${body(media("logo.svg"))}
  <script nonce="${nonce}" src="${media("markdown.js")}"></script>
  <script nonce="${nonce}" src="${media("chat.js")}"></script>
</body>
</html>`;
}

function body(logo) {
  return `  <main id="log" tabindex="-1">
    <section id="welcome">
      <img src="${logo}" alt="" class="logo">
      <h1>What should we build?</h1>
      <p class="dim">SecondMe reads, changes and tests the code in this folder. It knows your memory and saved knowledge.</p>
      <div id="recent"></div>
    </section>
  </main>
  <button type="button" id="jump" title="Go to the newest message" hidden>${icon('<path d="M12 5v14M6 13l6 6 6-6"/>')}</button>
  <div id="connect" hidden></div>
  <div id="todos" hidden></div>
  <div id="working" role="status" hidden><span class="spin"></span><span id="workingText"></span><span id="workingTime" class="dim"></span><span class="spacer"></span><span class="dim">Esc to stop</span></div>
  <form id="ask">
    <div id="slash" role="listbox" hidden></div>
    <div id="menu" role="menu" hidden></div>
    <div id="composer">
      <div id="thumbs"></div>
      <textarea id="input" rows="1" aria-label="Message to SecondMe" placeholder="Ask SecondMe to change, explain or test your code…"></textarea>
      <div class="bar">
        <button type="button" id="attach" class="icon" title="Attach images (or paste / drop them)">${icon('<path d="M12 5v14M5 12h14"/>')}</button>
        <button type="button" id="slashButton" class="icon" title="Commands (/)">${icon('<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M14.5 7.5l-5 9"/>')}</button>
        <button type="button" id="selection" class="pill" hidden></button>
        <span class="spacer"></span>
        <span id="tokens" class="dim" title="Size of this chat. Long chats are shortened automatically; /compact does it now."></span>
        <button type="button" id="modelButton" class="pill" title="Model" hidden><span id="modelLabel"></span></button>
        <button type="button" id="effortButton" class="pill" title="How hard the model thinks">${icon('<path d="M9.5 18h5M10.5 21h3M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/>')}<span id="effortLabel"></span></button>
        <button type="button" id="modeButton" class="pill" title="What SecondMe may do on its own (Shift+Tab)"><span id="modeIcon"></span><span id="modeLabel"></span></button>
        <input type="file" id="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
        <button type="button" id="stop" class="send" title="Stop (Esc)" hidden>${icon('<rect x="7" y="7" width="10" height="10" rx="1.5" class="fill"/>')}</button>
        <button type="submit" id="send" class="send" title="Send (Enter)">${icon('<path d="M12 19V5M6 11l6-6 6 6"/>')}</button>
      </div>
    </div>
  </form>`;
}

module.exports = { body, page };
