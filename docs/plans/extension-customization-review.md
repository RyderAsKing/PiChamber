# Extension customization: review of the panels plan, and what comes after

Local review, written 2026-11-22. It reviews `extension-panels.md` (not
edited here) and extends it to the sidebar and the other places an extension
could add to. OpenChamber was read at 2.7.2 (`d1f6410`).

Short version:

- The panels plan is sound and should ship close to as written. It has one
  real flaw (it assumes the daemon knows which extension made a call) and a
  few numbers I would change.
- Panels are live state of one running session. The sidebar mostly shows
  sessions that are not running, so the sidebar cannot be built the same
  way. It needs two more sources: the package manifest, and a small store on
  the server. Those three sources are the whole architecture.
- From OpenChamber, take the authoring flow and the "host draws it from
  data" rule. Leave the permission system, the service processes, and frames
  as the default.

## 1. The four open questions

### Q1. HTML in the first release?

Agree: blocks first, HTML second.

Blocks are the only body that works unchanged on a phone, in a sheet, and at
a 280 px panel width, and they are what the sidebar and every later slot
will reuse. HTML is a second renderer on the same state, so shipping it
later costs nothing in the contract.

One change. Fix the `body` shape in the first release even though only one
branch draws: `body: { blocks }` or `body: { html, data? }`. A daemon that
receives `html` before the frame ships should reject it with a `TypeError`
that says so, not store it and draw nothing. That is the mistake 1.0.6 made
with `pichamber.app`.

### Q2. Rail crowding: show with hide, or hidden until pinned?

Agree with show and hide, with a limit the plan does not have.

A panel the extension just declared should be visible, or nobody learns it
exists. But the rail holds about ten items before it scrolls, and the
surface-switch shortcut maps digits to rail positions. So:

- Extension panels go after the built-ins and never take a digit a built-in
  had. The plan already appends them; say that the digits follow too.
- The rail draws at most 4 extension panels. More than that collapse into
  the existing Extensions item, which lists the rest. The user's hidden set
  and rail order decide which 4.
- `attention` on a hidden or collapsed panel puts the dot on the Extensions
  item, so hiding never loses a warning.

### Q3. Survive a reload without the extension's help?

Disagree with remembering the rail item in the browser.

`rememberedControls.ts` already does this for composer controls and it is
the most complicated file in the plugin UI: per server, per folder,
shape-checked, with rules for when the remembered value loses. A second
copy for panels is a second heuristic, and CLAUDE.md says to prefer
authoritative state.

Use the manifest. A package that wants its rail item to exist before the
session reports declares it:

```json
"pichamber": { "apiVersion": 1, "id": "tests",
  "contributes": { "panels": [{ "id": "tests", "title": "Tests", "icon": "eye" }] } }
```

The server already reads installed packages for the Enhanced tag
(`extension-config.js`), so the rail can draw that item from the first
frame, with an empty state ("Waiting for Tests") until the live body
arrives. A single-file extension with no `package.json` gets no placeholder
and its panel appears when it calls `pichamber.panel`. That gap is under a
second on a warm daemon. It is honest, and it nudges authors toward the
package form, which every sessionless slot below needs anyway.

### Q4. Messages from a frame to the extension beyond commands?

Agree: not in v1. Commands with one line of arguments (2,000 characters,
`extension-commands.js`) cover buttons, row picks, and small forms.

Two notes for later, so the first version does not block them:

- When it comes, it should be `window.pichamber.send(json)` in the frame
  and `pichamber.panel(ctx, { id, onMessage })` on the extension, capped at
  16 KB and rate limited. Not a second command syntax.
- `pichamber.form` already exists. A block action with `form: [fields]`
  that opens the native form and passes the answers as the command's
  arguments covers most of what a page form would do, with no frame
  channel. I would add that in the block renderer ticket.

## 2. Other decisions, and what I think is wrong

### What is wrong

