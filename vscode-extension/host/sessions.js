// The saved chats: the list in the activity bar and the "Open a past chat" picker.

const vscode = require("vscode");
const { problem } = require("./connection");
const { ago } = require("./chat");

class Sessions {
  constructor(connection) {
    this.connection = connection;
    this.changed = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.changed.event;
  }

  refresh() {
    this.changed.fire();
  }

  async request(path, options = {}) {
    const conn = await this.connection.get();
    const response = await fetch(`${conn.api}/code/conversations${path}`, { headers: conn.headers, ...options });
    if (!response.ok) throw new Error(await problem(response, conn));
    return (await response.json()).data;
  }

  load() {
    return this.request("");
  }

  async remove(id) {
    await this.request(`/${id}`, { method: "DELETE" });
    this.refresh();
  }

  // This project's chats first, the others in a folder below them.
  async getChildren(folder) {
    if (folder) return folder.chats;
    let chats;
    try {
      chats = await this.load();
    } catch {
      return []; // not connected: the view's welcome text says what to do
    }
    const here = vscode.workspace.workspaceFolders?.[0]?.name;
    const mine = chats.filter((chat) => !here || chat.project === here);
    const others = chats.filter((chat) => !mine.includes(chat));
    return others.length ? [...mine, { chats: others }] : mine;
  }

  getTreeItem(item) {
    if (item.chats) {
      const folder = new vscode.TreeItem("Other projects", vscode.TreeItemCollapsibleState.Collapsed);
      folder.id = "others";
      return folder;
    }
    const node = new vscode.TreeItem(item.title || "Chat");
    node.id = item.id;
    node.description = ago(item.updated_at);
    node.tooltip = [item.title, item.project, new Date(item.updated_at).toLocaleString()].filter(Boolean).join("\n");
    node.iconPath = new vscode.ThemeIcon("comment");
    node.contextValue = "chat";
    node.command = { command: "secondme.openSaved", title: "Open", arguments: [item] };
    return node;
  }

  // current: the id of the chat that is open; open(id), removed(id): what to do then
  async pick(current, open, removed) {
    let chats;
    try {
      chats = await this.load();
    } catch (error) {
      vscode.window.showErrorMessage(`SecondMe: can't load the chat history: ${error.message}`);
      return;
    }
    const trash = { iconPath: new vscode.ThemeIcon("trash"), tooltip: "Delete this chat" };
    const pick = vscode.window.createQuickPick();
    pick.placeholder = chats.length ? "Open a past chat" : "No saved chats yet";
    pick.matchOnDescription = true;
    pick.items = chats.map((c) => ({
      label: c.title || "Chat", id: c.id, buttons: [trash], picked: c.id === current,
      description: [c.project, ago(c.updated_at)].filter(Boolean).join(" · "),
    }));
    pick.onDidTriggerItemButton(async ({ item }) => {
      try {
        await this.remove(item.id);
      } catch (error) {
        vscode.window.showErrorMessage(`SecondMe: ${error.message}`);
        return;
      }
      pick.items = pick.items.filter((i) => i.id !== item.id);
      removed(item.id);
    });
    pick.onDidAccept(() => {
      const [item] = pick.selectedItems;
      pick.hide();
      if (item) open(item.id);
    });
    pick.onDidHide(() => pick.dispose());
    pick.show();
  }
}

module.exports = { Sessions };
