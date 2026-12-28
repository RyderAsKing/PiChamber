# LSP module

Hosts language-server processes for the shared UI file editor. One WebSocket
(`/api/lsp/ws`) carries one language server: the browser sends raw LSP JSON
bodies as text frames, and the server translates them to and from the child's
`Content-Length` framing. Works on web, Electron, hosted mobile, and Capacitor
through the normal runtime transport; there is no Electron IPC path.

## Ownership

- `presets.js` is the built-in server catalog (TypeScript, Python, Go, Rust,
  C/C++, Bash, JSON, CSS, HTML, YAML, PHP, Lua) with per-server
  extension → LSP language id maps.
- `config-store.js` owns `<dataDir>/lsp/config.json`, validation, partial
  writes, and workspace trust. Reads never create the file: a missing file
  yields the preset catalog. Writes are atomic (`writeFileAtomic`) and
  serialized across processes (`withCrossProcessLock`). `publicConfig` exposes
  `envKeys`, never environment values; `initializationOptions` is
  client-visible by design and returned unchanged.
- `framing.js` owns the base-protocol reader/writer. The reader handles split
  headers and bodies, several frames per chunk, multibyte UTF-8, and rejects
  missing/invalid/oversized `Content-Length` (16 MiB limit).
- `runtime.js` registers the HTTP routes and the upgrade handler, spawns and
  supervises children, relays frames, and participates in shutdown.

## Initialization options

Each server entry may carry `initializationOptions`, a plain JSON object
(default `{}`) that the browser sends as `params.initializationOptions` in the
LSP `initialize` request. `config-store.js` validates it: JSON values only,
depth at most 8, at most 64 keys per object and 64 items per array, keys 1–128
characters, strings at most 8192 characters, serialized size at most 64 KiB,
and no `__proto__`, `constructor`, or `prototype` key at any level. Invalid
values fail with `LSP configuration is invalid`. `GET /api/lsp/servers`
includes it per server.

Placeholders are resolved in the UI at connect time against the absolute
workspace root passed to the connection: `${workspaceRoot}` is replaced in
every string, while unknown `${...}` placeholders stay literal and non-string
values are unchanged.

Alongside `initializationOptions`, the UI announces the project root the
standard LSP way in the same `initialize` request: when the request carries no
`workspaceFolders`, it sends `workspaceFolders: [{ uri, name }]` for the
workspace root and advertises the `workspace.workspaceFolders` client
capability. Servers that build their roots from workspace folders need this;
servers that ignore it are unaffected. Only `initialize` is rewritten.

Example for php-lsp:

```json
{ "workspaceRoots": ["${workspaceRoot}"] }
```

Note: the current php-lsp binary reads its roots from `workspaceFolders` (sent
automatically, see above); its `config.New` also understands a `workspaceRoots`
initialization option, but `HandleInitialize` does not wire that option in, so
it is kept here only as forward-compatible configuration. Do not set `dbPath`:
php-etymon defaults to `<user cache>/php-etymon/<sha1(root)>/php-etymon.db`,
so no override is needed. `stubPaths` and `multiRootMode` also keep the
server's own defaults.

## Routes

- `GET /api/lsp/config`
- `PUT /api/lsp/config` (partial: omitted `servers`/`trustedDirectories` keep
  their stored value)
- `GET /api/lsp/servers?directory=<abs>`
- `POST /api/lsp/trust`
- `DELETE /api/lsp/trust?directory=<abs>`
- `WS /api/lsp/ws?directory=<abs>&server=<id>`

All routes use the existing `/api` authentication middleware. The WebSocket
path is in both the URL-token allowlist (`URL_AUTH_WEBSOCKET_PATHS`) and the
private-relay allowlist (`ALLOWED_WS_PATHS`). Shared UI opens it through
`openRuntimeWebSocket` after minting its URL token.

The upgrade follows the terminal/STT discipline: pathname guard; generation
captured before any await; UI session + origin check when UI auth is enabled;
cross-site check when it is disabled; `trackLiveConnection` before
`handleUpgrade`; and shutdown removes the upgrade handler, terminates
clients, and closes the server with a bounded wait. Before upgrading it
rejects `invalid-directory`/missing server (400), unknown or disabled server
(404), untrusted directory (403), sandbox-blocked project (403), and missing
executable (404).

## Project sandbox policy

The host resolves each project's sandbox policy (the `nono` launcher chosen by
`piSandboxManager`) and passes a `sandboxForDirectory` callback to the runtime.
A non-null policy result means the project is sandboxed and language servers
must not spawn there; LSP servers are **not** executed inside `nono` in this
phase. Policy errors (thrown or rejected) fail closed and are treated as
blocked. A runtime created without the callback stays unsandboxed.

`GET /api/lsp/servers` checks the policy against the resolved realpath
directory and returns an explicit `blocked: true|false` on every server entry;
blocked entries also carry `blockedReason: 'sandbox'`. A policy failure still
answers 200 with servers blocked rather than failing the request.

On WebSocket upgrade the directory trust check runs first: an untrusted
directory is rejected with 403 `trust-required` and the sandbox policy is not
consulted. A trusted project whose policy says sandboxed is rejected with 403
`sandbox-blocked` before executable resolution, `handleUpgrade`, or process
spawn; no child is created or leaked. Allowed and unsandboxed projects keep
their existing behavior. The UI surfaces one coalesced warning toast per
directory and blocked server-name set, naming the blocked server(s) that
cannot be started in the sandboxed project.

## Child process contract

- `spawn(command, args, { cwd: <realpath>, detached: !win32, windowsHide,
  stdio: ['pipe','pipe','pipe'], env })`; never a shell and never string
  interpolation. On Windows the launch target is resolved through the existing
  executable-search helpers and `windows-command.js`; `.cmd`/`.bat` shims run
  through `cmd.exe /d /s /c` with quoted tokens and `windowsVerbatimArguments`,
  while tokens unsafe for `cmd.exe` expansion are refused without spawning.
- `env` is the inherited environment with the augmented `PATH` and the
  server's configured env, minus `ELECTRON_RUN_AS_NODE`, `NODE_CHANNEL_FD`,
  `BASH_ENV`, and `ENV`. On Windows PATH/PATHEXT lookup and configured-key
  replacement are case-insensitive, `PATH`/`Path`/`path` are normalized to the
  same value, and the dropped keys are matched case-insensitively.
- The directory must exist, be a directory, and is realpath'd before it is
  compared with the trusted list (case-insensitive on Windows).
- Socket close terminates the process tree: on POSIX the process group gets
  `SIGTERM`, then `SIGKILL` after two seconds; on Windows `taskkill /pid <pid>
  /t` runs, then the forced `/f` tree kill after the same grace period. Force
  paths (shutdown and protocol errors) skip the grace period; missing taskkill
  launches and errors are contained and fall back safely.
- Spawn failure closes `4500 server-start-failed`; an unexpected child exit
  closes `4501 server-exited`. The last 8 KiB of stderr is logged once on an
  abnormal exit.
- Every child is tracked and terminated on runtime shutdown. A malformed
  frame or a failed connection closes only its own socket and never crashes
  the server or other connections.