1. **The daemon cannot tell which extension called.** The plan keys panels
   by `<extension>/<id>`, caps "8 per extension", and says one panel "cannot
   run another extension's commands as if it were that extension".
   `pichamber.x(ctx, ...)` reads its implementation from
   `ctx.ui[PICHAMBER_API]` (`pichamber-api.js`, `extension-bridge.js:460`),
   and that object is one per session, shared by every extension in it.
   Controls work the same way: ids are per session and the cap is
   `MAX_CONTROLS_PER_SESSION`. So:
   - Panel ids are per session. A second declaration of an id replaces the
     first, as with controls. The docs tell authors to prefix
     (`acme-tests`).
   - Ownership for Settings and for hiding comes from the manifest:
     `contributes.panels[].id` names the package. A live panel no manifest
     declares is listed under "Other extensions" and can still be hidden by
     id.
   - The security line becomes the true one. A frame can run any command
     registered in its own session and nothing else. That is what card
     buttons already allow, and every extension in a session already runs
     with the same access.
2. **`data` only for HTML.** `pichamber.panel(ctx, { id, data })` patches a
   frame, but a block panel has to resend all 200 blocks to change one
   number. Give blocks the same cheap path: a patch call may carry `body`
   alone, and the daemon diffs nothing, it just replaces. Keep it simple,
   but coalesce on the latest whole body so a fast loop costs one message
   per 100 ms, which the plan already says.
3. **`badge: '3 failing'` on a tooltip.** Phones have no tooltips. Make
   `badge` a short string (16 characters) drawn in the panel header and
   beside the title in lists, and `count` a number drawn on the rail item.
4. **"Session end, reload, or recreation drops the panels and publishes
   their removal."** On reload this makes an open panel flash its "closed
   by its extension" state. Distinguish the two: a `remove: true` call is
   removed at once. A runtime recreation marks the session's panels
   `stale` and gives the extension 3 seconds after `session_start` to
   declare them again before publishing removal.
5. **The Extensions panel as "the list of every panel".** Good, but the
   surface is only on the rail when the session has widget content
   (`availability: 'extensions'`). Its rule has to become "has widgets, or
   has a hidden or collapsed panel".
6. **Ticket 7 is listed as optional.** Moving Sub-agents onto
   `NativePluginUi.panels` is what proves the generic rail path. Do it in
   the first release, before any user panel ships. If the built-in cannot
   live on the slot, the slot is wrong.

### Calls the plan leaves open

| Decision | Call | Reason |
|---|---|---|
| Panels per session | 8 (plan: 16, plus 8 per extension) | Per-extension caps cannot be enforced; 8 is already twice what the rail draws |
| Blocks per panel | 200, nested depth 4, 256 KB serialized | Depth needs a cap once `section` holds blocks |
| `items` rows | 200 per block, virtualized past 50 | A test list is the obvious use and can be long |
| HTML page | 256 KB (plan), Visuals stays 512 KB | Panel HTML is a shell that gets `data`; pages are documents |
| `data` patch | 64 KB, latest wins | As planned |
| Coalescing | 100 ms per panel, trailing | As planned; matches `COMPONENT_RENDER_THROTTLE_MS` |
| Rate | 600 calls a minute per session, then rejected | Coalescing hides a runaway loop; the daemon still parses each call |
| Block set | Card blocks, plus `section`, `items`, `detail`, and `actions` (a row of buttons) | A panel with only a Run button needs a block for it |
| Rail id | `ext:<panelId>` for user panels, `plugin:<pluginId>/<panelId>` for native | Per-session ids (above); the prefix keeps the two from colliding |
| Saved rail order | Stored by rail id in `contextRailOrder`, unknown ids kept | The plan's wording was "drops unknown ids". Keep them, or a panel loses its place every time its session stops |
| Hide or pin | Hide. Hidden set stored on the server with the rest of the extension choices (section 3.7) | A browser-only hidden set comes back on every device |
| Panel scope | Session only in this release | The daemon holds them per session. Project and global panels wait for the stored source |
| No session open | No extension panels. Manifest placeholders show only with a session selected | A panel with no session has no code behind it |
| Draft sessions | Panels shown, as planned | The draft event path exists and `session_start` is where panels get declared |
| Icon | Names from `icons.ts`, else no icon at all in lists and the puzzle mark on the rail only | The rail needs a glyph. Lists do not, and the house style is few icons |
| Opening itself | A panel never opens by its own call. `attention` is the only pull | Same rule as Agents |
| Tool row link | `details.pichamber.panel` as planned | Reads saved tool details, so it works after reload if the panel is back |
| Card `open` action | Saved in the card. If the panel is not live, the button says "Panel not running" | Cards outlive panels |
| Engine neutrality | The UI reducer slice, block renderer and rail path take `{ sessionId, panels }` and know nothing about Pi | Cheap now, and the fork needs it |

