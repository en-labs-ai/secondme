# SecondMe for the browser

A side panel for Chrome and Edge (version 116 or newer) that knows the page you have open.

## Install

Download `secondme-browser.zip` from the Releases page and unzip it (or use this folder as it is).

1. Open `chrome://extensions` (Edge: `edge://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and choose the folder.
3. Pin SecondMe in the toolbar and click it, then sign in with your SecondMe address, e-mail and password.

After changing or updating the files, click the reload arrow on the extension's card.

## What it does

| | |
|---|---|
| **Ask** | Questions about the open page or the text you selected; add other open tabs to compare them. **Area** cuts a part out of the page, a picture, chart or text, to ask about just that. One-click summary, key facts, simple explanation, critical check, next steps. |
| **Search** | Describe what you mean in your own words: it finds the right name or terms, opens the Google search and offers other searches. Also in the address bar: type `sm`, a space, then the description. |
| **Design** | Measures the page's colours, fonts, buttons, corners, shadows and spacing, then gives ideas for your own project with CSS. Copy or save the result. |
| **Save** | Bookmark button, right-click menu or shortcut: page, link or selected text goes to your SecondMe library with a summary and tags. Add a note or your own tags; save all open tabs at once. |
| **Memory** | Off until you turn it on. Then you can ask "what was that page about…?" or "what did I search last week?". |
| **Library** | Search what you saved, read and searched for. |

Shortcuts: `Alt+Shift+A` opens the panel, `Alt+Shift+S` saves the page. Change them in `chrome://extensions/shortcuts`.

## Where your data is

- The extension does its work in the browser. It talks only to your SecondMe server, which runs the AI model and keeps
  what you save.
- What you searched and read stays in this browser. Only entries that match a question go along with it to the model.
- Never remembered: private windows, mail, chats, banking, health, sign-in and payment pages, local and company network
  addresses, and the sites you add in Settings. You can forget the last hour, day or everything.
- A page is read only when you ask about it, measure it or save it, or when memory is on.

PDFs and the browser's own pages can't be read.

## Tests

`npm test` (Node 20 or newer; nothing to install).

## Release

`.github/workflows/browser-build.yml` tests it and puts `secondme-browser.zip` on the Releases page when you push a tag:

```bash
git tag browser-v1.0.0
git push origin-new browser-v1.0.0
```
