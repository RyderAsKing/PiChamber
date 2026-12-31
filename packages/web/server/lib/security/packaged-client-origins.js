// Origins of packaged (non-browser) clients whose WebView origin never matches
// the server host. Keep this list identical for CORS and WebSocket origin gates:
// Android Capacitor uses androidScheme 'https' and therefore reports
// 'https://localhost' (no port). Missing that origin 403s WebSockets and, for
// CORS, makes every LAN fetch from the Android app look like "unreachable".
const PACKAGED_CLIENT_ORIGINS = new Set([
  'pichamber-ui://app',
  'capacitor://localhost',
  'https://localhost',
  'http://localhost',
]);

// VS Code gives each webview an origin of its own, `vscode-webview://<id>`.
// Web pages cannot have that scheme.
const VSCODE_WEBVIEW_ORIGIN = /^vscode-webview:\/\/[a-z0-9-]+$/;

export const isPackagedClientOrigin = (origin) => (
  PACKAGED_CLIENT_ORIGINS.has(origin) || VSCODE_WEBVIEW_ORIGIN.test(origin)
);
