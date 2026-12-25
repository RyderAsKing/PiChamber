# Remote Access Settings Documentation

## Ownership

- `RemoteAccessPage.tsx`: page assembly — Ways to connect (LAN + Tailscale),
  Devices with access, Security (desktop password or web password state),
  passkeys, and the Add-a-device dialog.
- `LocalNetworkRouteRow.tsx`: desktop LAN toggle (local origin) or web
  read-only LAN status from pairing transports. When the server reports
  `inContainer` (Docker lists no interface address), it says Not detected
  and points to `PICHAMBER_PUBLIC_URL` instead of `--lan`, or Not used once a
  public URL is set; the Add a device callout does the same.
- `PublicUrlRouteRow.tsx`: read-only Public address row, shown only while
  the server reports a configured `publicUrl` (any runtime).
- `usePairingTransportsState.ts`: the page's single read of pairing
  transports, shared by the Local network and Public address rows. It
  clears to loading when `clientAuth` changes and to no transports on a
  failed fetch, so another server's address never shows.
- `TailscaleRouteRow.tsx` + `tailscaleViewModel.ts` +
  `useTailscaleAccessState.ts`: Tailscale Off/Private/Public row.
- `DevicesSection.tsx` + `useRemoteDevicesState.ts`: paired devices and
  pending pairings.
- `AddDeviceDialog.tsx` + `useAddDeviceState.ts` + `addDeviceViewModel.ts`:
  one pairing session covering every available route.
- `DesktopLanAccessSettings.tsx` + `useDesktopLanAccessState.ts`: desktop LAN
  toggle (Ways to connect) and desktop UI password (Security), one draft.
- `@/lib/tailscale.ts`: `runtimeFetch` client for
  `/api/pichamber/tailscale/*` (all runtimes, no cached base URL).

## State hooks

- `useTailscaleAccessState`: reads the status on opening, then every 2 s while
  Tailscale is starting or waits for approval, otherwise every 15 s; paused
  while hidden or saving. Only the newest request may change what is shown, so
  a slow read cannot undo a change made after it. A read that fails keeps the
  last status, or reports `loadError` when there is none.
- `useAddDeviceState`: one `step` (`creating`, `unreachable`, `failed`, `code`,
  or null while closed). A code that is replaced or closed is canceled on the
  server, also when it arrives after the dialog closed. The dialog closes by
  itself only when a client with this `pairingId` appears: the server drops an
  expired pairing from its pending list, so a missing entry says nothing.
- `useRemoteDevicesState`: paired and pending lists with silent reload.
- `useDesktopLanAccessState`: desktop LAN and password draft with one
  save-and-restart flow.

## View models

- `presentTailscaleStatus(status)`: status → pill, tone, headline, and `missing`
  (what this computer lacks). `installed`, `running`, and `loggedIn` are read
  ahead of `state`, which stays `off` on a computer without Tailscale.
- `isTailscaleModeAllowed(status, mode)`: the server's `authGate` per mode; a
  server that sends none allows both.
- `addDeviceViewModel`: `isReachable(transports)`, the names of the routes a
  code carries (`getIncludedRoutes`), and the countdown for eyes and for a
  screen reader, which hears it once a minute.

## Invariants

- No QR code without a reachable route: a server only reachable from its own
  computer shows what to set up instead.
- Public needs confirmation every time it is switched on from Off or Private.
- A failed read is not Off: it shows Unknown with Try again, or keeps what it
  showed.
- Changes give feedback: Saving… while in flight, then the server's status or
  its error with the code.
- The server enforces the password rule (`checkTailscaleAuthGate` in
  `packages/web/server/lib/tailscale/`); the page only disables what it refuses.
