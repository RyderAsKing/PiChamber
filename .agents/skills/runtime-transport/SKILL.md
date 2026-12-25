---
name: runtime-transport
description: Use when adding or changing PiChamber WebSocket, SSE, streaming, or realtime endpoints, shared UI sockets, or runtime transport internals (runtime-fetch, runtime-socket, runtime-url, runtime-auth, runtime-switch).
license: MIT
compatibility: pichamber
---

## Overview

The UI talks to one server at a time, its runtime: the page's own origin in a browser, a LAN, Tailscale, or public address in the desktop and phone apps. A feature reaches it only through `runtimeFetch` and `openRuntimeWebSocket`. A `fetch` or `WebSocket` of its own works in a browser and fails in the apps, whose pages come from another origin.

HTTP and SSE over `runtimeFetch` carry the client's bearer token in a header. **A WebSocket or `EventSource` cannot send headers**: it signs in with a short-lived URL token (`oc_url_token`) that is minted first and goes in the query. A cookie hides a missing token in a browser, so a new socket can pass there and be refused on a phone.

## Adding or changing a WebSocket endpoint

1. Open it with `openRuntimeWebSocket` (`packages/ui/src/lib/runtime-socket.ts`).
2. Add the path to `isUrlAuthWebSocketPath` in `packages/web/server/lib/ui-auth/ui-auth.js`; otherwise its URL token is refused with 401.
3. Await `refreshRuntimeUrlAuthToken()`, then build the URL with the resolver's `websocket(...)`, which appends the token.
4. Serve it with `packages/web/server/lib/security/authenticated-websocket.js`, which checks sign-in and origin and closes the socket when its credential is revoked.
5. Never build a runtime URL from `window.location.origin`: in the iOS WebView it is `"null"` or empty.

## Runtime switches

- `runtime-switch` changes the server and tells its subscribers; `runtime-url` builds addresses, `runtime-auth` holds the credentials and mints URL tokens, and `runtime-fetch` adds them to the server's own requests only. A token must never reach another server, and an answer of the old server must never reach the new one's state.
- The same runtime key with another address is the same server: keep its state and only reconnect.
- A loopback peer is not proof of a local caller. Tailscale, tunnels, and reverse proxies all connect over loopback.

## Reconnect pacing

For indefinite SSE/WebSocket reconnect loops:

- Use exponential backoff based on consecutive failures, not a constant short delay.
- Use the long backoff cap while `navigator.onLine` is false or `document.visibilityState` is hidden.
- Treat permanent 4xx responses as long-backoff failures; keep 408 and 429 retryable.
- Make waits interruptible by `online`, visibility becoming visible, and the pipeline abort signal.
- Reset failure state only after a genuinely healthy connection.

Blind short retries on hidden, offline, unauthorized, or stale-path clients waste battery and flood server logs.

## Testing

Exercise the real sign-in and origin gates, with a bearer client rather than a cookie. A test whose stub server accepts any upgrade passes while the real server refuses it. `packages/web/server/lib/client-auth/live-revocation.test.js` shows how.
