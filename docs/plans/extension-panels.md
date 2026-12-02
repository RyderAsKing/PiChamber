# Extension customization: panels, tool views, sidebar

Local spec. Not published as an issue. Drafted 2026-11-22, then reviewed by
Fable (`extension-customization-review.md`, which has the reasoning behind
each call). The owner accepted every recommendation on 2026-11-22 and asked
that a user can rebuild Sub-agents themselves. Mockups:
`.screenshots/mockups/` (`mock.html`, one frame per `#hash`).

## Goal

A user's own Pi extension can give PiChamber what the bundled Sub-agents
plugin has, with public calls only:

| Sub-agents has | Public call | Phase |
|---|---|---|
| A composer switch | `pichamber.control` | shipped |
| Live run cards in the chat | Tool view: `details.pichamber.view` (blocks or a page) on the tool's result and partial updates | 1 |
| The Agents rail panel, list then detail | `pichamber.panel` | 1 |
| "Open in panel" from the chat | `details.pichamber.open: { panel, item? }`, card action `open` | 1 |
| A session-row mark while it works | `pichamber.mark` | 2 |
| Row-menu actions | Manifest `contributes.actions` | 2 |

Sub-agents moves onto the same rail path (`NativePluginUi.panels`), so the
built-in has no special case.

## Decisions (accepted)

