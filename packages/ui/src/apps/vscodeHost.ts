import type { EditorAPI } from '@/lib/api/types';

/** What the extension (packages/vscode) opened this webview for. */
export type VSCodeView = {
  view: 'chat' | 'settings';
  /** The workspace folder. */
  directory: string;
  settingsPage?: string;
};

type MessageToHost =
  | { type: 'ready' | 'reconnect' | 'settingsChanged' }
  | { type: 'openFile'; path: string; line?: number; column?: number }
  | { type: 'openDiff'; path: string }
  | { type: 'openUrl'; url: string }
  | { type: 'openSettings'; page: string };

export type MessageFromHost =
  | { type: 'newSession' | 'settingsChanged' }
  | { type: 'addToChat'; text: string }
  | { type: 'showSettingsPage'; page: string };

declare global {
  interface Window {
    __PICHAMBER_VSCODE__?: VSCodeView;
    /** VS Code answers this once per page. */
    acquireVsCodeApi?: () => { postMessage(message: unknown): void };
  }
}

let host: { postMessage(message: unknown): void } | undefined;

export const postToHost = (message: MessageToHost): void => {
  host ??= window.acquireVsCodeApi?.();
  host?.postMessage(message);
};

export const vscodeEditor: EditorAPI = {
  openFile: (path, line, column) => postToHost({ type: 'openFile', path, line, column }),
  openDiff: (path) => postToHost({ type: 'openDiff', path }),
  openUrl: (url) => postToHost({ type: 'openUrl', url }),
  openSettings: (page) => postToHost({ type: 'openSettings', page }),
};

/**
 * Hears what the extension asks for. VS Code relays its messages from this
 * page's own origin. The pages framed inside the chat can post here too, but
 * they are sandboxed and have none.
 */
export const listenToHost = (handle: (message: MessageFromHost) => void): (() => void) => {
  const listener = (event: MessageEvent) => {
    if (event.origin !== window.location.origin) return;
    handle(event.data as MessageFromHost);
  };
  window.addEventListener('message', listener);
  return () => window.removeEventListener('message', listener);
};

const isDark = () => !document.body.classList.contains('vscode-light')
  && !document.body.classList.contains('vscode-high-contrast-light');

/** VS Code marks the page's body with the kind of its colour theme, and changes the mark with the theme. */
export const vscodeTheme = {
  subscribe: (notify: () => void) => {
    const observer = new MutationObserver(notify);
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  },
  get: () => (isDark() ? 'dark' as const : 'light' as const),
};
