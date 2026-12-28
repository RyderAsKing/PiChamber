import crypto from 'crypto';
import { promisify } from 'util';
import { EncryptJWT, jwtDecrypt, SignJWT, jwtVerify } from 'jose';
import { createAttemptLimiter } from '../security/attempt-limiter.js';
import { buildCookie, isSecureRequest, readCookie } from '../security/cookies.js';
import { createUiPasskeys } from './ui-passkeys.js';
import { getOrCreateJwtSecret, persistJwtSecret } from './jwt-secret.js';
import { createLocalCliAuth } from './local-cli-auth.js';
import {
  computeUiPasswordBinding,
  deriveUiPasswordHash,
  normalizeUiPassword,
  parseUiPasswordVerifier,
} from './ui-password-verifier.js';

const SESSION_COOKIE_NAME = 'oc_ui_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const TRUSTED_DEVICE_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const URL_AUTH_TOKEN_TTL_MS = 60 * 1000;
const URL_AUTH_TOKEN_PREFIX = 'oc_url_';
const PAGE_PASS_TTL_MS = 60 * 60 * 1000;

const LOGIN_ATTEMPT_LIMITS = {
  maxAttempts: Number(process.env.PICHAMBER_RATE_LIMIT_MAX_ATTEMPTS) || 10,
  maxAttemptsWithoutIp: Number(process.env.PICHAMBER_RATE_LIMIT_NO_IP_MAX_ATTEMPTS) || 3,
  lockoutMs: 15 * 60 * 1000,
};

const getBearerTokenFromRequest = (req) => {
  const { authorization } = req.headers;
  return typeof authorization === 'string' ? authorization.match(/^Bearer\s+(.+)$/i)?.[1].trim() || null : null;
};

/** The request's address. Socket upgrades have not been through Express, so it is parsed here. */
const requestUrlOf = (req) => {
  try {
    return new URL(req.originalUrl || req.url, 'http://localhost');
  } catch {
    return null;
  }
};

const EVENT_STREAM_PATH = '/api/pi/events';

// The Files viewer hands this to <img>/<iframe> for images and PDFs; a
// bearer-only client such as the mobile app has no session cookie to fall
// back on, so it takes the short-lived URL token. `/api/fs/serve/*` stays off
// the list: it renders workspace HTML with scripts, which could read the
// token from its own URL and use it elsewhere. Pages have a pass of their own
// (PAGE_WITH_PASS).
const URL_AUTH_HTTP_PATHS = new Set([EVENT_STREAM_PATH, '/api/fs/raw']);

const isEventStreamRequest = (req) => req.method === 'GET' && requestUrlOf(req)?.pathname === EVENT_STREAM_PATH;

const URL_AUTH_WEBSOCKET_PATHS = new Set([
  '/api/terminal/ws',
  '/api/stt/ws',
  '/api/server-browser/ws',
  '/api/lsp/ws',
]);

/** The URL token of a request that may use one, or null. */
const getUrlAuthTokenFromRequest = (req) => {
  const url = requestUrlOf(req);
  if (!url) return null;
  const allowed = req.headers.upgrade?.toLowerCase() === 'websocket'
    ? URL_AUTH_WEBSOCKET_PATHS.has(url.pathname)
    : req.method === 'GET' && URL_AUTH_HTTP_PATHS.has(url.pathname);
  const token = allowed ? url.searchParams.get('oc_url_token')?.trim() : '';
  return token?.startsWith(URL_AUTH_TOKEN_PREFIX) ? token.slice(URL_AUTH_TOKEN_PREFIX.length) : null;
};

// A previewed page of a project, with the pass its reader was given. It is
// matched on the address as sent, as the route does: tidied up first (`..`
// steps), an address could show this check one project and the route another.
const PAGE_WITH_PASS = /^\/api\/fs\/serve\/([\w-]+)\.([\w-]+)\//;

/** The project a request for a page is for and the pass in its address, or null. */
const getPagePassFromRequest = (req) => {
  const match = req.method === 'GET' ? PAGE_WITH_PASS.exec(req.originalUrl || req.url) : null;
  return match && { project: match[1], token: Buffer.from(match[2], 'base64url').toString() };
};

