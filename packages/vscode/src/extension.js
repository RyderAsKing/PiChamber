// The extension: a chat in the side bar and the settings in an editor tab, both PiChamber's own UI in a webview.

import * as vscode from 'vscode';

import { appPage, messagePage } from './page.js';
import { createServerFinder, SetupError } from './server.js';

const RECONNECT = { command: 'pichamber.reconnect', label: 'Reconnect' };
const OPEN_FOLDER = { command: 'workbench.action.files.openFolder', label: 'Open Folder' };

const { findServer, isSignedIn, signIn } = createServerFinder();

/** The token for a server, from this machine's secret store or for its password. */
const getToken = async (secrets, url) => {
  const key = `token:${url}`;
  const saved = await secrets.get(key);
  if (await isSignedIn(url, saved)) return saved;

  let prompt = `The PiChamber server at ${url} asks for its password`;
  for (;;) {
    const password = await vscode.window.showInputBox({ title: 'Sign in to PiChamber', prompt, password: true, ignoreFocusOut: true });
    if (!password) throw new SetupError('PiChamber needs the password of its server.');
    const token = await signIn(url, password, { deviceId: vscode.env.machineId, label: vscode.env.appName });
    if (token) {
      await secrets.store(key, token);
      return token;
    }
    prompt = 'That password was not right';
  }
};

const connectToServer = async (secrets) => {
  const configuredUrl = vscode.workspace.getConfiguration('pichamber').get('serverUrl').trim();
  const { url, html } = await findServer(configuredUrl);
  const token = await getToken(secrets, url);
  // With a remote workspace the server is on the other machine, and VS Code forwards its port.
  const forwarded = await vscode.env.asExternalUri(vscode.Uri.parse(url));
  return { html, token, server: `${forwarded.scheme}://${forwarded.authority}` };
};

/** VS Code's own diff of an uncommitted file. A file without changes opens as it is. */
const openDiff = async (uri) => {
  const git = await vscode.extensions.getExtension('vscode.git')?.activate();
  const state = git?.enabled ? git.getAPI(1).getRepository(uri)?.state : undefined;
  const changes = state ? [...state.workingTreeChanges, ...state.indexChanges, ...state.mergeChanges] : [];
  const isChanged = changes.some((change) => change.uri.fsPath === uri.fsPath);
  await vscode.commands.executeCommand(isChanged ? 'git.openChange' : 'vscode.open', uri);
};

const openFile = (path, line, column = 1) => {
  const position = line ? new vscode.Position(line - 1, column - 1) : null;
  return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path), {
    // An editor opened from the settings tab would otherwise take its place.
    preview: true,
    ...(position ? { selection: new vscode.Range(position, position) } : {}),
  });
};

const openUrl = (url) => {
  const uri = vscode.Uri.parse(url);
  if (uri.scheme === 'http' || uri.scheme === 'https') return vscode.env.openExternal(uri);
};

