# Notifications

## Ownership

This module owns server-side session notifications: local OS notifications
(desktop shell) and optional self-hosted outbound webhooks (`generic` JSON
`POST`, `ntfy`, and `Gotify`). It still uses no browser push subscriptions,
no APNs tokens, and no hosted relay.

`pi-notification-watcher.js` maintains one server-owned subscription per live
Pi session daemon in the daemon pool (`../pi/session-daemon/daemon-pool.js`).
It subscribes to daemons registered later, closes the subscription of a
daemon that is removed, and starts over with a fresh cursor when a key's
runtime is replaced. Raw daemon frames are projected through
`projectEventFrame` (`../pi/public-events.js`) so the watcher follows the same
event contract as browser event streams. One tracker sees every daemon's
events; session ids are unique across daemons because a session is leased to
one daemon at a time.

A live `busy` or `retry` lifecycle, or an assistant start, opens a turn. The
first terminal `idle` emits a completion notification and the first
`session.error` or terminal `error` emits an error notification. Duplicate
terminal boundaries do nothing. Bootstrap snapshots seed activity but never
notify for old settled work. User interruption settles without notifying.
Draft sessions (`draft: true`) are ignored.

Alerts name the session. Events only tell of names given while the watcher is
subscribed, so for any other session it reads the title from the daemon's
`sessions.list` when an alert that shows it goes out (desktop, or a webhook
with `includeSessionDetails`). Desktop lookups overlap, so turns that end
together stay within the few seconds in which Electron matches the server's
alert with a window's. After 2 s, or on failure, the alert goes out
without a title.

`session.input` (`{ pending: { count, kind, since } }`) emits an `input_needed`
alert (`input` or `approval`) to the **webhook sink only** — never to the
desktop `notify` callback, because open desktop/web clients already surface
input-needed notifications locally. Each wait is identified by exact `since`
value (so a distinct new wait still alerts even after a backward clock step);
the watcher persists the latest alerted `since` per session in
`<dataDir>/notifications/webhook-state.json` (`0600`, bounded to the 500 most
recently updated sessions) so count updates, daemon reconnects, and full server
restarts never send duplicate alerts for the same wait. When attaching a daemon
with webhooks wired, and when the webhook settings are saved, the watcher also
queries `sessions.pendingInput` so already-waiting sessions alert promptly
while preserving dedupe for previously alerted waits. Nothing waits for that
answer, and it is ignored for a session a live event has told of since. Deleting a session clears its tracked entry.

## Independent local and webhook queues

Desktop and webhook deliveries run on separate chains (`desktopChain` and
`webhookChain`, the latter bounded to 64 pending alerts) with independent
configuration stores (`uiSettingsStore` vs `webhookConfigStore`) and separate
per-event toggles (`completion`, `error`, `inputNeeded`). Neither queue can
block, time out, or disable the other, and webhook delivery never depends on
`nativeNotificationsEnabled` or browser notification permission.

- **Local desktop delivery:** `startWebUiServer` supplies `notify`
  (`options.onDesktopNotification`) only in Electron, where it shows the OS
  notification (`maybeShowNativeNotification`). It reads `/api/pi/ui-settings`
  (`nativeNotificationsEnabled`, `notifyOnCompletion`, `notifyOnError`,
  `notificationMode`).
- **Dynamic watcher lifecycle:** `startWebUiServer` always creates the watcher,
  but on web/CLI/Docker servers (no `notify` callback) it opens **zero** daemon
  subscriptions while webhooks are disabled. Enabling or disabling webhooks via
  `PUT /api/notifications/webhook` calls `watcher.reconcile()`, which
  dynamically starts or suspends daemon subscriptions without restarting the
  server.

## Webhook storage, routes, and delivery

- **Storage (`webhook-config-store.js`):**
  - Config lives at `<dataDir>/notifications/webhook.json` (`0600` atomic
    writes under a cross-process lock). Retired `<dataDir>/notifications.json`
    is never read or migrated.
  - Validates `preset` (`generic` | `ntfy` | `gotify`), `http:`/`https:` URL
    with no control characters or embedded credentials, required URL when
    `enabled: true`, printable-ASCII `authToken`, and boolean event/privacy
    flags. Partial writes preserve the saved `authToken` unless
    `clearAuthToken: true` is sent. Public responses omit `authToken` and
    expose `authTokenConfigured` instead.
  - Dedupe state lives at `<dataDir>/notifications/webhook-state.json`
    (`0600`); a missing or corrupt dedupe file degrades to an empty map so
    alerts still deliver.
- **Routes (`webhook-routes.js`):** Mounted under `/api` (protected by
  `requireApiAuth` and cross-site request checks):
  - `GET /api/notifications/webhook` — redacted config + `publicUrlConfigured`
  - `PUT /api/notifications/webhook` — validates, saves, calls `reconcile()`,
    and returns redacted config
  - `POST /api/notifications/webhook/test` — ignores request body and sends a
    test alert using **only** the saved config (`400` if no URL is saved, `502`
    on delivery failure)
- **Delivery (`webhook-delivery.js`):**
  - **Privacy default:** `includeSessionDetails` defaults to `false` (session
    title and directory are omitted unless opted in). An unnamed session's
    title is the start of its first prompt. Other prompts, assistant
    output, tool I/O, provider credentials, and error details are never sent.
  - **Session links:** Full `${publicUrl}/?session=<id>` links (`Click` for
    `ntfy`, `extras['client::notification'].click.url` for `gotify`, `url` for
    `generic`) are included **only** when `PICHAMBER_PUBLIC_URL` is configured;
    relative links are never sent.
  - **Presets:** `generic` sends JSON `POST` (`Authorization: Bearer`), `ntfy`
    sends UTF-8 `text/plain` with ASCII `Title`/`Priority`/`Tags`/`Click`
    headers (`Authorization: Bearer`), and `gotify` sends JSON to the URL
    (auto-appending `/message` for bare origins) with `X-Gotify-Key`.
  - **Redirects & timeouts:** Single bounded overall timeout (5 s default),
    `redirect: 'manual'`, up to 3 `307`/`308` POST-preserving redirects,
    refuses `301`/`302`/`303`, refuses HTTPS→HTTP downgrades, non-HTTP schemes,
    and embedded redirect credentials, and strips `Authorization` /
    `X-Gotify-Key` on cross-origin redirects. Response bodies are drained and
    error messages never echo tokens or upstream bodies.

## Retired push surface

The push-only routes (`GET /api/push/vapid-public-key`, `POST`/`DELETE
/api/push/subscribe`, `POST`/`DELETE /api/push/apns-token`, `POST
/api/push/visibility`) and the push delivery runtime (VAPID keys, browser
subscriptions, native tokens, relay signing, `PICHAMBER_PUSH_RELAY_URL`,
`PICHAMBER_PUSH_RELAY_DISABLED`) were removed. Existing
`<dataDir>/notifications.json` files are simply no longer read; they are left
in place and no migration runs.

## Failure behavior

The watcher reconnects each daemon with that daemon's own sequence and
stream epoch, so replayed terminal events remain deduplicated by the
active-turn state and replayed `session.input` events remain deduplicated by
the persisted `since` map. `input_needed` alerts are **at-most-once**: the
dedupe marker is persisted before sending so a failed or timed-out delivery
consumes that wait and is logged without automatic retry. A daemon that fails
retries alone; the others keep delivering. Callback and webhook failures or
timeouts are caught and logged without blocking the other delivery queue or
crashing the watcher. During `stop()`, unstarted queued webhook alerts are
discarded and any in-flight webhook request is aborted so server shutdown is
never delayed by an unresponsive endpoint.