## 3. The wider architecture

### 3.1 Three sources of contributions

Everything an extension adds to PiChamber comes from one of three places.
Each slot names which sources it accepts.

| Source | Where it lives | Lifetime | Who can use it | Call |
|---|---|---|---|---|
| **Manifest** | `pichamber.contributes` in `package.json`, read by the server | While the package is installed and on | Packages (a folder with a `package.json`) | none, it is data |
| **Live** | Session daemon memory, per session | While the runtime is up | Any extension | `pichamber.panel`, `pichamber.control`, `choose`, `form` |
| **Stored** | `<dataDir>/pi/extension-marks.json` on the server | Until replaced, expired, or its target is deleted | Any extension, through a running session | `pichamber.mark` (new) |

Manifest answers "what could this extension show", with no session. Live
answers "what is this session showing now". Stored answers "what did an
extension last say about this session or project", for rows whose session
is not running.

The stored source is the new part and it is the answer to the hard question
in the brief. It does not break the rule about live UI state in session
files. It is a side file the server owns, like `session-shelf.json`. Each
record is replaced in place, the file is capped, and nothing is replayed.

### 3.2 `pichamber.mark`

```ts
await pichamber.mark(ctx, {
  id: 'ci',                    // per target; same id rules as controls
  scope: 'session',            // 'session' (default) | 'project' | 'global'
  text: 'CI failing',          // up to 24 characters
  tone: 'error',               // PiChamberTone
  detail: '3 checks failed on main', // up to 200, for the tooltip and sheet
  open: { panel: 'tests' },    // or { url } or { command }
  ttl: 86400,                  // seconds, optional, up to 30 days
});
await pichamber.mark(ctx, { id: 'ci', remove: true });
```

- The target comes from `ctx`. `session` is the calling session, `project`
  is its folder's project. An extension cannot mark some other session or
  folder. That keeps a sandboxed daemon from learning or touching other
  projects, and it is one less thing to validate.
- `global` is refused from a sandboxed project's daemon.
- Path: `extension-marks.js` in the daemon parses and rate limits (30
  changes a minute per session, a repeat of the same value is free), then
  publishes `extension.mark`. The server persists it in
  `extension-marks-store.js` (a copy of the `session-shelf-store.js`
  pattern: cross-process lock, 4 MB cap, shape-checked on read). The daemon
  never reads the file, so the sandbox needs no new grant.
- The UI reads `GET /api/pi/extensions/marks` once, then again when a
  payload-free `marks.changed { rev }` arrives, coalesced to one read in
  flight. A failed read keeps what was shown. This is how OpenChamber does
  it and how PiChamber's own archive signal works.
- Caps: 4 marks per session target, 8 per project, 8 global, 2,000 records
  in the file, oldest dropped first.
