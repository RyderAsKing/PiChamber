# UI Auth Module Documentation

## Purpose
This module owns PiChamber UI authentication for browser access, including password session auth, WebAuthn passkeys, and trusted-device session handling.

Trusted-device access has one durable credential model: a remote client bearer token stored by `packages/web/server/lib/client-auth/remote-clients.js`. Password, passkey, and Pairing v2 are issuance methods for that credential, not separate credential systems. Issued client tokens are returned once, stored server-side only as hashes, and are later authenticated via `Authorization: Bearer oc_client_...`.

Pairing v2 is implemented by `packages/web/server/lib/client-auth/pairing.js`. It stores short-lived one-time pairing sessions with hashed secrets, exposes create/cancel/redeem routes under `/api/client-auth/pairing/*`, and redeems a valid pairing secret into the same remote client token used by password/passkey trusted-device flows.

Browser WebSocket clients mint a 60-second `oc_url_token` through the authenticated `/auth/url-token` route because the WebSocket constructor cannot attach an Authorization header. The token is encrypted with a key derived from the server's persisted JWT secret, so an ordinary server restart does not invalidate a token that the browser may still use. Global sign-out rotates that secret and invalidates outstanding tokens. The token is accepted only for the explicit WebSocket allowlist, currently `/api/terminal/ws`, `/api/stt/ws`, `/api/server-browser/ws`, and `/api/lsp/ws`; unknown upgrade paths reject it. Over plain HTTP it is accepted for GET on exactly two paths and rejected everywhere else: the `/api/pi/events` stream, and `/api/fs/raw`, which the Files viewer hands to `<img>` and `<iframe>` for images and PDFs (they cannot send an Authorization header, and a bearer-only client such as the mobile app has no session cookie to fall back on). `/api/fs/serve/*` is deliberately excluded because served HTML runs scripts that could read the token from their own URL. Only `/api/pi/events` is tracked as a live connection. The token resolves to the UI session or remote-client identity that minted it.

Pages have a pass of their own, for clients without a session cookie (a desktop or mobile app on a remote server). `POST /auth/page-pass` with `{ directory }` answers `{ pass }`, which goes after the project in the address: `/api/fs/serve/<project>.<pass>/<file>`, so the page's relative links keep it. It is encrypted like the URL token, lasts an hour, and opens GET requests for files of that one project only: a script that reads it can read what the page could load anyway. It is matched on the address as sent, exactly as the route reads it, because a normalized address could name another project. Like the URL token it stops working when the session or device that asked for it does.

The 60-second URL token TTL gates **establishment only**. Every establishment (WebSocket upgrade, SSE event-stream request) re-validates the embedded principal — client principals against the credential store, UI session principals against the current signing secret — so a token minted before a revocation or global sign-out is denied at open time (the mint/open race). An established connection's lifetime is governed by live revocation tracking, never by token expiry; see `../client-auth/DOCUMENTATION.md` for the latency guarantee (immediate in-process closure, bounded poll after the next successful read on healthy storage) and resource bounds (50 per principal / 1000 global / 2000 revoked IDs).

Verify-registration barrier: `requireAuth` captures the coordinator generation (`liveRevocation.getGeneration()`) BEFORE its first auth await and passes it to `trackLiveConnection`, so a global invalidation racing verification is rejected without trusting the principal. WebSocket upgrades capture the same generation before `ensureSessionToken`/origin and skip `handleUpgrade` for inactive entries. Per-principal revokes are covered by the coordinator's revoked-ID memory even without the generation.

Signing-secret topology: the JWT secret is read once at startup (env override or persisted file) and cached in memory; `rotateJwtSecret` rewrites the file and rereads into memory synchronously, so new cookies and URL tokens bind to the new generation. Rotation is single-server only — the pairing CLI never rotates the secret and multi-server sharing is unsupported. While `PICHAMBER_JWT_SECRET` is set, `/auth/reset` returns 400 without side effects; global sign-out is unavailable.

## Cross-site requests

A page on another site must not drive PiChamber through the person's browser.
WebSockets skip CORS, so without this rule any site the person visits (or a
public page in the server browser) could open the terminal on a server
without UI auth. `security/request-security.js` owns the rule:

- `isCrossSiteRequest(req)` is true when the request names an `Origin` that is
  not PiChamber's own (`Host`, `X-Forwarded-Host`, or the configured public
  URL, `PICHAMBER_PUBLIC_URL`), a packaged client's, or a loopback page's (the origins CORS allows), and the browser does not mark it
  `Sec-Fetch-Site: same-origin`. A request with no `Origin` is not a page's,
  so it passes.
- `rejectCrossSiteRequests`, registered right after CORS in `server/index.js`,
  answers 403 `Invalid origin` to such POST, PUT, PATCH, and DELETE requests
  in every auth mode. Reads pass (CORS keeps their responses from other
  sites), and so does preview proxy traffic under `/api/preview/proxy/`,
  which carries no PiChamber credentials and belongs to the dev server.
