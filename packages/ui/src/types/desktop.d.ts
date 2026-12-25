declare global {
  interface Window {
    __PICHAMBER_HOME__?: string;
    __PICHAMBER_MACOS_MAJOR__?: number;
    __PICHAMBER_LOCAL_ORIGIN__?: string;
    __PICHAMBER_ELECTRON__?: { runtime?: string; arch?: string; trayEnabled?: boolean };
    __PICHAMBER_PLATFORM__?: string;
    /** Which server the desktop app started this window for. */
    __PICHAMBER_DESKTOP_BOOT_OUTCOME__?: { target: 'local' | 'remote' | null };
  }

  interface WebviewElement extends HTMLElement {
    loadURL(url: string): void;
    goBack(): void;
    goForward(): void;
    reload(): void;
    getURL(): string;
    stop(): void;
    getTitle(): string;
    isLoading(): boolean;
    getWebContentsId(): number;
    executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  }

  namespace JSX {
    interface IntrinsicElements {
      webview: React.DetailedHTMLProps<
        React.HTMLAttributes<WebviewElement> & {
          src?: string;
          partition?: string;
          preload?: string;
          nodeintegration?: string;
          allowpopups?: string;
          ref?: React.Ref<WebviewElement>;
        },
        WebviewElement
      >;
    }
  }
}

export {};
