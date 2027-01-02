# Mobile App

`MobileApp.tsx` chooses between the logo, the server list and the shell. `mobile/useServerConnection.ts` owns the connection behind that choice: the launch, resume, network changes, and an outage from start to end (`mobile/mobileConnectionRecovery.ts`). `mobile/useMobileServers.ts` owns the saved servers for the welcome screen and the servers page.

`MobileShell.tsx` lays out the connected app and owns which panels are open. Sessions have a drawer on a phone and a side panel on a tablet; the workspace has a drawer unless the tablet has room for a panel (`roomyForPanels`). "Tablet" is a size class (`useTabletLayout`), so folding a phone changes the layout while the app runs.

`deepLinks.ts` parses `pichamber://` links and `deepLinkNavigation.ts` applies them, holding the newest until the app is connected and the shell is mounted.

In the native apps, `mobileNativeChrome.ts` follows the status bar, foreground and background, and the Android back button, and `nativeKeyboard.ts` moves the app out of the keyboard's way. Each registers its undo steps in an `undoList.ts` list, so a listener whose plugin answers after unmount is still removed.

## Drawers, panels and swipes

- `useSwipe.ts` is the only gesture code. `MobileShell` puts it on the chat, where a swipe closes the panel it pushes away or else opens the one it uncovers; `PhoneDrawer` puts it on the open drawer, which only closes.
- A touch becomes a swipe or a scroll once, at its first real movement, and only a swipe calls `preventDefault`. Both surfaces allow `pan-x pan-y`, so code blocks and tab strips scroll sideways by themselves.
- A swipe never starts in a sideways scroller or under `data-no-drawer-swipe`. In the chat it does not start on a control either; in a drawer it may.
- A second finger, `touchcancel` or unmounting puts the panel back where it was. Only a lifted finger changes the open state.
- `panelSurface.ts` holds the styles of an open and a closed panel. React renders them, and a drag writes to the same elements: nothing renders while the finger moves, and what a drag leaves behind equals what React renders next. Change a panel's resting styles there, not in a component.
- A tablet panel has two layers. The shell takes the layout width at once, never animated, so the chat reflows one time; the content keeps its full width and slides. While dragged open it shows over the chat from a shell of no width.
- An open drawer takes the focus from the message box, and the chat under it is `inert`, so nothing there can raise the keyboard over the drawer.
- Closed panels are `inert`. Phone drawers stay mounted so that they open with their content.

## Shared Mobile Files and Changes Ownership

- `MobileWorkspace` shows the shared `FilesView` and `GitView`, lazy-loaded, with `chrome="mobile"`. A pane mounts when its tab is first opened and then stays mounted, told whether it is visible. Desktop's `ContextPanel` uses the same view beside `SidebarFilesTree`. In `components/views/files/`:
  - `fileDocument.ts` holds one open file: its text, the user's edits, its revision and guarded saves. Its Files panel mode grants read-write access to outside files and clears when the chat session changes. Save, stat, reload, and download renew the session grant and recheck the session scope. Writable extra folders stay editable, and a retained dirty draft returns to ready after access is restored. A document with edits outlives its editor, so switching or closing files never loses them. Its requests stop when another server is in use. A file that is gone closes through `useUIStore.closeFiles`, which closes its panel tab and its open path together.
  - `FileEditor.tsx` shows a document: path bar or phone header, actions (`FileActions.tsx`), editor (`useCodeEditor.ts`) or preview (`FilePreview.tsx`, mode in `useViewMode.ts`). Its “Allow outside workspace” action applies to the current chat session. Unchecking revokes the session grant and refuses outside-file access again. Downloads renew and use the same outside-file grant. It owns autosave timing and the two-second check for changes on disk, which stops while hidden.
  - A phone has no panel tabs, so `FilesView` itself takes `pendingFileFocusPath`, the store's request to open a file. An opener that checks the file first asks `useUIStore.beginFileOpen()`, so a slow check never opens over a later file, tab or server. The request names its server and folder (`pendingFilePlace`); a phone drops it if either changed before the pane loaded.
  - `useFolders.ts` keeps the last listing of up to eight projects for `SidebarFilesTree` and `PhoneFolder.tsx`. An old listing shows at once and is read again; one that did not change keeps its identity, the newest request wins, and a failed folder leaves the others alone. The tree reads its folders again when git status changes.
  - `useFilesViewSearch.ts` owns search requests and `FileOperationDialog.tsx` creates, renames and deletes for the desktop tree.
- Changes uses `GitView chrome="mobile"`. `components/views/git/MobileGitChrome.tsx` owns the mobile list/detail route and presentation; `GitView` owns authoritative status, remotes, index mutation queue/rollback, revert, commit, sync, and diff prefetch.
- Every drawer tab (Changes, Files, Terminal, Pull requests, Issues) starts with `MobileSurfaceHeader`: one `h-11` row, 12px leading inset, 36px trailing icon buttons. Tab-specific chrome must render through its `leading`/`title`/`actions` slots rather than a bespoke header so the tabs stay visually aligned on tablet and phone.
- Mobile commit/sync behavior stays visually scoped to the mobile surface: desktop commit-and-push fireworks are not triggered by `chrome="mobile"`.