- Staleness. A stored mark is a claim nobody may be around to retract.
  Rules: `ttl` expires it on the server. A deleted session drops its marks
  (the `session.deleted` path). A mark whose manifest owner is removed or
  turned off is hidden at read time and collected on the next write. The
  tooltip says when it was set ("CI failing, set 3 days ago"). Sending a
  message to a session does not clear its marks. The extension is running
  again by then and can do that itself.

### 3.3 Slot catalogue

"Data" means the host draws it from declared fields. "Frame" means
sandboxed HTML. Scope is what the contribution can be attached to.

| Slot | Source | Body | Scope | Phase |
|---|---|---|---|---|
| **Rail panel** | Live, manifest placeholder | Data or frame | Session | 1 |
| Composer control | Live, manifest (plugins) | Data | Session | shipped |
| Chat card | Saved in session | Data | Session | shipped |
| **Sidebar: session-row mark** | Stored | Data | Session | 2 |
| **Sidebar: project-row mark** | Stored | Data | Project | 2 |
| **Sidebar: row action** (session and project menus) | Manifest | Data | Session, project | 2 |
| **Sidebar: header action** | Manifest | Data | Project, global | 2 |
| **Sidebar: section** | Stored | Data | Project, global | 3 |
| Command palette action | Manifest | Data | Session, project, global | 2 |
| Settings fields for a package | Manifest `state` | Data | Global, project | 3 |
| Transcript: tool view | Manifest (tool name to block template) | Data | Session | 4 |
| Transcript: page in a reply | Saved tool details | Frame | Session | 4 |
| Composer: `@` rows, attach menu | Manifest plus a command | Data | Session | 4 |
| Status line | Pi `ctx.ui.setStatus` | Data | Session | shipped, no change |
| Sidebar: custom view | none | | | not planned |

Rules that hold across the table:

- **Frames only where the user has room and asked to look.** Rail panels
  and pages in a reply. Never in the sidebar, the composer, a menu, or
  Settings. OpenChamber reached the same rule after trying the other way,
  and it is also what keeps a 500-row list cheap.
- **Sessionless slots are manifest or stored, never live.** If a slot can
  show with no session running, it cannot depend on the daemon.
- **Every action is a command.** A manifest action is
  `{ id, label, command, args?, where: ['session-row' | 'project-row' | 'sidebar' | 'palette'], confirm? }`.
  One route runs it: `POST /api/pi/extensions/action { action, target }`.

Where an action's command runs:

- Target is a session: in that session. A session that is not resident is
  activated first, which is what opening it does.
- Target is a project or nothing: in a draft session for that folder
  (`createSession({ draft: true })`). Drafts already run extension
  commands, already idle out after five minutes, and already become a real
  listed session if the command starts a turn. No new kind of runtime.

### 3.4 Sidebar specifics

**Session-row mark.** `card` rows draw the mark's `text` in its tone in the
right group of the details line, after branch and before working time.
`tree` rows have no details line, so they draw a 6 px dot in the tone
before the timestamp, with the text as its accessible name. No icon. A row
draws at most 2 marks, the most severe tone first, then newest. The rest
are in the row's context menu under the extension's name, where `open`
also lives. The marks never displace the needs-input dot, the unread dot,
or the working overlay. Attention rank (`sessionAttention.ts`) stays
PiChamber's own. An extension cannot make a row look like it needs input.

**Project-row mark.** One dot on the folder header beside
`ProjectAggregateStatusIndicator`, tone of the most severe project mark,
with the list in the header's menu. Session marks do not roll up into it.
If they did, one failing session would paint the folder, and the folder
dot already has a meaning.

**Row and header actions.** Session and project context menus get one
group at the bottom, a submenu per package when there are more than 3
actions in total. The sidebar header gets no new icons. With at least one
`sidebar` action, the header's existing overflow gets an Extensions group.
On Capacitor these are in the long-press menu and the drawer header's menu.

**Sections.** Phase 3. A section is stored data with rows:

```ts
await pichamber.section(ctx, {
  id: 'deploys', scope: 'project', title: 'Deploys',
  items: [{ id: 'd1', title: 'api@4f2c', meta: '2m ago', tone: 'success', open: { url } }],
}); // up to 50 items
```

It draws through `SessionShelfStack` and `SidebarSectionHeading`, below
Snoozed and Archived, collapsed by default, heading with a count. A project
section shows while that project is in view (Workspace) or under its folder
(By folder). Global sections show in every view. No frame, no custom row
layout.

**Custom views.** Not planned. A view is a grouping and sort function over
every session, which means extension code in the app or a round trip per
list change. If the need turns out to be real, the cheap version is "group
by mark" as a built-in option, which needs no new contract.

### 3.5 Performance

The sidebar is not virtualized. It pages, and collapsed folders mount
nothing. Extensions must not change that cost.

- One store, `useExtensionMarksStore`, holding
  `Map<sessionId, Mark[]>` and `Map<directory, Mark[]>` with a stable array
  per key. A row subscribes with `marks.get(session.id)`, the same O(1)
  shape as `useSessionPendingInput`. A change to one session's marks
  re-renders one row.
- One request for all marks, bounded by the 2,000 record cap (about 400 KB
  at the worst, a few KB in practice). No per-row or per-folder fetches.
- No extension code runs when the list renders, scrolls, or sorts. Marks do
  not affect order.
- Manifest actions are resolved once per menu open, not per row.
- Add a `scripts/perf` case: 1,000 sessions, 500 with 2 marks each, one
  mark changing 10 times a second. The budget is no measurable change in
  sidebar commit time against the same list with no marks.

### 3.6 Runtimes

| Slot | Web, Electron | Hosted mobile, narrow web | Capacitor |
|---|---|---|---|
| Rail panel | Rail | Responsive rail, list then detail | Sheet, opened from a card, a mark, or the composer sheet's Panels row |
| Marks | Row and folder header | Same | Same, in the sessions drawer |
| Actions | Context menus, palette | Long-press menus | Long-press menus |
| Sections | Sidebar | Sessions drawer | Sessions drawer |
| Frame bodies | Yes | Yes | Yes, full-width sheet. Pages get the theme and a `compact` flag in `window.pichamber` |

Data-drawn slots need no per-author mobile work, which is the main reason
to prefer them. I would not copy OpenChamber's `panel.mobile` opt-in. A
block panel always fits, and a frame panel in a sheet is the author's
problem to lay out, with `compact` to tell it.

### 3.7 Order, conflicts, and the user's say

- **Order.** Within a slot: native plugins first, then packages by
  `pichamber.id`, then unowned live contributions by id. It is stable and
  never depends on load order. The user's own order (rail, sections) wins
  where one exists.
- **Conflicts.** Ids are per session for live, per target for stored. A
  repeat replaces. Two packages declaring the same manifest panel or action
  id: the first by package id keeps it and the other is reported on its
  Settings page, the same idea as the `replaced` notice.
- **Never replace built-ins.** Extensions add. The one existing exception,
  a user extension taking a `replaceable` plugin's tool, stays the only
  one.
- **User override.** One file on the server,
  `<dataDir>/pi/extension-ui.json`: `{ hidden: { [key]: true }, sectionOrder: [] }`,
  where a key is `marks:<pkg>`, `panel:<id>`, `actions:<pkg>`,
  `section:<id>`. Each package's page in Settings → Extensions & Plugins
  gets a "Shows in PiChamber" list, one row per kind with a plain switch.
  In place: "Hide from rail" on a rail item, "Hide marks from X" in a row
  menu, drag to reorder sections. Hidden things are not fetched or
  rendered. The extension is not told, so it cannot nag.

### 3.8 Versioning and capability detection

- `apiVersion` stays 1. New functions are detected with
  `typeof pichamber.mark === 'function'`, as today.