1. Blocks first. HTML panels later (phase 3). The `body` shape is fixed now;
   `body.html` is rejected with a `TypeError` until the frame ships.
   Changed 2026-11-22 by the owner ("let them build whatever they want to
   show in chat"): pages ship in phase 1 for tool views and panels, see
   "Own pages" below.
2. Panels show on the rail with Hide. At most 4 extension rail items; the
   rest are listed in the Extensions panel. A warning on a hidden panel puts
   its dot on the Extensions item.
3. No browser memory of panels. A package may declare rail placeholders in
   its manifest (`contributes.panels`); a single-file extension's panel shows
   when it reports.
4. No frame-to-extension messages in v1. Commands with arguments.
   Changed 2026-11-22: a page may `run(command, args)` and `open(panel,
   item)`, each only right after a click in it; `run` is a card button's
   command call.
5. Panel ids are per session (the daemon cannot tell which extension called;
   `ctx.ui[PICHAMBER_API]` is one object per session). Authors prefix ids.
6. Marks are stored on the server with a `ttl` and show their age.
7. Row-menu actions are allowed, grouped under the package name at the bottom.
8. Sidebar sections later (phase 3); extension-defined sidebar views never.
9. Agent-written extensions (`/new-extension`) need an Install press.
10. Sidebar (phase 2) before HTML panels (phase 3). Superseded: pages shipped
    in phase 1 (decision 1).

## Shared block vocabulary

Cards, panels and tool views draw the same blocks. A block is
`{ component, props }`; card blocks keep their shapes:

| component | props |
|---|---|
| `markdown` | `{ body }` |
| `kv` | `{ rows: [{ label, value, tone? }] }` |
| `list` | `{ items: [{ label, value, tone? }] }` |
| `table` | `{ columns, rows }` |
| `progress` | `{ label?, value, max? }` |
| `badges` | `{ items: [{ label, tone? }] }` |
| `code` | `{ language?, code }` |
| `section` (new) | `{ title, count?, collapsed?, blocks }` |
| `items` (new) | `{ layout?: 'list' \| 'cards', items: Item[] }` |
| `actions` (new) | `{ actions: Action[] }` |

```ts
type Item = {
  id: string;                 // [a-z0-9][a-z0-9._-]{0,63}
  title: string;              // 80
  description?: string;       // 200
  meta?: string;              // 40, right side
  status?: { label: string; tone?: Tone };  // 24
  progress?: number;          // 0..1, a thin bar
  step?: string;              // 120, mono line (current tool)
  detail?: Block[];           // what the row opens (list then detail)
};
type Action =                  // card actions plus `open`
  | { label; command; args?; variant?; confirm?; promptForArgs? }
  | { label; open: { panel: string; item?: string }; variant? };
```

Limits: 200 blocks and 500 items per body counted through
`section`/`detail`, nesting depth 4, 200 items per `items` block, 8 actions
per `actions` block, 256 KB
serialized per panel. A browser that does not know a component draws a
one-line "Needs a newer PiChamber" row in its place.

## `pichamber.panel` (phase 1)

```ts
pichamber.panel(ctx, {
  id: 'crew',                 // same pattern as control ids, per session
  title: 'Crew',              // 40, required when the panel is new
  icon?: 'robot-2',           // a name icons.ts knows; else none in lists, puzzle on the rail
  badge?: '2 working',        // 24, header and lists
  count?: 2,                  // 0..999, on the rail item
  attention?: 'warning' | 'error',  // a dot on the rail item
  body?: { blocks: Block[] }, // { html, data } reserved, rejected for now
});
pichamber.panel(ctx, { id: 'crew', count: 0 });      // merge: given top-level fields replace
pichamber.panel(ctx, { id: 'crew', remove: true });
```

Daemon (`session-daemon/extension-panels.js`, beside `extension-controls.js`):

- Per-session state, latest wins per id, top-level merge. At most 8 panels
  per session; a 9th new id rejects.
- Coalesced per panel, 100 ms trailing; a remove is published at once.
  Built differently: calls are metered at 10 a second with bursts of 60,
  and a call over the meter is held and merged, not rejected, so the last
  state always lands (the review's 600-a-minute rejection could leave a
  panel on stale state). An unchanged panel is not republished; an update
  that keeps the body is sent without it (`keepBody`). A stale panel gives
  up its place to a new one at the limit of 8.
- Event `extension.panel`: `{ panel }` or `{ id, removed: true }` (the
  `extension.control` shape). Snapshot field `extensionPanels: Panel[]`,
  always sent (an empty list is authoritative).
- Live only, never written to the session file. Session end drops them and
  publishes removals. A runtime recreation keeps them for 3 seconds after the
  new runtime's `session_start`; any not declared again by then are removed.
- Draft sessions carry panels like controls; adoption keeps them.
- `routes.js` re-checks every frame with the daemon's own parser.

## Tool views (phase 1)

A tool's result `details` (and partial `onUpdate` details) may carry:

```ts
details.pichamber = {
  view: { title?: string; meta?: string; blocks: Block[] }, // same limits, 64 KB
  open?: { panel: string; item?: string },  // "Open in panel" target
};
```

Built: `open` is the one link shape (card and panel actions use it, and
marks will), since saved tool details must be read for good. The 64 KB and
500-item limits are checked in the browser, the only parser that sees tool
views; an invalid view falls back to the call's usual rendering. `open`
without a `view` draws nothing. Links show only while the session has the
panel.

`TurnPluginArtifacts` draws the view between the turn's activity and its
reply, for any tool a native plugin does not claim, live while the call runs
and from saved details after a reload. With `panel`, the header gets "Open in
panel" (desktop) and a sheet on phones. No daemon change: details are the
tool's own and already saved by Pi.

## Rail (phase 1)

- One generic mode, `extension-panel`, with the panel id in the tab's
  `targetPath` (`dedupeKey` `extension-panel:<id>`). Rail ids are
  `ext:<id>`; native plugin panels are `plugin:<pluginId>/<id>`.
- Extension items follow the built-ins after a divider and take the next
  digits. Saved rail order keeps unknown ids, so an item keeps its place while
  its session is stopped.
- Hide from rail: an item's context menu. Stored with the rail order for now
  (phase 2 moves it to the server's `extension-ui.json`).
- Built differently: tabs are per folder and panels per session, so a tab
  can name a panel the open session does not have; it says "Not running in
  this session" with Close, and draws nothing before the session is loaded.
  A card's `open` button whose panel is absent says "Panel not running".
- The Extensions surface lists every panel of the session plus its widgets.
  Built: it is on the rail when there are widgets or a panel that is not on
  the rail (hidden or over the limit), so it does not repeat what the rail
  already shows.
- Built: native and extension panels share one saved order (either can be
  dragged above the other); a tool view wins over a native plugin's
  artifact for the same call.
- Built: Hide works on native panels too, and hiding closes the panel's
  tabs (an open tab keeps its rail item).
- Phones (Capacitor and any phone-width web client): there is no rail, so
  panels open as a sheet from a tool view or a card's `open` action only,
  and `attention` is not visible. The Panels row in the composer sheet is
  not built yet; build it before phase 2's marks.
- Not built: manifest `contributes.panels` and the waiting state for a
  panel its session has not declared yet; moved to phase 2.
- Not built: virtualized item lists past 50 rows (the 500-item cap bounds
  the cost for now).

## Own pages (phase 1, added 2026-11-22)

The owner asked that an extension can draw anything, not only cards. A tool
view (`view: { title?, meta?, html, data? }`) or a panel (`body: { html,
data? }`) may be the extension's own page instead of blocks:

- Drawn in the Visuals sandbox (two nested frames, `allow-scripts` only,
  CSP with network always off), with the theme as `--pc-*` variables.
- `window.pichamber` in the page: `data`/`onData`, `item`/`onItem`,
  `run(command, args?)` (a promise), `open(panel, item?)`.
- HTML loads once; data goes in by message. Panels take `body: { data }`
  alone to update; the daemon then sends `keepHtml` events with the data
  only. Tool views send the same `html` with each partial update.
- Limits: a tool view page 256 KB with its data; a panel 256 KB in all.
- Blocks stay the simple path. Items gained `icon` (name or `{ provider }`),
  `number`, and `status.state` (done, failed, working, waiting, stopped)
  so blocks match Sub-agents' cards.

## Phase 2: sidebar

`pichamber.mark(ctx, { id, scope?: 'session' | 'project', text, tone, detail?, open?, ttl? })`,
stored by the server in `<dataDir>/pi/extension-marks.json`
(`extension-marks-store.js`, the `session-shelf-store.js` pattern), read
with `GET /api/pi/extensions/marks` and refreshed on a payload-free
`marks.changed { rev }`. At most 2 marks per row, toned text on card rows, a
dot on tree rows. Project marks are a dot on the folder header. Manifest
`contributes.actions` for session-row, project-row, sidebar header and
palette, each running a command (in the session, or in a draft session for a
project). `extension-ui.json` holds what the user hid. See the review,
sections 3.2 to 3.7.

From the phase 1 review: first build the phone Panels row; lift
`ExtensionPanelOpenerProvider` from each tool view to the session, since a
mark's `open` needs it outside the transcript; marks use the same
`open: { panel, item? }` shape.

## Phase 3 and later

`/new-extension`
with the on-demand guide, `pichamber extension check`, the install link,
sidebar sections, third-party settings fields, `engines.pichamber`,
`pichamber.supports`. Phase 4: composer `@` rows and attach entries.

## Runtimes

| Runtime | Phase 1 |
|---|---|
| Web, Electron | Rail items, panels, tool views |
| Hosted mobile, narrow web | Responsive rail path; tool views |
| Capacitor | Tool views; panels as a sheet |
