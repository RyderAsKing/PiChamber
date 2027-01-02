# PiChamber for VS Code

Pi Coding Agent beside your code. The side bar has the chat and session list of PiChamber's desktop and web apps, with the sessions of the folder that is open.

- Files, diffs and links from the chat open in VS Code.
- **Add to PiChamber Chat**, in the menus of the editor and the explorer, puts the selected lines or the file in the message box.
- Settings open in an editor tab.
- The chat follows VS Code's light or dark theme.

## Setup

Install the PiChamber server on the machine that has your files:

```bash
npm install -g @pi-chamber/web
```

The extension uses the PiChamber server that is running, or starts one. A server it starts keeps running after VS Code closes, so work goes on. `pichamber stop` stops it. If you have only the desktop app, open the app first.

To use another server, set `pichamber.serverUrl`. It must run where the files are, so with Remote SSH, WSL and dev containers the extension and the server both run on the remote side. A server with a password asks for it once, and VS Code keeps the sign-in in its secret storage.

## Limits

- A workspace with several folders uses the first one.
- The extension is off in untrusted workspaces.
- It has not been tried in browser versions of VS Code.

## Development

The extension has no UI of its own. `src/extension.js` loads `/vscode.html` from the server into the webviews, so the UI always matches the server.

- `src/server.js` finds or starts the server and signs in.
- `src/page.js` prepares the server's page for a webview, with its content security policy.
- `packages/ui/src/apps/VSCodeApp.tsx` is the page. `packages/ui/src/apps/vscodeHost.ts` has the messages between the two.
- `RuntimeAPIs.editor` is how the shared UI hands files, diffs, links and settings to VS Code.

It is plain JavaScript without a build step. To try a change:

```bash
bun run build:web
code --extensionDevelopmentPath="$PWD/packages/vscode" .
```

Start the server from this checkout first (`node packages/web/bin/cli.js serve`), because an older installed one lacks the page. After a UI change, build again and run **PiChamber: Reconnect to the Server**. After a change in `packages/vscode`, run **Developer: Reload Window**.

```bash
bun run test:vscode
bun run --cwd packages/vscode package   # writes dist/pichamber.vsix
```