- Add `pichamber.supports(name)` returning a boolean for things that are
  not functions: `'panel.html'`, `'panel.blocks.items'`, `'mark.project'`.
  The answer comes from the daemon's own table. It says what the server
  accepts, not what some client can draw, because several clients of
  different ages can be attached.
- A client that does not know a block type draws a one-line "Needs a newer
  PiChamber" row in its place and keeps the rest of the panel. Never an
  empty panel.
- Manifest: unknown `contributes` keys are ignored with a note on the
  package's page. A missing or non-numeric `apiVersion` means no manifest
  contributions at all. Add an optional `engines.pichamber: ">=1.0.9"`
  floor, checked the way OpenChamber's `hostMeetsOpenChamberEngine` does: a
  package below the floor still loads as a plain Pi package and its
  PiChamber half is off, with the reason shown.
- Saved data. Cards and tool details are the only extension UI in session
  files. Their block renderer must keep drawing every block type that ever
  shipped. A fixture test with one saved card per released version holds
  that.

### 3.9 Bundled plugins on the same slots

| Plugin | Today | Moves to |
|---|---|---|
| Sub-agents panel | `agents` mode, special availability rule | `NativePluginUi.panels` on the generic rail path (phase 1) |
| Sub-agents row mark | none | A stored `session` mark, "2 agents", set by its agent half while children run. This is the proof that marks work for a real feature |
| Sub-agents toggle | `contributes.controls` | No change |
| Visuals | `turnArtifacts` by tool name | No change now. It becomes the reference for "page in a reply" in phase 4, when a third-party tool may put `details.pichamber.page` on its result and get the same frame |

Native plugins keep one privilege: their UI is React compiled into the app.
Everything else (rail path, hide switch, order, Settings rows) is shared.
The test for each phase is that a user could rebuild the bundled plugin's
PiChamber half with the public calls, minus the polish.

## 4. OpenChamber: what to take and what to leave

| OpenChamber 2.7.x | PiChamber | Verdict |
|---|---|---|
| An extension is its own package format (`openchamber` block, bundled IIFE page scripts, optional Node service). Not an OpenCode plugin | A Pi extension, plus an optional `pichamber` block | **Leave.** Pi extensions already are the trusted server-side half. A second process type would be a second trust model |
| Capability list approved once at install, re-approved when it grows | Installing a Pi package means trusting its code with Pi's access. The install dialog says so | **Leave.** A permission list is theatre when the same package runs arbitrary code in the daemon. Keep the one plain warning |
| "A new point is drawn by the host from data. The composer and sidebar get no frames" | Same rule in section 3.3 | **Take.** It is the best decision in their design, and they wrote down why |
| Sidebar marks: in memory, die with the service process, pushed, read through one endpoint | `pichamber.mark`, stored on the server | **Take the shape, change the lifetime.** They can keep a service running; Pi extensions only run inside a session. So ours persist, with `ttl` and "set N days ago" |
| Marks target any session, branch or folder | Only the caller's own session, project, or global | **Leave** the wide targeting. It needs a host-side permission to be safe |
| 27 `contributes` keys, including Git hosts, trackers, quota, notification channels, browser providers | About 6 slots | **Leave.** Those are integrations, and PiChamber has its own GitHub work. A big catalogue is also a big compatibility promise |
| Rejected list: row menu items, a Settings page per extension, native menus | I add row menu actions | **Differ on purpose.** A row action that runs the extension's own command is cheap and is the obvious ask ("review this session"). Agree on the rest |
| Frames with a postMessage SDK and a UI kit (`@openchamber/sdk/ui`) | Blocks first, frames with a 3-function bridge | **Leave the kit.** A UI kit is a second design system to maintain. Theme variables are enough |
| `panel.mobile` opt-in per surface | Blocks always work; frames get `compact` | **Leave** |
| `engines.openchamber` floor | `engines.pichamber` | **Take** |
| `/new-extension`: a command whose template tells the agent to read a skill file | A Pi-native version, below | **Take** |
| `$openchamber-extensions`: the guide loads on demand, 21 KB, never in context otherwise, pinned to the running app's SDK version | Same | **Take.** It fits the "nothing reaches the agent unless asked" rule exactly |
| Install button in the reply (`openchamber://extensions/install?path=`), `path` accepted only from chat content inside the app | Same idea through the existing install dialog | **Take** |
| Interactive docs: mock screens with numbered hotspots, one per slot | A plain docs page with real screenshots | **Take later, smaller.** With 6 slots, one annotated screenshot per runtime does the job. Build it from the screenshot script so it cannot drift |
| Live reload after every rebuild | Pi's own reload | Already there |

