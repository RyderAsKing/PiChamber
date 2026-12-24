import crypto from 'node:crypto';

import { createProxyMiddleware, responseInterceptor } from 'http-proxy-middleware';

import { buildCookie, isSecureRequest, readCookie } from '../security/cookies.js';
import { onWebSocketUpgrade } from '../security/upgrade-endpoints.js';
import { injectPreviewBridge } from './bridge-script.js';
import {
  PICHAMBER_PARAMS,
  PREVIEW_PROXY_PATH,
  PREVIEW_TOKEN_PARAM,
  URL_AUTH_TOKEN_PARAM,
  createPreviewRewriter,
  rewritePreviewCsp,
} from './rewrite.js';
import { parsePreviewTarget } from './target-url.js';

const TARGET_TTL_MS = 30 * 60 * 1000;
const SWEEP_MS = 30 * 1000;
const TOKEN_COOKIE = 'oc_preview_token';
// Tells the UI why a preview did not open. Only PiChamber may send it.
const TARGET_ERROR_HEADER = 'x-pichamber-preview-target-error';
const CSP_HEADERS = ['content-security-policy', 'content-security-policy-report-only'];

const newSecret = () => crypto.randomBytes(16).toString('hex');

const matches = (given, expected) => {
  const [a, b] = [Buffer.from(given), Buffer.from(expected)];
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const originOf = (address) => (typeof address === 'string' && URL.canParse(address) ? new URL(address).origin : '');

// Splits the query rather than rebuilding it, so the previewed server gets
// its own parameters exactly as they were sent.
const withoutPiChamberParams = (search) => {
  const parts = search.slice(1).split('&').filter((part) => !PICHAMBER_PARAMS.includes([...new URLSearchParams(part).keys()][0]));
  const query = parts.join('&');
  return query && `?${query}`;
};

// A script's own fetch must get the HTML it asked for: a fragment's first
// element is what it looks for. Browsers leave Sec-Fetch-Dest out on a
// plain-HTTP address of the network; the Accept of a page load tells there.
const loadsPage = ({ 'sec-fetch-dest': destination, accept }) => (
  destination ? destination !== 'empty' : !accept || accept.includes('application/xhtml+xml')
);

/**
 * Shows a dev server's pages inside PiChamber. `POST /api/preview/targets`
 * registers an address; its pages are then served, for half an hour and only
 * with the token that answered, under `/api/preview/proxy/<id>/`.
 */
export const createPreviewProxyRuntime = ({ app, server, express, uiAuthController, security }) => {
  const targets = new Map();
  setInterval(() => {
    for (const [id, { expiresAt }] of targets) if (expiresAt <= Date.now()) targets.delete(id);
  }, SWEEP_MS).unref();

  /** The registered target a request is for, or why it may not have it. */
  const targetOf = (req) => {
    const url = new URL(req.originalUrl || req.url, 'http://localhost');
    const id = /^\/api\/preview\/proxy\/([a-f0-9]{32})(?:\/|$)/i.exec(url.pathname)?.[1];
    if (!id) return { status: 404, code: 'missing', error: 'Preview target not found' };
    const target = targets.get(id);
    if (!target || target.expiresAt <= Date.now()) return { status: 404, code: 'expired', error: 'Preview target expired' };
    if (!matches(url.searchParams.get(PREVIEW_TOKEN_PARAM) || readCookie(req, TOKEN_COOKIE), target.token)) {
      return { status: 403, code: 'invalid-token', error: 'Preview token missing' };
    }
    const basePath = `${PREVIEW_PROXY_PATH}${id}`;
    const path = url.pathname.slice(basePath.length) || '/';
    return { target: { ...target, basePath, path, search: withoutPiChamberParams(url.search), urlAuthToken: url.searchParams.get(URL_AUTH_TOKEN_PARAM) } };
  };

  app.post('/api/preview/targets', express.json(), async (req, res) => {
    if (uiAuthController?.enabled) {
      if (!await uiAuthController.ensureSessionToken(req, res)) return res.status(401).json({ error: 'UI authentication required' });
      if (!security.isRequestOriginAllowed(req)) return res.status(403).json({ error: 'Invalid origin' });
    }
    const address = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!address) return res.status(400).json({ error: 'url is required' });
    const { origin, error } = parsePreviewTarget(address, { allowExternal: req.body.allowExternal === true });
    if (error) return res.status(400).json({ error });

    const id = newSecret();
    const token = newSecret();
    const expiresAt = Date.now() + TARGET_TTL_MS;
    targets.set(id, { origin, token, expiresAt });
    const proxyBasePath = `${PREVIEW_PROXY_PATH}${id}`;
    res.setHeader('Set-Cookie', buildCookie({
      name: TOKEN_COOKIE, value: token, path: proxyBasePath, maxAge: TARGET_TTL_MS / 1000, secure: isSecureRequest(req),
    }));
    return res.json({ id, proxyBasePath, previewToken: token, expiresAt });
  });

  // The page is served from PiChamber's origin, so its requests name that as
  // their Origin and Referer, and a server that checks them (against CSRF)
  // would refuse its own page. PiChamber's origin is therefore replaced by the
  // server's own. Another site's headers stay, so the server can refuse those.
  const setRequestHeaders = (proxyReq, req) => {
    const { origin: targetOrigin, basePath } = req.previewTarget;
    const { origin, referer } = req.headers;
    if (origin && security.isOwnOrigin(req, origin)) proxyReq.setHeader('origin', targetOrigin);
    if (security.isOwnOrigin(req, originOf(referer))) {
      const page = new URL(referer);
      if (page.pathname === basePath || page.pathname.startsWith(`${basePath}/`)) {
        // Set on the target, not resolved against it: `//other.host/x` would change the host.
        const upstream = new URL(targetOrigin);
        upstream.pathname = page.pathname.slice(basePath.length) || '/';
        upstream.search = withoutPiChamberParams(page.search);
        proxyReq.setHeader('referer', upstream.toString());
      } else {
        proxyReq.removeHeader('referer');
      }
    }
    // PiChamber's credentials are not the previewed server's to see.
    for (const name of ['cookie', 'authorization', 'x-pichamber-ui-session']) proxyReq.removeHeader(name);
  };

  const rewriteResponse = async (body, proxyRes, req, res) => {
    const { origin, token, basePath, path, urlAuthToken } = req.previewTarget;
    const nonce = crypto.randomBytes(16).toString('base64');
    const rewriter = createPreviewRewriter({ basePath, targetOrigin: origin, previewToken: token, urlAuthToken });

    res.removeHeader(TARGET_ERROR_HEADER);
    res.removeHeader('x-frame-options');
    for (const name of CSP_HEADERS) {
      const policy = proxyRes.headers[name] && rewritePreviewCsp(proxyRes.headers[name], nonce);
      if (policy) res.setHeader(name, policy);
      else res.removeHeader(name);
    }
    if (proxyRes.headers.location) res.setHeader('location', rewriter.redirect(proxyRes.headers.location));

    const kind = /text\/html|text\/css|javascript|ecmascript/.exec((proxyRes.headers['content-type'] ?? '').toLowerCase())?.[0];
    if (!kind) return body;
    // The rewritten text carries this preview's tokens.
    res.setHeader('cache-control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('pragma', 'no-cache');
    res.setHeader('expires', '0');
    res.removeHeader('etag');
    res.removeHeader('last-modified');
    const text = body.toString('utf8');
    if (kind === 'text/html') {
      const html = rewriter.html(text);
      return loadsPage(req.headers) ? injectPreviewBridge(html, { targetOrigin: origin, nonce }) : html;
    }
    if (kind === 'text/css') return rewriter.css(text);
    return rewriter.javascript(path === '/@vite/client' ? rewriter.viteClient(text) : text);
  };

  const proxy = createProxyMiddleware({
    target: 'http://127.0.0.1',
    changeOrigin: true,
    // No `ws: true`: the library would then listen for upgrades itself and
    // proxy them before the checks below.
    selfHandleResponse: true,
    router: (req) => req.previewTarget.origin,
    pathRewrite: (_path, req) => `${req.previewTarget.path}${req.previewTarget.search}`,
    on: {
      proxyReq: (proxyReq, req) => {
        setRequestHeaders(proxyReq, req);
        proxyReq.setHeader('accept-encoding', 'identity');
      },
      proxyReqWs: setRequestHeaders,
      proxyRes: responseInterceptor(rewriteResponse),
      error: (error, req, res) => {
        console.error('[preview-proxy] proxy error:', error.message);
        // A WebSocket has no response to answer with; the library ends it.
        if (typeof res.status !== 'function' || res.headersSent) return;
        const details = { message: error.message, code: error.code, targetOrigin: req.previewTarget.origin };
        res.status(502).json({ error: 'Preview proxy error', ...(process.env.NODE_ENV === 'production' ? {} : { details }) });
      },
    },
  });

  app.use('/api/preview/proxy', (req, res, next) => {
    const { target, status, code, error } = targetOf(req);
    if (!target) return res.setHeader(TARGET_ERROR_HEADER, code).status(status).json({ error });
    req.previewTarget = target;
    next();
  }, proxy);

  onWebSocketUpgrade({
    server,
    security,
    matches: (pathname) => pathname.startsWith(PREVIEW_PROXY_PATH),
    handle: (req, socket, head) => {
      const { target, status, error } = targetOf(req);
      if (!target) return security.rejectWebSocketUpgrade(socket, status, error);
      if (!security.isUpgradeOriginAllowed(req, Boolean(uiAuthController?.enabled))) {
        return security.rejectWebSocketUpgrade(socket, 403, 'Invalid origin');
      }
      req.previewTarget = target;
      proxy.upgrade(req, socket, head);
    },
  });
};