## Runtime Git Ownership

- UI feature code consumes the injected `RuntimeAPIs.git` contract directly. The old `lib/gitApi.ts` forwarding layer was removed because it duplicated the runtime-vs-HTTP decision for every method. React surfaces resolve Git through `useRuntimeAPIs()`; non-React callers that can run before a provider exists keep a narrow `gitApiHttp` fallback at the call site.
- `git/gitStatusPredicates.ts` and `git/gitChangeDescriptors.ts` define the shared staged, working, and new-file classification and change descriptors used across `GitView`, `ChangeRow`, and `DiffView`; untracked `?` entries remain working changes rather than staged changes. Branch-only history requests use the same resolvable-base gate as branch comparison controls, so a conventional `main` fallback that is absent locally and remotely never reaches the Git log API.
- Diff presentation is modularized under `components/views/diff/`: scope filtering (`ChangeScopeSelector`), file list selection (`FileList`), diff presentation (`InlineDiffViewer`, `InlineImageDiffViewer`), per-file staging/revert controls (`FileDiffActions`), and stacked entry orchestration (`MultiFileDiffEntry`) isolate diff rendering concerns from `DiffView`.
- `diff/diffSource.ts` maps each scope to the change set a file loads (`GitDiffSource`): Unstaged loads index → working tree, Staged loads HEAD → index, and All loads HEAD → working tree so files with both staged and unstaged edits show every change since the last commit. The same mapping decides whether a file's actions unstage (staged-only files, or a file opened from a staged entry) or stage/revert. The shared git-store diff cache holds `getGitFileDiff` HEAD → working tree contents, so `MultiFileDiffEntry` reuses it only for the `head` source.
- Optional runtime capabilities such as commit-file diff and credential discovery fall back only for that capability; they do not reintroduce a broad compatibility adapter. Types come from `lib/api/types.ts`.

## Git View Lazy Mount

- The desktop `ContextPanel` and `MobileWorkspace` are the only places that mount `GitView`, and both mount it when it is first opened.

- `GitView` only lays the panel out. `git/useGitRepository.ts` holds what it shows and keeps it current, `git/useGitActions.ts` syncs, commits and changes branches (unfinished commit messages live there per folder, so they survive the drawer closing), and `git/useGitIndexMoves.ts` stages and unstages one group at a time. A merge or rebase belongs to `git/BranchUpdate.tsx` from start to finish: its dialog, stashing first, conflicts, and the notice of one in progress. History and the graph read the log themselves when `git/GitHistoryDialog.tsx` opens.

- Hidden `useGitStore` selectors and `isActive`-gated effects do not run while the drawer is closed because the component is not mounted. The `GitView` chunk is not requested during initial mobile startup (verified via Network panel: no `GitView` request before the first right-drawer open).

## Mobile Workspace GitHub Tabs

- PRs and Issues follow the desktop rail's `github-repo` rule (`isGitHubRepoAvailable`): hidden while the repository is looked up, shown once there is one, and shown when the lookup failed, so the failure is visible. While they are hidden, a chosen GitHub tab shows Changes.
- Unlike on desktop the panes stay mounted, so an open pull request is still there on the way back; hidden ones only revalidate on focus.
- On purpose for now: a pull request has no Files tab here (`hideFilesTab`, which also skips fetching them), and the composer has no link picker.
- Touch targets in the tab strip and the tablet header are 44px.

## Installed PWA viewport

The standalone hosted-mobile shell fills the `html` / `body` / `#root` height
chain with `height: 100%`. Do not size it to `100lvh`: on affected iOS versions
the large viewport includes status-bar space outside the usable layout
viewport, putting the composer footer below the root's clipped bottom edge.
Using `100dvh` instead would reintroduce the keyboard-dismissal bug where WebKit
leaves the dynamic viewport shrunk. Native Capacitor and browser-tab shells
retain their existing viewport rules.

Run `node scripts/test-pwa-layout.mjs --chrome /path/to/chrome` for browser
geometry coverage of equal viewports, a shorter usable viewport, zero/nonzero
bottom insets, and stale keyboard-shrunk dynamic viewport values. This simulates
the iOS geometry using the production stylesheet; it does not validate iOS
system chrome or hardware keyboard/focus behavior.

The resting standalone composer reserves the bottom safe-area inset once, with
16px minimum clearance when the browser reports zero. It does not add the
normal composer spacing on top of that inset. This reduces app-owned padding;
it does not reclaim any area iOS reserves outside the web viewport. The input
bar offset preference remains an additional explicit user-controlled margin.