### A Pi-native authoring flow

It fits well, and it is simpler here than there because there is no build
step and no manifest approval.

1. **The guide.** `packages/web/server/lib/plugins/authoring/guide.txt`
   (not `.md`, for the reason OpenChamber found: packaging strips Markdown
   from `node_modules`). It holds the slot table from 3.3 as "what the user
   wants, use this, why", the calls with one example each, the caps, and
   the hand-over step. `pichamber.d.ts` is the reference it points to. The
   server writes it to the data directory with the app version filled in.
   `packages/web/` is already a read root of the nono sandbox, so a
   sandboxed session can read the source copy.
2. **`/new-extension <what I want>`.** A PiChamber composer command, not a
   Pi prompt template, so it costs nothing in any session's prompt and
   needs no resource loader change. It sends
   `Read <guide path> and follow it to build this extension: <text>`.
   Typing `$pichamber-extensions` in any message does the same read
   without the build instruction, for "change my extension" follow-ups.
   Check before building whether Pi's skill loader honours a
   `disable-model-invocation` flag. If it does, shipping the guide as a
   real Pi skill that way is tidier. If not, the command is enough.
3. **Where the agent writes.** A package folder under
   `~/.pi/agent/pichamber-extensions/<id>/` with a `package.json` (`pi`
   and `pichamber` blocks) and one `.ts` file. Not `~/.pi/agent/extensions/`
   and not `.pi/extensions/`, because Pi loads those on its own and the
   user would get new always-on code without pressing anything.
4. **Check.** The guide tells the agent to run
   `pichamber extension check <folder>`, a new CLI subcommand that runs the
   manifest parser and loads the module against the recording stub that
   agent-impact measurement already has (`03-agent-impact`). It prints
   what the extension registers and any call that would be rejected.
5. **Hand over.** The reply ends with
   `[Install Tests](pichamber://extensions/install?path=...)`. The chat
   draws that link as a button only when it appears in an assistant
   message of the open session and the path is inside the authoring
   folder. It opens the existing `InstallPackageDialog` (the warning,
   Every project or This project), which runs `pi install <path>`. Today
   install accepts "a bare npm name only" (`marketplace.md` decision 7),
   so this adds one more accepted source: a local path under that one
   folder. A deep link from outside the app never carries `path`.
6. **Phones.** The whole flow is chat plus one dialog, so it works on
   hosted mobile and Capacitor with no extra work. The extension is
   written on the server, where Pi runs.

One thing OpenChamber has that this should not copy: their skill tells the
agent to ask at most one question and then build. For PiChamber the plan
step should be a `pichamber.choose`-style confirmation of "what you will
see and where" before any file is written, because the result is code that
runs with Pi's access in every later session.

## 5. Roadmap

Each line is one ticket. Phase 1 is the first release.

**Phase 1: panels (first release)**

1. Daemon panel state: `extension-panels.js`, `pichamber.panel`, per-session
   ids, caps and rate from section 2, `stale` on recreation, snapshot,
   drafts. Rejects `body.html` with a clear error.
2. UI state: reducer slice, hydration, clear on reconnect. Engine-neutral
   types.