- Without UI auth, the terminal, dictation, server browser, and preview proxy
  WebSocket upgrades refuse cross-site requests with 403. With UI auth they
  keep the stricter rule: an `Origin` is required and must pass
  `isRequestOriginAllowed`.

Browsers send `Sec-Fetch-Site` only to secure origins (HTTPS or localhost),
and authenticated WebSocket upgrades ignore it, so a proxy that rewrites `Host`
must set `X-Forwarded-Host` or the server must have the public URL configured;
the Vite development proxy sets the header, on requests and WebSocket upgrades.
Passkey ceremonies accept the public URL as an origin too, but their relying
party ID still comes from `X-Forwarded-Host` or `Host`, so passkeys behind such
a proxy need one of those to carry the public host. A proxy must
never rewrite `Origin` to the server's own: every page would then pass. DNS rebinding (another name resolving to the
server, so `Origin` and `Host` agree) is not caught.

## Password verifier and local CLI token

A server can be protected without being given the password. `createUiAuth({ passwordVerifier })` takes a verifier from `ui-password-verifier.js` (`scrypt1$<salt>$<hash>$<binding>`, the same scrypt parameters as a plain-text start). A plain-text `password` wins when both are set. A verifier that does not parse throws, and `startup-credentials.js` refuses to start the server, so a relaunch never comes up without UI auth. With a verifier, passkeys use the binding it carries (the CLI computes it under the signing secret, so it matches a plain-text start); without one, or after a global sign-out rotates the secret, the binding is derived from the hash, and passkeys registered under the other binding are dropped.

