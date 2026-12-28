# SecondMe Code (VS Code extension)

A coding assistant in VS Code. The agent runs in SecondMe and uses your memory and saved knowledge. It reads, searches, edits and tests the open folder through VS Code.

## How it works

1. The extension posts your message, the open file, the selection and any errors to `POST /api/v1/code/chat`. The server answers with server-sent events.
2. When the agent needs a file or a command, the server sends an `editor_tool` event.
3. The extension runs the tool in VS Code:
   - `list_files`, `read_file`, `search` and `get_diagnostics` run directly.
   - `edit_file`, `multi_edit` and `write_file` show the change in the chat and as a diff, and you accept or reject it.
   - `ask_user` shows you a question with choices.
   - `run_command` asks first, then runs in the project folder (cmd.exe on Windows, else /bin/sh). Its output appears in the "SecondMe" output panel.
   - Files that may hold secrets, and changes in `.git`, `.vscode` and `.husky`, ask in every mode: see [What always asks](#what-always-asks).
4. The extension posts the result to `POST /api/v1/code/tool-results/{id}`, and the agent continues.

Your project never has to be on the SecondMe server, so this also works with a shared server. What the agent reads does go there: file contents and command output are sent to the AI model and saved with the chat on the server (`code_chats` in SecondMe's data folder). Deleting the chat deletes them.

## Set up

1. Start SecondMe (`secondme` in a terminal) and create your account in it.
2. In VS Code, open the chat with the SecondMe icon at the top right of the editor, or press Alt+M.
3. Sign in with the same e-mail and password.

VS Code keeps an access token made for this computer, never your password. The SecondMe app on this computer is found by itself; for another server, type its address in the same place. If SecondMe isn't running, the chat offers to start it.

You don't have to sign in after `secondme-client login`: the server and token are then read from `~/.secondme/client.json`. You can also use a token from **Account › Access tokens**. **SecondMe: Sign Out** deletes the token that signing in made.

## Where it is

- **The chat** is in the side bar on the right. Set `secondme.openIn` to `tab` to open it in an editor tab instead.
- **More chats at once**: **SecondMe: Open Chat in New Tab** (Shift+Alt+M). Each tab works on its own.
- **Your past chats** are behind the SecondMe icon in the activity bar on the left.
- **A change that waits for you** opens as a diff. Accept it with ✓ or ✗ above the diff, or in the chat.
- **The status bar** shows when SecondMe works and when it waits for your answer.

| Shortcut | |
|---|---|
| Alt+M (Mac: Cmd+Alt+M) | To the chat, and back to the editor |
| Shift+Alt+M (Mac: Shift+Cmd+Alt+M) | New chat in a tab |
| Alt+J (Mac: Cmd+Alt+J) | Add the file or the selected lines to the message |
| Shift+Tab | Next mode |
| 1, 2, 3 | Answer a question in the chat, while nothing is typed |
| Esc | Stop |
| ↑ ↓ | Your earlier messages |

Right-click a file or selected code for **Add to SecondMe Chat**, or use the light bulb on an error for **Fix with SecondMe**.

## In the chat

- **What it does** appears in the order it happens and stays: text, thinking (click to read it), files it reads, changes, commands with their output. For longer work it keeps a to-do list above the input.
- **Questions**: when a decision is yours, SecondMe asks with choices. Pick one, write your own answer, or let it decide.
- **Mode**: pick it below the input, or press Shift+Tab to switch.
  - **Ask before edits**: you accept or reject every diff and every command.
  - **Edit automatically**: file changes are applied directly, and Ctrl+Z undoes them. Commands still ask.
  - **Auto**: nothing asks, except [what always asks](#what-always-asks).
  - **Plan mode**: SecondMe only reads, then proposes a plan. Click "Yes, edit automatically" or "Yes, ask before each edit" to carry it out.
- **Model**: pick one of the models set up in SecondMe, below the input or with `/model`.
- **Thinking** (the light bulb): how hard the model thinks: default (high), off, low, medium, high, xhigh or max. On Claude it sets adaptive thinking with that effort (off means low, because current Claude models always think). On OpenAI-compatible models (GPT, Qwen and others) it sets `reasoning_effort`. If the model doesn't have the level you picked, the closest one it has is used; for example, medium on Qwen becomes high. Models without reasoning levels ignore it.
- **Images**: paste a screenshot, drop it on the panel, or click **+**. Up to 5 per message, 5 MB each. The model must support images.
- **What it sees**: the open file, or the lines you selected, go with your message. Click the file name below the input to leave them out.
- **Commands**: type `/`. `/init` writes an `AGENTS.md` for the project, `/review` checks the changes that aren't committed yet, `/test` runs the tests and fixes what fails.
- **Context**: the chat shows the conversation's approximate size. Long chats are compacted automatically, which means the earlier part is replaced by a summary. Type `/compact` to compact the chat yourself.
- **History**: pick a past chat in the activity bar, with the clock icon in the chat's title bar, or with `/history`; it opens with its messages, diffs and commands, and you can go on. The trash button deletes a chat. The chat you had open is there again when VS Code starts. Chats are saved in SecondMe, without pasted images.
- **Pictures**: ask for a logo, icon or illustration and SecondMe draws it and saves it in the project. In Ask mode it shows the picture first and asks before saving. You need an image model set in SecondMe > Settings > Image model.
- **Undo**: an answer that changed files ends with an **Undo** button. It puts back every file SecondMe edited, created, deleted or moved for that message, also after you pressed Stop. A file you changed since is left as it is. Not covered: what commands changed, and deleted folders (they are in the recycle bin). It works until the window is reloaded.
- **Name a file**: type `@` and part of its name, then pick it with the arrows and Enter.
- **Links**: paths in the answers, such as `src/app.py:42`, open that line.
- **Search** uses VS Code's own fast search and leaves out what `.gitignore` leaves out.
- **Project rules**: `AGENTS.md`, `CLAUDE.md` and `.github/copilot-instructions.md` in the project's main folder are sent with every message (the first 16,000 characters), and SecondMe follows them.
- **Always allow a command**: the button is next to Run. It counts for exactly that command in this project. **SecondMe: Allowed Commands** lists them and removes them.
- **Stop**: SecondMe remembers what it did before you pressed Stop, so you can write "go on". Messages that were still waiting are not sent.
- **Web**: SecondMe searches the web and reads pages when it needs to, such as for library docs or error messages.

## What always asks

These ask in every mode, also in Auto:

- Reading a file that may hold passwords or keys: `.env` (not `.env.example`), `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `credentials.json` and similar. Searches skip them.
- Changing anything in `.git`, `.vscode` or `.husky`, because git or VS Code may run it later.

This does not cover commands: in Auto mode a command can still read or change those files.

## Settings

| Setting | Default | |
|---|---|---|
| `secondme.server` | where you signed in, else SecondMe on this computer | SecondMe URL |
| `secondme.workspace` | from `client.json`, else personal | Workspace id |
| `secondme.openIn` | `sidebar` | `sidebar` or `tab`: where the chat opens |
| `secondme.commandTimeoutSeconds` | `180` | Time limit for commands |

`secondme.server` and `secondme.workspace` can only be set in your user settings. A project can't change them, because your access token is sent to that server.

Files that aren't UTF-8 are changed only when VS Code reads them correctly: set `files.encoding` (for example `windows1254`) for such a project.

## Install

Download `secondme-code.vsix` from the repo's Releases page, then in VS Code: Extensions > `...` > Install from VSIX.

Pushing a tag such as `extension-v1.1.0` builds that file on GitHub (`.github/workflows/extension-build.yml`).

To develop it, open this folder in VS Code and press F5. There is no build step: it is plain JavaScript.

## Test

```
cd vscode-extension
node --test                  # the helpers in lib/ and media/markdown.js
node integration/panel.js    # the chat's page, in Edge or Chrome
node integration/run.js      # inside the VS Code on this computer, with a fake server (a window opens for a few seconds)
```
