// The bundled UI, served to windows through `pichamber-ui://app`, and the page
// shown instead when its files cannot be read.

import { net as electronNet, protocol } from 'electron';
import log from 'electron-log/main.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { APP_VERSION, UI_PROTOCOL, linuxPackageType, resourceRoot, shouldUsePackagedUi, state } from './desktop-context.mjs';

const webDistDir = () => path.join(resourceRoot(), 'web-dist');

// The main window is created before its runtime is known, so its first app
// page gets the runtime here. A window with its own runtime already has these
// globals from its preload; the token is only ever given to a page that talks
// to the server it belongs to.
const injectRuntime = (html) => {
  const { apiBaseUrl, clientToken } = state.runtime;
  const literal = (value) => JSON.stringify(value).replaceAll('<', '\\u003c');
  const script = `<script>(function(){
var w=window,api=${literal(apiBaseUrl)},token=${literal(clientToken)};
if(w.__PICHAMBER_LOCAL_ORIGIN__===undefined)w.__PICHAMBER_LOCAL_ORIGIN__=${literal(state.localUrl || '')};
if(w.__PICHAMBER_API_BASE_URL__===undefined)w.__PICHAMBER_API_BASE_URL__=api;
if(token&&w.__PICHAMBER_CLIENT_TOKEN__===undefined&&w.__PICHAMBER_API_BASE_URL__===api)w.__PICHAMBER_CLIENT_TOKEN__=token;
}())</script>`;
  return html.replace('<head>', () => `<head>${script}`);
};

const escapeHtml = (value) => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;');

const recoveryAdvice = (packageType) => {
  if (packageType !== 'AppImage') {
    return 'Reinstall PiChamber from the current release and include the log path below when reporting the issue.';
  }
  // Extract-and-run AppImages live in a shared temporary directory that
  // another launch's runtime can delete while this instance is still running.
  if (path.basename(path.dirname(resourceRoot())).startsWith('appimage_extracted_')) {
    return 'PiChamber is running from a temporary AppImage extraction, and another launch may have removed its files. Restart PiChamber. To stop the AppImage from extracting itself, install FUSE (fuse3 or fuse2) and launch it without APPIMAGE_EXTRACT_AND_RUN, or install the .deb, .rpm, or .pacman package instead.';
  }
  return 'Move the AppImage to a writable location, make it executable with chmod +x, and try again. If it still fails, install the .deb, .rpm, or .pacman package instead.';
};

const failurePage = (reason) => {
  const packageType = linuxPackageType() || process.platform;
  const diagnostics = [
    `Version: ${APP_VERSION}`,
    `Package: ${packageType}`,
    `AppImage: ${process.env.APPIMAGE || 'not running from an AppImage'}`,
    `Log: ${log.transports.file.getFile().path}`,
  ].join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>PiChamber could not start</title><style>
body{font-family:system-ui,sans-serif;background:#151313;color:#f5f5f4;margin:0;padding:48px;line-height:1.5}
main{max-width:720px;margin:auto}h1{font-size:24px}p{color:#d6d3d1}
code{display:block;white-space:pre-wrap;overflow-wrap:anywhere;background:#292524;border-radius:8px;padding:12px;color:#fafaf9}
</style></head><body><main><h1>PiChamber could not load its desktop UI</h1>
<p>${escapeHtml(reason)}</p><p>${escapeHtml(recoveryAdvice(packageType))}</p>
<p>Include these diagnostics when reporting the issue:</p><code>${escapeHtml(diagnostics)}</code></main></body></html>`;
};

export const inspectPackagedUi = () => {
  const indexPath = path.join(webDistDir(), 'index.html');
  const info = fs.statSync(indexPath, { throwIfNoEntry: false });
  if (!info) return { ok: false, indexPath, reason: `The packaged UI is missing: ${indexPath}` };
  if (!info.isFile() || info.size === 0) {
    return { ok: false, indexPath, reason: 'The packaged index.html file is empty.' };
  }
  return { ok: true, indexPath };
};

const htmlResponse = (body, status = 200) => new Response(body, {
  status,
  headers: { 'Content-Type': 'text/html; charset=utf-8' },
});

/** File for a request, kept inside the bundled UI; anything else is the app page. */
const resolveUiFile = (requestUrl) => {
  const root = webDistDir();
  const indexPath = path.join(root, 'index.html');
  try {
    const candidate = path.join(root, decodeURIComponent(new URL(requestUrl).pathname));
    const relative = path.relative(root, candidate);
    const isInside = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
    return isInside && fs.statSync(candidate).isFile() ? candidate : indexPath;
  } catch {
    return indexPath;
  }
};

export const registerPackagedUiProtocol = () => {
  if (!shouldUsePackagedUi()) return;
  protocol.handle(UI_PROTOCOL, async (request) => {
    const filePath = resolveUiFile(request.url);
    if (!filePath.endsWith('.html')) return electronNet.fetch(pathToFileURL(filePath).toString());
    try {
      return htmlResponse(injectRuntime(await fsp.readFile(filePath, 'utf8')));
    } catch (error) {
      const reason = `The packaged UI could not be read from ${filePath}. ${error.message}`;
      log.error('[electron] packaged UI request failed', { reason });
      return htmlResponse(failurePage(reason), 503);
    }
  });
};
