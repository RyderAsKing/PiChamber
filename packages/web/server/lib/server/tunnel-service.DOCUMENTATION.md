# Cloudflare Tunnel Service

PiChamber can manage a Cloudflare Tunnel that lets a browser or mobile client reach a private PiChamber server without opening inbound ports. The server dials outbound to Cloudflare with `cloudflared`; the public hostname then proxies to the local PiChamber HTTP endpoint.

## Modes

- **Managed Remote** (`managed-remote`): persistent hostname backed by a Cloudflare Tunnel token. Requires `token` (from `cloudflared tunnel create` / dashboard) and `hostname` (e.g. `pichamber.example.com`). Uses `cloudflared tunnel run --token-file ...`; that file is temporary, `0600`, and removed when the tunnel ends.
- **Managed Local** (`managed-local`): uses a local `config.yml` (`~/.cloudflared/config.yml` by default) whose `ingress` hostname is proxied. Uses `cloudflared tunnel --config <path> run`.

Ephemeral quick tunnels (`*.trycloudflare.com`) were removed: their URL changed on every restart, which broke saved device connections. For private remote access use `pichamber pair --tailscale [--public]`; for your own domain use `managed-remote`. A stored `quick` mode (or a missing mode) is rejected by `start` instead of launching a tunnel, so older persisted state can never resurrect one.

## Server component

`createTunnelService({ getPort, tunnelAuthController })` owns the tunnel child process and its public URL. It checks `cloudflared` availability via `checkCloudflaredAvailable` (plus `getTunnelDependencyInstallInfo` for the install command), and validates mode inputs before touching the binary. No response holds a tunnel token.

- `GET /api/pichamber/tunnel/check` – availability + install help
- `GET /api/pichamber/tunnel/status` – active, url, mode, provider, connect-link presence and expiry, sessions, localPort
- `POST /api/pichamber/tunnel/start` – body `{ mode, token, hostname, configPath, connectTtlMs, sessionTtlMs }`. `mode` is required (`managed-remote` or `managed-local`); `quick` is rejected with code `quick_tunnel_removed` (HTTP 410) and a missing mode with `validation_error` (HTTP 422).
- `POST /api/pichamber/tunnel/stop` – stops the child, clears `tunnelAuthController`, and returns how many links and sessions that ended

One tunnel runs at a time. Starts are taken one after the other, and the running tunnel goes only once the new one is up, so a start that fails leaves it as it was. Only when `cloudflared` reports that its port is taken (a config with a fixed `metrics` address) does the old one end first. Stop also ends a start that is under way or waiting. When `cloudflared` exits by itself, the tunnel counts as stopped.

`pichamber tunnel doctor` uses `check`; whether a mode has what it needs is worked out in the CLI, which owns the profiles.

All routes are behind `uiAuthController.requireAuth`, so a bearer client or UI session is required; anonymous callers get `401`.

The service sets `tunnelAuthController.setActiveTunnel` and issues a one-time bootstrap token (`/connect?t=...`) when the tunnel becomes active. Stopping clears it. The bootstrap token is `HttpOnly`, short-lived (30 min unless `connectTtlMs` says otherwise), and revoked when the tunnel is replaced or stopped.

Remote traffic is still authenticated by `tunnelAuthController` and `uiAuthController`; the tunnel only provides reachability, not authorization. `isSecureRequest` (X-Forwarded-Proto) and `isRequestOriginAllowed` continue to enforce origin and WebSocket upgrade checks even when traffic arrives via the tunnel.

## Secret handling

- The server never stores a tunnel token: each `start` carries it. Saved tokens live in the CLI's tunnel profiles (`0600`). Releases up to 1.1.4 also wrote `<dataDir>/cloudflare-tunnel-token.json`; nothing reads that file.
- `cloudflared` stdout/stderr is drained but not logged with token material.

## Systemd on Linux remote servers

The tunnel child is normally supervised by the PiChamber server process (shutting the server down stops it, and `stop` sends `SIGINT`). On a Linux remote server the same `cloudflared` can be run as a managed systemd service if the operator prefers:

```
# /etc/systemd/system/pichamber-cloudflared.service
[Unit]
Description=PiChamber Cloudflare Tunnel
After=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/cloudflared tunnel run --token-file /var/lib/pichamber/cloudflare-tunnel-token
Restart=always

[Install]
WantedBy=multi-user.target
```

The PiChamber `pichamber.service` itself already supports both user (`~/.config/systemd/user/pichamber.service`, `systemctl --user`) and system (`/etc/systemd/system/pichamber.service`, `systemctl`) scopes; the tunnel service follows the same scope so a root VPS gets a system unit that works immediately after install without `loginctl enable-linger`.

## Upgrade considerations

`pichamber update` detects the owning package manager, upgrades the global package, and restarts the relevant systemd service (`systemctl --user restart pichamber.service` or `systemctl restart pichamber.service` when running as root). The tunnel profiles and PiChamber `pi/settings.json` sidecar are preserved across upgrades because they live under `PICHAMBER_DATA_DIR` (or `~/.pichamber`), not in the package directory. A Docker deployment is not upgraded in-place; pull a newer image and recreate the container (`docker compose pull` then `docker compose up -d`) so volume-mounted config and tunnel tokens survive.

## Testing

- `tunnel-service.test.js` covers validation, and start, replace and stop against a stand-in `cloudflared`.
- Integration smoke against a real `cloudflared` binary is manual: install `cloudflared`, run `pichamber serve`, `curl /api/pichamber/tunnel/check`, start a managed-remote tunnel, verify `status.url` appears and requests through the tunnel still require `Authorization`.

## Cloudflare credentials

PiChamber uses a manual Cloudflare tunnel token for `managed-remote` mode and
an existing `cloudflared` config for `managed-local` mode. It does not ask for a
Cloudflare account password and does not create tunnels through a Cloudflare
API-token wizard. Secrets are stored with `0600` and never returned in API
responses.
