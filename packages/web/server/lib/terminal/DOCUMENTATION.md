# Terminal Subsystem

## Ownership

`runtime.js` owns terminal identity, PTY processes, status, ordered output, bounded scrollback, WebSocket attachments, and lifecycle routes. `shells.js` discovers executable shell families and resolves the persisted shell ID without accepting command strings or arguments. Clients own tab arrangement and choose stable terminal IDs. A browser tab keeps its arrangement in session storage, which the browser copies when that tab is duplicated; `ui/src/lib/tabStorage.ts` leaves it to the tab that was there first, before the app starts. Electron, hosted mobile, and Capacitor clients use this same server runtime through the shared authenticated transport.

## Protocol

`/api/terminal/ws` is the only terminal data transport. It uses v3 binary JSON control frames and is opened through `openRuntimeWebSocket`, preserving direct, Electron proxy, and URL-token authentication.

- `attach` registers a connection for one terminal. One socket may attach to many terminals.
- Every attach and reconnect begins with an authoritative `snapshot` containing bounded history and the current sequence.
- A current socket that closes or errors before its initial `open` invalidates only the URL-scoped auth token used for that connection before retrying. A stale failure cannot clear a newer shared token minted for terminal, dictation, or events. Hidden or offline clients wait 60 seconds and wake promptly on visibility/online recovery.
- Keepalive: clients send `{ t: 'ping', v: 3 }` every 45 seconds and arm a 10-second pong deadline. Any inbound message (including pong) clears the deadline; a missed pong deadline closes the socket and triggers standard reconnect backoff. Connected clients send an immediate liveness probe ping on system resume, online, or visibility recovery (unless a deadline is already pending), and wake pending reconnect timers immediately. Probing is skipped while the client is hidden or offline.
- `output`, `exit`, and `restarted` carry monotonically increasing per-terminal sequences. Output carries raw live bytes plus replay-safe bytes with terminal query exchanges removed.
- Attaching and capturing the snapshot happen in one synchronous step, so no event falls between them.
- `write` always includes the terminal ID; sockets never have mutable single-terminal binding state.
- `detach` removes only that attachment.
- Creation carries the active UI appearance. The PTY sets `COLORFGBG` and answers OSC 10, OSC 11, Mode 2031, and primary-device-attribute queries immediately, including queries emitted before a WebSocket attachment exists. The DA1 fallback prevents Fish from waiting ten seconds for a renderer that cannot observe or answer its startup query. Subscribed TUIs receive a Mode 2031 notification when the appearance changes.

HTTP remains the authenticated command plane for create, resize, appearance updates, restart, close, and force-kill. `GET /api/terminal/:sessionId/prompt` answers `{ atPrompt }`: whether the shell itself is in front of its terminal, from the foreground process group (`foreground.js`), or null where that cannot be told (an exited shell, Windows). On Windows it answers for Command Prompt only, from whether it has child processes. Project actions ask it before they show a run as finished. There is no SSE output or HTTP input compatibility path.

## Prompt Detection

A project action ends when its shell is back at the prompt (`ui/src/lib/projectActionRuns.ts`). How the client can tell depends on the shell:

- Bash 5.1+, zsh, fish, and nu turn bracketed paste on at their prompt and off for each line they run. Programs do so too, so the route above must agree.
- PowerShell and Command Prompt say nothing by themselves. `getPromptMarkSetup` in `shells.js` starts them with a prompt that ends in `OSC 7373 ; prompt ST`, a sequence of PiChamber's own that terminals ignore. Command Prompt gets it through `PROMPT`, PowerShell through `-NoExit -Command`, which wraps the prompt the profile set. The client counts these marks and does not look at the text around them, because older Windows versions send them ahead of it. Command Prompt also shows its prompt with each line of a batch file, so for it the route must agree.
- Dash, ksh, and older bash give no sign. The client asks the route whenever the output pauses, and takes the shell for done once it is in front after a command was. A new shell looks idle while it starts, so a command that was never seen running counts as done after ten seconds.

## PTY Lifecycle

- IDs are client-provided or generated with `randomUUID()`.
- Concurrent creates for one ID are single-flight only when working directory and shell preference match. Existing IDs cannot be reused for another working directory.
- Dimensions are bounded to 1-1000 columns and 1-500 rows; input is capped at 64 KiB.
- A client may create before its renderer has mounted. It derives an initial size from the container and font metrics (falling back to 80x24 when unavailable), then sends a resize once the renderer reports its final dimensions. This allows shell startup and renderer initialization to overlap.
- PTY children explicitly clear `NODE_CHANNEL_FD`; daemon IPC descriptors are host-private and invalid after PTY descriptor cleanup. They carry `PICHAMBER_SERVER_TERMINAL=1` so lifecycle commands can distinguish a browser terminal descended from the server from a normal SSH or local shell; startup environment snapshots never persist this marker.
- PTY children also strip AppImage `ARGV0` (and other host-private shell vars such as `ELECTRON_RUN_AS_NODE`, `BASH_ENV`, `ENV`, `BASH_XTRACEFD`). An exported `ARGV0` makes zsh rewrite argv[0] for every external command, which breaks Python venv detection and other argv[0]/$0 consumers while leaving `/proc/self/exe` correct. On Linux, PTY spawn is wrapped with `env -u ARGV0` because `bun-pty` merges the native OS environ and would otherwise reintroduce `ARGV0` after a JS-only delete.
- `GET /api/terminal/shells` reports shell IDs available on the active server using the same augmented PATH provided to spawned PTYs, plus whether each executable has a supported login-mode argument. `auto` preserves environment/platform fallback order; an explicit unavailable shell fails creation instead of silently running a different shell. Login mode is opt-in and uses only built-in arguments for known shells. Preference changes affect new sessions and explicit restarts, not running PTYs.
- PTY data and exit callbacks are handled as they arrive. Callbacks from a replaced process are ignored.
- Scrollback is retained on the server and capped at 512 KiB with UTF-8-safe trimming. Device-status, device-attribute, cursor-position reply, and color-query exchanges are removed from replay history with incomplete control sequences carried across PTY chunks; live output remains byte-for-byte unchanged.
- Exited sessions remain attachable until explicit close or idle cleanup.
- Restarts are serialized per terminal. Each restart spawns and wires the replacement before terminating the old process, retaining the terminal ID. A terminal closed meanwhile keeps no process.
- Close uses SIGTERM with bounded SIGKILL escalation. Force-kill, idle cleanup, and runtime shutdown terminate process groups immediately where supported. Removal explicitly sends a fatal scoped closure and evicts client projections even when a PTY backend fails to emit `onExit`; attached terminals are not considered idle.

## Security

The WebSocket path must remain in `isUrlAuthWebSocketPath`. The client must use `getRuntimeUrlResolver().websocket()` and `openRuntimeWebSocket`; direct local URLs or raw browser WebSockets break URL-token authentication.

The WebSocket is served by `../security/authenticated-websocket.js`, which checks sign-in and origin, registers the socket for live revocation, and pings it every 30 seconds. See `../client-auth/DOCUMENTATION.md`.

## Verification

Run:

```sh
cd packages/web && npx vitest run server/lib/terminal server/lib/ui-auth
```