/** What the chat gets for a file: its name, with the selected lines when there are some. */
const describeForChat = (uri, editor) => {
  // By path, because the sides of a diff have a scheme of their own.
  const path = vscode.workspace.asRelativePath(uri.fsPath, false);
  if (!editor || editor.selection.isEmpty) return `\`${path}\``;
  const { start, end } = editor.selection;
  // A selection that ends at the start of a line does not hold that line.
  const lastLine = end.character === 0 && end.line > start.line ? end.line : end.line + 1;
  const lines = lastLine === start.line + 1 ? `${lastLine}` : `${start.line + 1}-${lastLine}`;
  const code = editor.document.getText(editor.selection).replace(/\r?\n$/, '');
  const longestRun = Math.max(2, ...Array.from(code.matchAll(/`+/g), ([run]) => run.length));
  const fence = '`'.repeat(longestRun + 1);
  return `\`${path}:${lines}\`\n${fence}${editor.document.languageId}\n${code}\n${fence}`;
};

/** One webview: loads PiChamber into it, or says why not, and passes messages both ways. */
const createPane = (webview, { connect, getView, commands, onSettingsChanged }) => {
  webview.options = { enableScripts: true, enableCommandUris: [RECONNECT.command, OPEN_FOLDER.command], localResourceRoots: [] };
  let waiting = [];
  let isReady = false;
  let loads = 0;

  const load = async () => {
    const turn = ++loads;
    isReady = false;
    const directory = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!directory) {
      webview.html = messagePage('Open a folder to work on it with Pi.', OPEN_FOLDER);
      return;
    }
    webview.html = messagePage('Connecting to PiChamber…');
    let html;
    try {
      const { html: page, ...access } = await connect();
      html = appPage(page, { ...access, view: { ...getView(), directory } });
    } catch (error) {
      if (!(error instanceof SetupError)) console.error('PiChamber could not connect:', error);
      html = messagePage(error.message, RECONNECT);
    }
    if (turn === loads) webview.html = html;
  };

  const listener = webview.onDidReceiveMessage((message) => {
    switch (message.type) {
      case 'ready':
        isReady = true;
        for (const held of waiting) void webview.postMessage(held);
        waiting = [];
        return;
      case 'reconnect': return commands.reconnect();
      case 'settingsChanged': return onSettingsChanged?.();
      case 'openFile': return openFile(message.path, message.line, message.column);
      case 'openDiff': return openDiff(vscode.Uri.file(message.path));
      case 'openUrl': return openUrl(message.url);
      case 'openSettings': return commands.openSettings(message.page);
    }
  });

  return {
    load,
    /** Sent once the page listens. */
    post: (message) => {
      if (isReady) void webview.postMessage(message);
      else waiting.push(message);
    },
    dispose: () => {
      loads += 1;
      listener.dispose();
    },
  };
};

export const activate = (context) => {
  let chat = null;
  let settings = null;
  // Said to a chat that VS Code has not made yet.
  let unsent = [];

  // Both webviews can ask at once, and only one server may be started.
  let connecting = null;
  const connect = () => {
    connecting ??= connectToServer(context.secrets).finally(() => { connecting = null; });
    return connecting;
  };

  const showChat = async (message) => {
    if (chat) chat.post(message);
    else unsent.push(message);
    await vscode.commands.executeCommand('pichamber.chat.focus');
  };

  const commands = {
    newSession: () => showChat({ type: 'newSession' }),
    openSettings: (page) => {
      const settingsPage = typeof page === 'string' ? page : undefined;
      if (settings) {
        settings.panel.reveal();
        if (settingsPage) settings.pane.post({ type: 'showSettingsPage', page: settingsPage });
        return;
      }
      const panel = vscode.window.createWebviewPanel('pichamber.settings', 'PiChamber Settings', vscode.ViewColumn.Active, { retainContextWhenHidden: true });
      panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.png');
      const pane = createPane(panel.webview, {
        connect,
        commands,
        getView: () => ({ view: 'settings', settingsPage }),
        onSettingsChanged: () => chat?.post({ type: 'settingsChanged' }),
      });
      settings = { panel, pane };
      panel.onDidDispose(() => {
        settings = null;
        pane.dispose();
      });
      void pane.load();
    },
    addToChat: (uri) => {
      const editor = vscode.window.activeTextEditor;
      const target = uri instanceof vscode.Uri ? uri : editor?.document.uri;
      if (!target) return;
      const isInEditor = editor?.document.uri.toString() === target.toString();
      return showChat({ type: 'addToChat', text: describeForChat(target, isInEditor ? editor : null) });
    },
    reconnect: () => {
      void chat?.load();
      void settings?.pane.load();
    },
  };

  context.subscriptions.push(
    ...Object.entries(commands).map(([name, run]) => vscode.commands.registerCommand(`pichamber.${name}`, run)),
    vscode.window.registerWebviewViewProvider('pichamber.chat', {
      resolveWebviewView: (view) => {
        const pane = createPane(view.webview, { connect, commands, getView: () => ({ view: 'chat' }) });
        chat = pane;
        for (const message of unsent) pane.post(message);
        unsent = [];
        view.onDidDispose(() => {
          pane.dispose();
          if (chat === pane) chat = null;
        });
        void pane.load();
      },
    }, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('pichamber.serverUrl')) commands.reconnect();
    }),
  );
};
