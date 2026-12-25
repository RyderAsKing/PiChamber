import { readCookie } from '../security/cookies.js';

/** Whether the request came in through a public tunnel link, which signs in its own way. */
const isTunnelRequest = (tunnelAuthController, req) => (
  ['tunnel', 'unknown-public'].includes(tunnelAuthController.classifyRequestScope(req))
);

const hasPreviewProxyCredential = (req) => {
  const url = URL.parse(req.originalUrl, 'http://localhost');
  if (!url?.pathname.startsWith('/api/preview/proxy/')) return false;
  return Boolean(url.searchParams.get('oc_preview_token')?.trim() || readCookie(req, 'oc_preview_token'));
};

/** The sign-in check in front of every `/api` route that does not bring its own. */
export const createApiGate = ({ tunnelAuthController, uiAuthController }) => (req, res, next) => {
  // The preview proxy checks its own credential against the registered target.
  // Such a request goes on to that stricter check instead of failing here once
  // the short-lived browser URL token has expired.
  if (hasPreviewProxyCredential(req)) return next();
  return isTunnelRequest(tunnelAuthController, req)
    ? tunnelAuthController.requireTunnelSession(req, res, next)
    : uiAuthController.requireAuth(req, res, next);
};

/** Signing in and out, passkeys, and the tunnel's connect link. All before the `/api` gate. */
export const registerSignInRoutes = (app, { tunnelAuthController, uiAuthController: auth }) => {
  app.get('/auth/session', (req, res) => {
    if (!isTunnelRequest(tunnelAuthController, req)) return auth.handleSessionStatus(req, res);
    if (tunnelAuthController.getTunnelSessionFromRequest(req)) return res.json({ authenticated: true, scope: 'tunnel' });
    tunnelAuthController.clearTunnelSessionCookie(req, res);
    return res.status(401).json({ authenticated: false, locked: true, tunnelLocked: true });
  });

  app.post('/auth/url-token', auth.handleUrlAuthToken);
  app.post('/auth/page-pass', auth.handlePagePass);

  app.get('/auth/passkey/status', (req, res) => (isTunnelRequest(tunnelAuthController, req)
    ? res.json({ enabled: false, hasPasskeys: false, passkeyCount: 0, rpID: null, tunnelLocked: true })
    : auth.handlePasskeyStatus(req, res)));

  // Signing in and managing sign-in never work through a tunnel link, which
  // has a session of its own.
  const notThroughTunnel = (feature) => (req, res, next) => (isTunnelRequest(tunnelAuthController, req)
    ? res.status(403).json({ error: `${feature} is disabled for tunnel scope`, tunnelLocked: true })
    : next());
  const signedIn = auth.requireSessionAuth;

  app.post('/auth/session', notThroughTunnel('Password login'), auth.handleSessionCreate);
  app.post('/auth/passkey/authenticate/options', notThroughTunnel('Passkey login'), auth.handlePasskeyAuthenticationOptions);
  app.post('/auth/passkey/authenticate/verify', notThroughTunnel('Passkey login'), auth.handlePasskeyAuthenticationVerify);
  app.post('/auth/passkey/register/options', notThroughTunnel('Passkey setup'), signedIn, auth.handlePasskeyRegistrationOptions);
  app.post('/auth/passkey/register/verify', notThroughTunnel('Passkey setup'), signedIn, auth.handlePasskeyRegistrationVerify);
  app.get('/api/passkeys', notThroughTunnel('Passkey management'), signedIn, auth.handlePasskeyList);
  app.delete('/api/passkeys/:id', notThroughTunnel('Passkey management'), signedIn, auth.handlePasskeyRevoke);
  app.post('/api/auth/reset', notThroughTunnel('Global sign-out'), signedIn, auth.handleResetAuth);

  app.get('/connect', (req, res) => {
    const { ok, reason, retryAfter } = tunnelAuthController.exchangeBootstrapToken({ req, res, token: req.query.t });
    res.setHeader('Cache-Control', 'no-store');
    if (ok) return res.redirect(302, '/');
    res.type('text/plain');
    if (reason !== 'rate-limited') return res.status(401).send('Connection link is invalid or expired.');
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).send('Too many attempts. Please try again later.');
  });
};
