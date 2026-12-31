// The HTML of the webviews. PiChamber's own page and all its files come from the server, so they always match it.

const NONE = "'none'";

export const isExtensionPage = (html) => html.includes('content="PiChamber for VS Code"');

const escapeHtml = (text) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

const contentSecurityPolicy = (server) => {
  const socket = server.replace(/^http/, 'ws');
  return Object.entries({
    'default-src': [NONE],
    // Inline scripts are for the pages extensions draw: they are sandboxed frames, but keep to this page's rules.
    'script-src': [server, "'unsafe-inline'", "'wasm-unsafe-eval'"],
    'style-src': [server, "'unsafe-inline'"],
    'font-src': [server, 'data:'],
    'img-src': [server, 'https:', 'data:', 'blob:'],
    'media-src': [server, 'data:', 'blob:'],
    // models.dev describes the models the picker lists.
    'connect-src': [server, socket, 'https://models.dev', 'data:', 'blob:'],
    'worker-src': ['blob:'],
    'frame-src': [server, 'blob:', 'data:'],
  }).map(([directive, sources]) => `${directive} ${sources.join(' ')}`).join('; ');
};

/**
 * The server's page, set up for a webview.
 * `server` is its address as the webview reaches it, `token` the sign-in, and `view` what to show.
 */
export const appPage = (html, { server, token, view }) => {
  const globals = JSON.stringify({
    __PICHAMBER_API_BASE_URL__: server,
    __PICHAMBER_LOCAL_ORIGIN__: server,
    __PICHAMBER_CLIENT_TOKEN__: token,
    __PICHAMBER_SURFACE__: 'desktop',
    __PICHAMBER_VSCODE__: view,
  }).replaceAll('<', '\\u003c');
  // A function, so that `$` in a path is not read as a pattern.
  return html.replace('<head>', () => `<head>
    <base href="${escapeHtml(server)}/" />
    <meta http-equiv="Content-Security-Policy" content="${escapeHtml(contentSecurityPolicy(server))}" />
    <script>Object.assign(window, ${globals});</script>`);
};

/** A few words in VS Code's own look, with a link that runs a command. */
export const messagePage = (text, action) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src ${NONE}; style-src 'unsafe-inline'" />
    <style>
      body { padding: 20px; line-height: 1.5; }
      p { margin: 0 0 12px; text-wrap: pretty; overflow-wrap: anywhere; }
      a {
        display: block; max-width: 300px; box-sizing: border-box; padding: 5px 11px; border-radius: 2px; text-align: center;
        text-decoration: none; color: var(--vscode-button-foreground); background: var(--vscode-button-background);
      }
      a:hover { color: var(--vscode-button-foreground); background: var(--vscode-button-hoverBackground); }
    </style>
  </head>
  <body>
    <p>${escapeHtml(text)}</p>
    ${action ? `<a href="command:${action.command}">${escapeHtml(action.label)}</a>` : ''}
  </body>
</html>`;