3. Block renderer: lifted from `ExtensionMessageCard.tsx`, shared with
   cards, plus `section`, `items`, `detail`, `actions`, and the unknown
   block fallback. Saved-card fixture test.
4. Generic rail path: `extension-panel` mode, dynamic items, the 4-item
   limit, kept rail order, Hide from rail, the closed and waiting states,
   the Extensions panel's new availability rule.
5. Sub-agents on `NativePluginUi.panels`. Remove the `agents` special
   cases and migrate the saved rail order entry.
6. Manifest `contributes.panels` for third-party packages: parsed in
   `manifest.js`, served with the extension list, drawn as placeholders.
7. Capacitor: panel sheet, Panels row in the composer sheet.
8. Chat links: card `open`, tool details `pichamber.panel`.
9. Types, docs page, `DOCUMENTATION.md` updates, seed extension, and
   screenshot pages `extension-panel`, `extension-panel-mobile`.

**Phase 2: the sidebar**

10. `extension-marks-store.js`, routes, the `marks.changed` signal,
    cleanup on session delete and package removal.
11. `pichamber.mark` in the daemon (session and project scope).
12. `useExtensionMarksStore`, session-row and project-row marks, the perf
    case from 3.5.
13. Manifest `contributes.actions`, the action route, row menus, header
    overflow, command palette.
14. `extension-ui.json`, the "Shows in PiChamber" list in Settings, and
    hiding in place. Move the panel hidden set from ticket 4 into it.
15. Sub-agents sets a session mark while children run.

**Phase 3: authoring and reach**

16. HTML panels: `PanelFrame` on the Visuals frame code, `data`, `run`,
    theme and `compact`.
17. The authoring guide, `/new-extension`, `pichamber extension check`,
    the install link and local-path install.
18. `pichamber.section` and sidebar sections, global scope for marks.
19. Third-party `state` and Settings fields, `engines.pichamber`,
    `pichamber.supports`.

**Phase 4: transcript and composer**

20. Tool views from block templates, pages in a reply for third-party
    tools.
21. `@` rows and attach entries.
22. Frame to extension messages, if anyone has asked by then.

## 6. Decisions for the owner

Only the ones that need taste or product judgment. My pick is first.

1. **How a mark looks on a session row.** Short toned text in the details
   line of card rows, a toned dot on tree rows, no icons. The alternative
   is a small icon after the title, as the sandbox lock does. I prefer
   text: it says what is wrong without a hover, and it adds no icons.
2. **Stored marks at all.** Persisting what an extension last said means a
   row can show "CI failing" from three days ago. I think that is right
   with `ttl` and the age in the tooltip, because the other choice is a
   sidebar that only decorates the one or two sessions that happen to be
   running. If stale marks bother you more than missing ones, the fallback
   is live-only marks, and the sidebar slot becomes much less useful.
3. **Agent-written extensions need a button press.** `/new-extension`
   writes outside Pi's auto-load folders and the user presses Install. The
   faster option is to write straight into `~/.pi/agent/extensions/` and
   reload. I would keep the press: it is one click, and it is the only
   moment the user sees what was built before it runs everywhere.
4. **Extension actions in the session row menu.** OpenChamber refused
   these. I would allow them, grouped at the bottom. It is your menu, and
   it is the place most likely to feel cluttered.
5. **Rail limit of 4 extension panels.** A number picked for a 13 inch
   screen. Raise it, or drop it and let the rail scroll, if you would
   rather every panel be one click away.
6. **Sidebar sections in phase 3, custom views never.** If "customize the
   sidebar heavily" means users building their own grouping (by ticket, by
   status), say so now. It changes phase 3 into "group by mark" and that
   wants a design pass of its own.
7. **Phase 2 before HTML panels.** I put the sidebar ahead of HTML because
   you named it the main target. Swapping tickets 16 and 10 to 15 is safe
   if a tester is waiting on HTML.