// Principal of a request authenticated by the local CLI token. It has the
// client form so the client-principal paths (live tracking, auth context)
// treat it like any bearer client; no stored client has this ID.
const CLI_PRINCIPAL = 'client:pichamber-local-cli';

// `password` is the plain-text UI password. `passwordVerifier` (see
// ui-password-verifier.js) protects the UI with a password the server never
// sees; a plain-text password wins when both are given. An unusable verifier
// throws so a relaunch never comes up unprotected. `cliToken` enables the
// local CLI bearer token (see local-cli-auth.js).
export const createUiAuth = ({
  password,
  passwordVerifier = null,
  cliToken = null,
  sessionTtlMs = SESSION_TTL_MS,
  // The configured public URL; passkey ceremonies accept it as an origin.
  getPublicUrl = () => null,
  clientAuthController = null,
  liveRevocation = null,
} = {}) => {
  const normalizedPassword = normalizeUiPassword(password);
  const usesVerifier = !normalizedPassword && passwordVerifier != null && passwordVerifier !== '';
  const verifier = usesVerifier ? parseUiPasswordVerifier(passwordVerifier) : null;
  if (usesVerifier && !verifier) {
    throw new Error('The UI password verifier is not valid; refusing to start without UI authentication.');
  }
  const localCliAuth = createLocalCliAuth(cliToken);
  let jwtSecret = getOrCreateJwtSecret();
  const getUrlAuthEncryptionKey = () => crypto.createHash('sha256').update(jwtSecret).digest();

  const encryptForAddress = (claims, expiresAt) => new EncryptJWT(claims)
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt / 1000))
    .encrypt(getUrlAuthEncryptionKey());

  const issueUrlAuthTokenForSession = async (sessionToken) => {
    const expiresAt = Date.now() + URL_AUTH_TOKEN_TTL_MS;
    const encryptedToken = await encryptForAddress({ type: 'url-auth', sessionToken }, expiresAt);
    // A client counts `expiresInMs` on its own clock; `expiresAt` is for older ones.
    return { token: `${URL_AUTH_TOKEN_PREFIX}${encryptedToken}`, expiresAt, expiresInMs: URL_AUTH_TOKEN_TTL_MS };
  };

  /**
   * Lets the reader's browser load a project's pages, which cannot sign in. The pages' own scripts can
   * read it from their address, so it opens nothing but that project's files, and only to read.
   */
  const answerPagePass = async (req, res, sessionToken) => {
    const directory = req.body?.directory;
    if (typeof directory !== 'string' || !directory) return res.status(400).json({ error: 'Directory is required' });
    const claims = { type: 'page', project: Buffer.from(directory).toString('base64url'), sessionToken };
    const pass = Buffer.from(await encryptForAddress(claims, Date.now() + PAGE_PASS_TTL_MS)).toString('base64url');
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ pass });
  };

  const isSessionValid = async (token) => {
    if (!token) return false;
    try {
      await jwtVerify(token, jwtSecret);
      return true;
    } catch {
      return false;
    }
  };

  const passwordRequired = Boolean(normalizedPassword || verifier);

  const isPrincipalValidForEstablishment = async (sessionToken) => {
    // The local CLI token is bound to direct local requests; a URL token
    // minted from it would work from anywhere, so it never establishes one.
    if (sessionToken === CLI_PRINCIPAL) return false;
    if (sessionToken.startsWith('client:')) {
      return await clientAuthController.isClientValid(sessionToken.slice('client:'.length)) === true;
    }
    return !passwordRequired || isSessionValid(sessionToken);
  };

  const authenticateUrlAuthToken = async (req) => {
    const page = getPagePassFromRequest(req);
    const token = page ? page.token : getUrlAuthTokenFromRequest(req);
    if (!token) return null;
    try {
      const { payload } = await jwtDecrypt(token, getUrlAuthEncryptionKey(), {
        keyManagementAlgorithms: ['dir'],
        contentEncryptionAlgorithms: ['A256GCM'],
      });
      if (payload.type !== (page ? 'page' : 'url-auth') || payload.project !== page?.project) return null;
      if (typeof payload.sessionToken !== 'string' || !payload.sessionToken) return null;
      // The 60-second token TTL gates establishment only; it is not a
      // connection lifetime grant. Re-validate the embedded principal against
      // the credential store (revocation) and the current signing secret
      // (global invalidation) so a token minted before either event is denied
      // at open time — the mint/open race.
      if (!await isPrincipalValidForEstablishment(payload.sessionToken)) return null;
      return { ok: true, sessionToken: payload.sessionToken };
    } catch {
      return null;
    }
  };

  const authenticateClientRequest = async (req, { allowUrlToken = true } = {}) => {
    if (localCliAuth.authenticate(req)) {
      return { ok: true, sessionToken: CLI_PRINCIPAL };
    }
    if (allowUrlToken) {
      const urlAuth = await authenticateUrlAuthToken(req);
      if (urlAuth) return urlAuth;
    }
    const token = getBearerTokenFromRequest(req);
    if (!token || !clientAuthController) return null;
    try {
      const result = await clientAuthController.authenticateBearerToken(token);
      return result?.ok ? result : null;
    } catch {
      return null;
    }
  };

  /** The principal a client credential stands for. */
  const clientSessionToken = ({ sessionToken }) => (
    sessionToken.startsWith('client:') ? sessionToken : `client:${sessionToken}`
  );

  const clientAuthContext = (clientAuth) => ({
    type: 'client',
    token: clientSessionToken(clientAuth),
    clientId: clientSessionToken(clientAuth).slice('client:'.length),
    client: clientAuth.client || null,
  });

  // Live revocation at the auth-owning boundary: a successfully authenticated
  // SSE event-stream request is tracked under the principal derived from its
  // verified credential (never a client-supplied ID), so a later revocation
  // or global invalidation can close it. Lifetime is governed by the tracker,
  // not by the 60-second URL token TTL used to establish the connection.
  // `generation` must be the coordinator generation captured BEFORE the
  // caller's first auth await; a stale value reject-closes the late
  // registration (verify-registration race) without trusting the principal.
  const trackEventStreamPrincipal = (req, res, principal, generation) => {
    if (!liveRevocation || !isEventStreamRequest(req)) return;
    const entry = liveRevocation.trackLiveConnection({
      principal,
      close: () => {
        if (!res.destroyed && !res.writableEnded) res.destroy();
      },
      generation,
    });
    // Rejected registrations (revoked/stale-generation/over-limit/disposed)
    // already destroyed the response via close(); attaching end() is still
    // safe (inactive entries are no-ops) and covers the natural-close path.
    res.once('close', () => entry.end());
  };

  const captureLiveGeneration = () => liveRevocation?.getGeneration();

  const setSessionCookie = (req, res, token, ttlMs) => {
    res.setHeader('Set-Cookie', buildCookie({
      name: SESSION_COOKIE_NAME,
      value: token,
      maxAge: ttlMs / 1000,
      sameSite: 'Strict',
      secure: isSecureRequest(req),
    }));
  };

  if (!passwordRequired) {
    // Without a password every request is let in. The session cookie only
    // tells browsers apart.
    const ensureSessionToken = (req, res) => {
      const existing = readCookie(req, SESSION_COOKIE_NAME);
      if (existing) return existing;
      const token = crypto.randomBytes(32).toString('base64url');
      setSessionCookie(req, res, token, sessionTtlMs);
      return token;
    };
    const principalOf = async (req, res, options) => {
      const clientAuth = await authenticateClientRequest(req, options);
      return clientAuth ? clientSessionToken(clientAuth) : ensureSessionToken(req, res);
    };
    const passwordNotConfigured = (_req, res) => {
      res.status(400).json({ error: 'UI password not configured' });
    };

    return {
      enabled: false,
      requireAuth: async (_req, _res, next) => next(),
      requireSessionAuth: async (_req, _res, next) => next(),
      resolveAuthContext: async (req, res, { allowUrlToken = true } = {}) => {
        const clientAuth = readCookie(req, SESSION_COOKIE_NAME) ? null : await authenticateClientRequest(req, { allowUrlToken });
        return clientAuth ? clientAuthContext(clientAuth) : { type: 'session', token: ensureSessionToken(req, res) };
      },
      handleSessionStatus: async (_req, res) => {
        res.json({ authenticated: true, disabled: true });
      },
      handleUrlAuthToken: async (req, res) => {
        const principal = await principalOf(req, res, { allowUrlToken: false });
        res.setHeader('Cache-Control', 'no-store');
        res.json(await issueUrlAuthTokenForSession(principal));
      },
      handlePagePass: async (req, res) => answerPagePass(req, res, await principalOf(req, res, { allowUrlToken: false })),
      handlePasskeyStatus: (_req, res) => {
        res.json({ enabled: false, hasPasskeys: false, passkeyCount: 0, rpID: null });
      },
      handlePasskeyList: (_req, res) => {
        res.json({ passkeys: [] });
      },
      handleSessionCreate: passwordNotConfigured,
      handlePasskeyRegistrationOptions: passwordNotConfigured,
      handlePasskeyRegistrationVerify: passwordNotConfigured,
      handlePasskeyAuthenticationOptions: passwordNotConfigured,
      handlePasskeyAuthenticationVerify: passwordNotConfigured,
      handlePasskeyRevoke: passwordNotConfigured,
      handleResetAuth: passwordNotConfigured,
      ensureSessionToken: principalOf,
      dispose: () => {},
    };
  }

  const salt = verifier ? verifier.salt : crypto.randomBytes(16);
  const expectedHash = verifier ? verifier.hash : deriveUiPasswordHash(normalizedPassword, salt);
  // Passkeys are bound to the password. With a verifier the plain text is
  // unknown: use the binding the CLI computed (the same value a plain-text
  // start produces), else one derived from the hash. After a signing-secret
  // rotation only the hash-derived form can be recomputed.
  const computePasswordBinding = ({ rotated = false } = {}) => {
    if (normalizedPassword) return computeUiPasswordBinding(jwtSecret, normalizedPassword);
    if (verifier.passwordBinding && !rotated) return verifier.passwordBinding;
    return computeUiPasswordBinding(jwtSecret, `verifier:${expectedHash.toString('hex')}`);
  };
  let passkeyController = createUiPasskeys({ passwordBinding: computePasswordBinding(), getPublicUrl });
  const attempts = createAttemptLimiter(LOGIN_ATTEMPT_LIMITS);

  const rotateJwtSecret = () => {
    jwtSecret = persistJwtSecret(crypto.randomBytes(32).toString('hex'));
    passkeyController.dispose();
    passkeyController = createUiPasskeys({ passwordBinding: computePasswordBinding({ rotated: true }), getPublicUrl });
  };

  /** The request's session token when it is still valid, or null. */
  const validSessionOf = async (req) => {
    const token = readCookie(req, SESSION_COOKIE_NAME);
    return await isSessionValid(token) ? token : null;
  };

  const clearSessionCookie = (req, res) => setSessionCookie(req, res, '', 0);

  // Async scrypt keeps the N=16384 key derivation off the event loop; a login
  // attempt must not stall SSE frames and API traffic for its full duration.
  const scryptAsync = promisify(crypto.scrypt);
  const verifyPassword = async (candidate) => {
    const normalizedCandidate = normalizeUiPassword(candidate);
    if (!normalizedCandidate) return false;
    try {
      const candidateHash = await scryptAsync(normalizedCandidate, salt, 64);
      return crypto.timingSafeEqual(candidateHash, expectedHash);
    } catch {
      return false;
    }
  };

  /** Signs the browser in, and gives a desktop or mobile app that asked for one its own token. */
  const completeSignIn = async (req, res, authMethod) => {
    attempts.recordSuccess(req);
    const body = req.body ?? {};
    const ttlMs = body.trustDevice === true ? TRUSTED_DEVICE_SESSION_TTL_MS : sessionTtlMs;
    const token = await new SignJWT({ type: 'ui-session' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime(`${ttlMs / 1000}s`)
      .sign(jwtSecret);
    setSessionCookie(req, res, token, ttlMs);
    const issued = body.issueClientToken === true && clientAuthController
      ? await clientAuthController.createClient({
        label: body.clientLabel,
        expiresAt: new Date(Date.now() + ttlMs).toISOString(),
        clientKind: body.clientKind,
        dedupeKey: body.dedupeKey,
        authMethod,
        deviceName: body.deviceName,
        devicePlatform: body.devicePlatform,
        deviceModel: body.deviceModel,
        appVersion: body.appVersion,
      })
      : null;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ authenticated: true, clientToken: issued?.token, client: issued?.client });
  };

  /** Whether this address may still try to sign in; answers 429 when it may not. */
  const admitAttempt = (req, res) => {
    const { allowed, limit, remaining, reset, retryAfter } = attempts.check(req);
    res.setHeader('X-RateLimit-Limit', limit);
    res.setHeader('X-RateLimit-Remaining', remaining);
    res.setHeader('X-RateLimit-Reset', reset);
    if (allowed) return true;
    res.setHeader('Retry-After', retryAfter);
    res.status(429).json({ error: 'Too many login attempts, please try again later', retryAfter });
    return false;
  };

  const respondUnauthorized = (req, res) => {
    res.status(401);
    const acceptsJson = req.headers.accept?.includes('application/json');
    if (acceptsJson || req.path?.startsWith('/api')) {
      res.json({ error: 'UI authentication required', locked: true });
    } else {
      res.type('text/plain').send('Authentication required');
    }
  };

  const requireAuth = async (req, res, next) => {
    if (req.method === 'OPTIONS') {
      return next();
    }
    // Deterministic verify-registration barrier: capture the live generation
    // before the first await so a global invalidation racing verification is
    // rejected at track time. Per-principal revokes are covered by the
    // coordinator's revoked-ID memory even without the generation.
    const generation = captureLiveGeneration();
    const token = await validSessionOf(req);
    if (token) {
      trackEventStreamPrincipal(req, res, token, generation);
      return next();
    }
    const clientAuth = await authenticateClientRequest(req);
    if (clientAuth) {
      trackEventStreamPrincipal(req, res, clientSessionToken(clientAuth), generation);
      return next();
    }
    clearSessionCookie(req, res);
    return respondUnauthorized(req, res);
  };

  const requireSessionAuth = async (req, res, next) => {
    if (req.method === 'OPTIONS') {
      return next();
    }
    if (await validSessionOf(req)) return next();
    clearSessionCookie(req, res);
    return respondUnauthorized(req, res);
  };

  const handleSessionStatus = async (req, res) => {
    // An explicit bearer credential decides the answer on its own. Native
    // clients probe with the token their runtime transport will actually use;
    // falling back to the ambient session cookie here masked revoked tokens
    // (cookie said "authenticated", every bearer-only API call then 401'd).
    const hasBearer = req.headers.authorization?.toLowerCase().startsWith('bearer ') === true;
    if (!hasBearer && await validSessionOf(req)) {
      res.json({ authenticated: true });
      return;
    }
    if (await authenticateClientRequest(req, { allowUrlToken: !hasBearer })) {
      res.json({ authenticated: true, scope: 'client' });
      return;
    }
    if (!hasBearer) clearSessionCookie(req, res);
    res.status(401).json({ authenticated: false, locked: true });
  };

  const resolveAuthenticatedSessionToken = async (req, options) => {
    const token = await validSessionOf(req);
    if (token) return token;
    const clientAuth = await authenticateClientRequest(req, options);
    return clientAuth ? clientSessionToken(clientAuth) : null;
  };

  const resolveAuthContext = async (req, _res, { allowUrlToken = true } = {}) => {
    const token = await validSessionOf(req);
    if (token) return { type: 'session', token };
    const clientAuth = await authenticateClientRequest(req, { allowUrlToken });
    return clientAuth ? clientAuthContext(clientAuth) : null;
  };

  const handleUrlAuthToken = async (req, res) => {
    const sessionToken = await resolveAuthenticatedSessionToken(req, { allowUrlToken: false });
    if (!sessionToken) {
      clearSessionCookie(req, res);
      return respondUnauthorized(req, res);
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json(await issueUrlAuthTokenForSession(sessionToken));
  };

  const handlePagePass = async (req, res) => {
    const sessionToken = await resolveAuthenticatedSessionToken(req, { allowUrlToken: false });
    if (sessionToken) return answerPagePass(req, res, sessionToken);
    clearSessionCookie(req, res);
    return respondUnauthorized(req, res);
  };

  const handleSessionCreate = async (req, res) => {
    if (!admitAttempt(req, res)) return;

    const candidate = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!(await verifyPassword(candidate))) {
      attempts.recordFailure(req);
      clearSessionCookie(req, res);
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }
    await completeSignIn(req, res, 'password');
  };

  const respondPasskeyError = (res, error) => {
    const statusCode = typeof error?.statusCode === 'number' ? error.statusCode : 400;
    res.status(statusCode).json({ error: error?.message || 'Passkey request failed' });
  };

  /** A passkey route that answers what `run` returns. */
  const passkeyRoute = (run) => async (req, res) => {
    try {
      res.json(await run(req));
    } catch (error) {
      respondPasskeyError(res, error);
    }
  };

  // Passkey verification is a login attempt path: gate it with the same
  // limiter as the password path so X-Forwarded-For rotation cannot bypass it.
  const handlePasskeyAuthenticationVerify = async (req, res) => {
    if (!admitAttempt(req, res)) return;
    try {
      await passkeyController.finishAuthentication(req.body);
      await completeSignIn(req, res, 'passkey');
    } catch (error) {
      attempts.recordFailure(req);
      respondPasskeyError(res, error);
    }
  };

  const handleResetAuth = (req, res) => {
    try {
      // Env-secret topology cannot rotate: the signing key is the process
      // environment, not the persisted file, so global invalidation is
      // unavailable. Fail honestly without side effects — closing live
      // connections while leaving the secret (and every outstanding JWT/URL
      // token) valid would imply a sign-out that never happened.
      if (process.env.PICHAMBER_JWT_SECRET) {
        return res.status(400).json({ error: 'Global sign-out is unavailable while PICHAMBER_JWT_SECRET is set' });
      }
      // Global invalidation ends established live connections (SSE, terminal,
      // dictation) immediately; the rotated signing secret denies every
      // outstanding session JWT and URL token from here on. New cookies and
      // URL tokens are issued from the reread in-memory secret, so they are
      // bound to the new generation. Single-server topology: rotation is
      // in-process only (the pairing CLI never rotates the JWT secret), so
      // no cross-process poll is involved.
      liveRevocation?.revokeAllLive();
      const passkeyResult = passkeyController.clearAllPasskeys();
      rotateJwtSecret();
      clearSessionCookie(req, res);
      res.json({
        cleared: true,
        clearedPasskeys: passkeyResult.clearedCount,
        signedOutEverywhere: true,
      });
    } catch (error) {
      respondPasskeyError(res, error);
    }
  };

  return {
    enabled: true,
    requireAuth,
    requireSessionAuth,
    resolveAuthContext,
    handleSessionStatus,
    handleSessionCreate,
    handleUrlAuthToken,
    handlePagePass,
    handlePasskeyStatus: passkeyRoute((req) => passkeyController.getStatus(req)),
    handlePasskeyRegistrationOptions: passkeyRoute((req) => passkeyController.beginRegistration(req, {
      label: typeof req.body?.label === 'string' ? req.body.label : '',
    })),
    handlePasskeyRegistrationVerify: passkeyRoute((req) => passkeyController.finishRegistration(req.body)),
    handlePasskeyAuthenticationOptions: passkeyRoute((req) => passkeyController.beginAuthentication(req)),
    handlePasskeyAuthenticationVerify,
    handlePasskeyList: passkeyRoute((req) => ({ passkeys: passkeyController.listPasskeys(req) })),
    handlePasskeyRevoke: passkeyRoute((req) => passkeyController.revokePasskey(req, req.params.id)),
    handleResetAuth,
    ensureSessionToken: async (req) => resolveAuthenticatedSessionToken(req),
    dispose: () => passkeyController.dispose(),
  };
};
