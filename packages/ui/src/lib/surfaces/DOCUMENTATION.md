# Context Surfaces

## Purpose

`packages/ui/src/lib/surfaces` owns the declarative registry of context panel
surfaces — the desktop workspaces switched by the vertical rail on the right
edge (`components/layout/ContextPanelRail.tsx`) and rendered by
`components/layout/ContextPanel.tsx`.

## Model

- A surface maps 1:1 to a `ContextPanelMode` tab mode in `useUIStore`.
- `availability: 'always'` surfaces are always present on the rail.
  `availability: 'has-content'` surfaces, currently Preview, are hidden until
  a tab of their mode exists, and stay visible while in use.
  `availability: 'github-repo'` surfaces (Pull requests, Issues) are visible
  when the current directory's scope contains at least one GitHub
  repository, hidden while scope is loading with no result yet, and visible
  when scope resolution FAILED so the failure renders instead of looking
  absent. An open tab keeps its surface visible even if scope went away.
  `availability: 'extensions'` surfaces (Extensions) are visible when the
  selected session has Pi-native `ctx.ui.setWidget` content, a panel that is
  not on the rail (hidden, or over the limit), or an extensions tab is
  already open. The surface lists the session's extension panels (open,
  Hide from rail, Show on rail) and its `ctx.ui.setWidget` widgets; statuses
  stay in the composer strip, and cards (`pichamber.card`) are transcript
  rows. A hidden panel's attention puts its dot on the Extensions item.

## Panels

Panels are rail items that are not built-in surfaces (`panels.ts`):

- Extension panels, declared live by a session's extensions with
  `pichamber.panel` (the daemon's `session-daemon/extension-panels.js`; the
  reducer keeps them in `extensionPanels`). Rail id `ext:<panel id>`.
- Native plugin panels (`NativePluginUi.panels` in `plugins/registry.ts`),
  such as Sub-agents' Agents. Rail id `plugin:<plugin id>/<panel id>`. One
  shows while the session has content for it (`hasContent`).

All open in one tab mode, `extension-panel`, whose `targetPath` is the rail id
(`openContextRailPanel` in `useUIStore`; the tab id is
`extension-panel:<rail id>`). `components/extensions/RailPanelTab.tsx` draws
the tab: a native panel's component, or `ExtensionPanelSurface` (the
panel's blocks, list then detail, or its own page filling the tab, see
`plugins/DOCUMENTATION.md`). Tabs are per folder and panels per
session, so a tab can name a panel the open session does not have (removed
by its extension, or opened in another session of the folder): it says "Not
running in this session" with Close. Only the panel showing now (the
active tab of an open context panel, `showingRailPanel` in
`components/extensions/railPanels.ts`) keeps a rail item the session would
not have, so a panel opened in one session does not follow you onto the rail
of every other session in the folder. Before the session is loaded the tab draws nothing, so a reload
never shows that message for a panel about to arrive. A card's `open`
button whose panel the session does not have is disabled and says "Panel
not running".

