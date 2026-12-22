# Servers

The saved-server list, the same on desktop and on phones.

- `lib/servers/serverViewModel.ts`: `ServerListItem`, one row for every
  surface. Each runtime turns its own record into one with `serverListItem`:
  a route per kind of address (told from the hostname), the relay as a route
  without an address (`relay://` never reaches the page), and the route in
  use. Addresses and labels must be safe to show by then: the desktop hook
  removes credentials with `redactSensitiveUrl`.
- `ServerRow` / `ServerList`: draw items. Only the actions passed in are
  offered. This computer cannot be edited or removed; a server known only by
  its relay has no address to edit and is paired again instead.
  `layout="touch"` has 44px targets and larger text.
- `AddServerDialog`: a pairing link, a QR code (phones), or an address. It
  only collects; the caller saves.
- `serverHeaderDrafts.ts`: extra request headers while they are typed.
  `Authorization` is reserved for the connection token.

## Desktop

`useDesktopServers` serves the Servers page and the switcher.

- `lib/desktopHosts.ts` reads and writes the saved list. Change it only with
  `updateDesktopHosts`, which applies the change to a fresh read: other
  windows, the main process (which records server identities), and the address
  refresh write the same list.
- `lib/desktopHostConnection.ts` asks a server how it is (direct address
  first, then its relay) and moves the window to it. The main process checks
  the server's identity before it sends the token. Over the relay it asks the
  server for its current addresses after 5 s and takes one that answers.
- `lib/desktopHostPairing.ts` redeems a pairing link and finds the row it
  belongs to. A different server at a known address keeps its own row.
- `lib/desktopRelayRestore.ts` reconnects a window at start.
- Servers are asked when a list opens, never on a timer; one question per
  server at a time (`shareInFlight`). The last answers stay on screen
  meanwhile. Switching trusts an answer that is there.

## Phones

`apps/mobile/useMobileServers.ts` serves the connect screen, the quick-access
sheet, and the Servers settings page. Phones never ask a server how it is
until it is tapped, because a relay tunnel per row costs battery, so other
rows are `unknown`. Phones have no default server, no new window, and no extra
headers.