`createUiAuth({ cliToken })` enables the local CLI token (`local-cli-auth.js`). `authenticateClientRequest` accepts it as `Authorization: Bearer` only when the TCP peer is loopback (or the server's own address connecting to itself), the `Host` header names loopback or that address, and no forwarding header (`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Forwarded-Port`, `X-Real-IP`, `Via`, `CF-Connecting-IP`, `True-Client-IP`, `Tailscale-User-Login`, `Tailscale-Funnel-Request`) is present. Tailscale Serve/Funnel and tunnel connectors reach the server over loopback, so the socket address alone is not enough. This check is defence in depth against a leaked token, not proof that a request started on this machine: a local reverse proxy that rewrites `Host` to loopback and adds no header (nginx `proxy_pass` defaults) passes it. The secrecy of the token (256 random bits in an owner-only file) is what protects the server. The comparison is constant time. Its principal is `client:pichamber-local-cli`; URL tokens minted from it never establish a connection.

`server/index.js` reads both from options or from `PICHAMBER_UI_PASSWORD_VERIFIER` and `PICHAMBER_CLI_TOKEN`, then deletes those variables from `process.env` so terminals and other children do not inherit them. The instance run file that holds them is described in `packages/web/bin/lib/DOCUMENTATION.md`.

## Entrypoints and structure
- `packages/web/server/lib/ui-auth/ui-auth.js`: UI auth controller runtime, cookie/session issuance, rate limiting, auth route handlers, and the auth-owning boundary where authenticated SSE event streams are registered for live revocation.
- `packages/web/server/lib/ui-auth/routes.js`: `createApiGate` (the sign-in check in front of `/api`, which sends tunnel requests to the tunnel session and lets preview credentials through to the preview proxy) and the sign-in, passkey and `/connect` routes.
- `packages/web/server/lib/ui-auth/jwt-secret.js`: reads or creates the signing secret (`PICHAMBER_JWT_SECRET` or the `jwt-secret` file); shared with the CLI.
- `packages/web/server/lib/ui-auth/ui-password-verifier.js`: creates and parses password verifiers and computes the passkey binding.
- `packages/web/server/lib/ui-auth/local-cli-auth.js`: local CLI token creation and its direct-local-request check.
- `packages/web/server/lib/ui-auth/startup-credentials.js`: resolves the password, verifier, and CLI token a server starts with.
- `packages/web/server/lib/ui-auth/ui-passkeys.js`: passkey store and WebAuthn registration/authentication verification helpers.
- `packages/web/server/lib/ui-auth/webauthn-library.js`: loads the WebAuthn library (`@simplewebauthn/server`) for the passkey ceremonies; see WebAuthn library loading below.
- `packages/web/server/lib/client-auth/remote-clients.js`: trusted-device client token storage, bearer authentication, last-used tracking, and revocation.
- `packages/web/server/lib/client-auth/pairing.js`: short-lived Pairing v2 sessions and one-time secret redemption into trusted-device client tokens.

## Public exports (ui-auth.js)
- `createUiAuth({ password, passwordVerifier, cliToken, sessionTtlMs, getPublicUrl, clientAuthController, liveRevocation })`: creates UI auth controller with methods:
  - `enabled`
  - `requireAuth(req, res, next)` — also registers authenticated `/api/pi/events` GET requests under their verified principal with `liveRevocation`
  - `requireSessionAuth(req, res, next)`
  - `resolveAuthContext(req, res, { allowUrlToken })`
  - `handleSessionStatus(req, res)`
  - `handleSessionCreate(req, res)`
  - `handleUrlAuthToken(req, res)` — mints 60-second establishment tokens
  - `handlePasskeyStatus(req, res)`
  - `handlePasskeyRegistrationOptions(req, res)`
  - `handlePasskeyRegistrationVerify(req, res)`
  - `handlePasskeyAuthenticationOptions(req, res)`
  - `handlePasskeyAuthenticationVerify(req, res)`
  - `handlePasskeyList(req, res)`
  - `handlePasskeyRevoke(req, res)`
  - `handleResetAuth(req, res)` — global sign-out: rotates the signing secret AND closes all tracked live connections; 400 without side effects while `PICHAMBER_JWT_SECRET` is set
  - `ensureSessionToken(req, res)`
  - `dispose()`

## Login rate limiting (dual-bucket)

Password (`handleSessionCreate`) and passkey (`handlePasskeyAuthenticationVerify`)
login attempts share one limiter with two buckets per attempt:

- Per-client bucket keyed by `X-Forwarded-For` first (falls back to `req.ip`):
  10 attempts per 5 minutes (env-overridable via
  `PICHAMBER_RATE_LIMIT_MAX_ATTEMPTS`), then a 15-minute lockout. Preserves
  per-device budgets behind legitimate proxies.
- Socket bucket keyed by `req.socket.remoteAddress` (never `req.ip`, which
  Express rewrites from XFF under `trust proxy`): 5x the per-client limit in
  the same window, same lockout.

An attempt is refused (429) if EITHER bucket is exhausted. The socket
address is the unspoofable peer of the TCP connection: Tailscale
Serve/Funnel forwards from loopback while passing attacker-supplied XFF
through, so XFF alone would let a public attacker rotate headers for a
fresh bucket per guess. The socket bucket bounds total guesses per socket
while `trust proxy` stays enabled for real deployments. A successful
login clears only the requester's per-client bucket, never the shared
socket bucket (which decays via window/lockout expiry only); otherwise
any legitimate login would wipe an attacker's accumulated guesses and
defeat the socket bound.

Accepted trade-off: because Serve/Funnel share the loopback socket, an
attacker exhausting the socket bucket over Funnel locks out every
Tailscale/loopback login for the lockout window (15 min) — bounded
guessing is preferred over unlimited guessing. The per-client bucket keeps
separate tailnet devices' normal budgets while the socket bucket is not
exhausted.

## Public exports (ui-passkeys.js)
- `createUiPasskeys({ passwordBinding, getPublicUrl, storeFile, loadLibrary })`: creates passkey runtime with methods. A store that cannot be read is an error (500), never an empty list; only `clearAllPasskeys()` replaces it:
  - `getStatus(req)`
  - `listPasskeys(req)`
  - `revokePasskey(req, passkeyId)`
  - `clearAllPasskeys()`
  - `beginRegistration(req, { label })`
  - `finishRegistration(payload)`
  - `beginAuthentication(req)`
  - `finishAuthentication(payload)`
  - `dispose()`

`loadLibrary` defaults to `loadWebAuthnLibrary`; tests pass their own.

## WebAuthn library loading

The `@peculiar/asn1-*` packages under `@simplewebauthn/server` keep a registry
per copy of `@peculiar/asn1-schema`. A package manager can leave several copies
on disk (Bun global installs with an older global lockfile, issue #290), and
the library then throws while it loads. Two rules keep that out of the server:

- **Bundled library.** `packages/web` `build` runs `build:webauthn`
  (`scripts/bundle-webauthn.mjs`), which bundles the library and everything it
  imports from this repository's lockfile into
  `server/vendor/simplewebauthn-server.js`: one copy of each package, no
  package imports. Beside it goes `simplewebauthn-server.LICENSES.txt` with
  each bundled package's licence. The script fails if the output still
  imports a package or a bundled package has no licence file. The first line
  of the bundle names the library version it was built from. Both files are
  gitignored and kept out of the Docker build context; the npm tarball, the
  Docker image, and the desktop app ship them, and the release workflow and
  the Dockerfile refuse to continue without them.
- **Loaded on first use.** `webauthn-library.js` loads the bundle on the first
  passkey ceremony, never at startup. It falls back to the
  `@simplewebauthn/server` dependency when there is no bundle (a source
  checkout that has not built) or when the bundle names a different version
  than `package.json` pins (a checkout that bumped the library after its last
  build; this logs a warning naming `bun run build:webauthn`). The pin must
  stay exact, which `webauthn-bundle.test.js` checks: with a range, published
  installs would always skip the bundle. If loading fails, the error is
  logged once with its stack, kept until restart, and every ceremony answers
  503 `Passkeys are unavailable on this server. Sign in with the password
  instead.` Status, list, revoke, and password sign-in keep working.

`webauthn-bundle.test.js` builds the bundle and runs passkey setup and sign-in
against both the bundle and the dependency with a software authenticator.