Native and extension panels draw rows, cards and a row on its own with the
same pieces (`components/extensions/ExtensionItems.tsx`: `ItemCard`,
`ItemRow`, `ItemDetailHeader`; `PanelBackBar` over the detail), so a
native panel and an extension's look and space alike. Work in progress is
`WorkingMark` (`components/ui/WorkingMark.tsx`, the agent's pixel grid) with
a shimmering word (`WorkingLabel`), never a spinner; extension pages get the
same as `<pc-working>`.

`buildRailPanels` decides what the rail shows: native panels with content,
and at most `MAX_EXTENSION_RAIL_ITEMS` (4) extension panels, neither hidden
(`useUIStore.contextRailHidden`, set from any panel item's context menu or
the Extensions panel; native panels never count toward the limit). The
panel showing now keeps its item on the rail, so hiding a panel also closes
its tabs in every folder (`setContextRailPanelHidden`). The rest, native ones included,
go to the Extensions panel, which lists every panel with Hide from rail or
Show on rail. A panel the session does not run (`absent`) offers Close
instead of Hide, in the rail menu and the Extensions panel: it is on the rail
only because it is showing, so hiding it would close the tab and leave no row to
bring it back from (`closeContextRailPanel` closes the tab in that folder).
Every hidden panel the session does not run is still listed there
(`hiddenElsewhere`, Hidden with Show on rail), so anything hidden can be
shown again from any session; those rows alone do not put the Extensions
item on the rail. Panels follow the built-ins after a divider, in the saved rail
order (one order for native and extension panels), and take the next digits.
Dragging reorders within its group only and fills the group's own slots in
the saved order (`reorderRailGroup`), so an absent panel keeps its place.
The rail item shows the panel's `count` as its badge, or its `attention` as
a warning or error dot instead.

Sub-agents' Agents was a surface of its own (mode `agents`) before 22 of the
UI store: saved `agents` tabs become `extension-panel` tabs on
`plugin:subagents/agents` in `sanitizeContextPanelTabs`, and the v22
migration renames the rail order entry.
- `CONTEXT_SURFACE_DEFAULT_WIDTH_FRACTION` is the panel width as a fraction of
  the content area for every surface. A user resize is stored once per
  directory (`contextPanelByDirectory[dir].width`) and applies to every rail
  surface.
- Git includes working-tree diffs, so there is no separate Changes rail. The
  Git rail uses the Changes icon and label when the current directory is not a
  Git repository. Pull requests and Issues are `github-repo` rail surfaces
  backed by the GitHub integration (`components/views/github/`).
- Rail order is user-reorderable and persisted globally in
  `useUIStore.contextRailOrder`; `sortContextSurfaces` applies it on top of the
  registry's default order and appends any missing surfaces.
- `getVisibleContextRailSurfaces` is the single visibility filter shared by the
  rail and the global surface-switch shortcut (`switch_context_surface` in
  `lib/shortcuts.ts`): it hides `has-content` surfaces until a tab of their mode exists
  and evaluates `github-repo` against the current directory's scope state
  (`githubScope`: loading/has-result/has-repo/has-error), and `extensions`
  against `hasExtensionContent`. `getContextRailItems` appends the panels.
  Both consumers pass the same inputs (`selectRailPanels` outside React,
  `useRailPanels` in the rail), so the digit shown on a rail badge always
  maps to the same item the shortcut opens.

## Adding a surface

1. Add a `ContextPanelMode` value in `useUIStore` (type union plus the
   sanitizer whitelist in `sanitizeContextPanelTabs`).
2. Register a descriptor here (icon, label, availability).
3. Render the mode in `ContextPanel.tsx` (content dispatch, label, icon).
   Surfaces whose list actions belong in the panel top header (terminal,
   git, diff, pull-requests/issues) portal them into a header slot there
   (a div with a ref callback into state, passed down gated by visibility
   as `isActive ? slot : null`); the surface `createPortal`s into it only
   while its list route is shown, so detail routes leave the slot empty.
4. Provide direct user-facing `label` and `description` in the descriptor.

No new header buttons: the rail and `openContextSurface` are the only entry
points for opening surfaces directly; deep links from chat/palette go through
the `openContext*` actions in `useUIStore`.

## Invariants

- Opening a surface must never require a control outside the rail, the
  command palette, or an in-content link.
- Multi-instance and stateful surfaces (file/editor, browser, terminal) are
  keep-alive panes in `ContextPanel.tsx`: switching surfaces must not reset
  their state (open tabs, xterm session, scroll positions).
  Singleton surfaces (git, context, pull-requests, issues, extensions), panel tabs, and preview tabs intentionally
  remount on switch and must restore themselves from their stores/snapshots
  instead. Git embeds a stacked diff list of changed files, collapsed until
  the user expands a file. Pull requests / Issues restore list filters,
  selection, and scroll from their stores. Extensions restores live widgets
  from the live PiSession snapshot; extension panels redraw from the
  session's `extensionPanels`, with the open row kept in
  `components/extensions/panelState.ts`. A Git remount serves cached
  status/branches/log/remotes/ranged-logs immediately and revalidates only
  stale entries in the background (stale-while-revalidate, documented in
  `packages/ui/src/stores/DOCUMENTATION.md`); it must not refetch fresh data.
- Runtime scope: desktop/web `MainLayout` and hosted mobile. The dedicated Capacitor mobile
  shell has its own layout and does not consume this registry: phone drawer +
  tablet side panel/header tabs live in `apps/mobileWorkspaceTabs.ts` and
  render the core tabs plus `PullRequestsSurface` / `IssuesSurface`. The Extensions
  surface and panels are intentionally omitted from the native Capacitor mobile drawer to preserve
  the compact 5-tab drawer limit; there an extension panel opens as a sheet from a tool
  view's "Open in panel", a tool view row, or a card's `open` action
  (`components/extensions/ExtensionPanelOpener.tsx`); hosted mobile / narrow web use the responsive rail path
  directly (list → detail stack at narrow widths). Mobile reuses the
  same `github-repo` rule through `isGitHubRepoAvailable` /
  `toGitHubRailScopeState` (hidden while scope loads, visible with >=1 repo
  or on scope failure); unlike the rail it falls back to Changes instead of
  keeping an open tab visible. Hosted mobile / narrow web use this rail path
  directly (list → detail stack at narrow widths), so no separate mobile
  handling exists there.
