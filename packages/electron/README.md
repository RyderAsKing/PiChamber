# PiChamber Desktop

Electron is PiChamber's native desktop shell for macOS, Windows, and Linux.

## Runtime

`main.mjs` starts `@pi-chamber/web/server/index.js` in the Electron main process. It runs on the bundled Electron Node, which meets the 22.19 minimum. It never probes PATH or switches runtimes. It never starts a server sidecar or manages an external coding-agent binary. Development loads the HMR UI; packaged builds load staged assets from `pichamber-ui://` while the in-process loopback server remains the authenticated API backend. Unpackaged `electron ./main.mjs` reports host Electron version `0.0`; main pins `package.json` (or `0.0.0-dev`) onto `app.setVersion` before constructing `electron-updater`.

Launch speed: the `pichamber-ui://` scheme allows V8 code caching (`codeCache` on its privileges) and windows use `v8CacheOptions: 'bypassHeatCheck'`, so Chromium keeps compiled UI code from the first launch on. A window opens in the splash background of the saved theme (`windowBackgroundColor()`), so no other color shows before the page paints. The embedded server loads the Pi SDK, `openai`, `playwright-core`, and `yaml` on first use; `packages/web/server/startup-imports.test.js` fails when a static import brings one back.

## Main process modules

`main.mjs` holds process-wide Electron setup and the startup order. Everything else has one owner:

- `desktop-context.mjs`: app identity and shared state. Import it first; it names and versions the app before `electron-updater` reads them.
- `startup.mjs`, `splash.mjs`, `local-server.mjs`, `shell-env.mjs`: choosing what to open, the page shown meanwhile, and the in-process server with its environment.
- `windows.mjs`, `window-utils.mjs`, `packaged-ui.mjs`: every window, its navigation limits and injected runtime, and the `pichamber-ui://` files.
- `desktop-hosts.mjs`, `host-records.mjs`: saved hosts, their credentials and identity checks. A credential only goes to the host it was saved for.
- `deep-link-url.mjs` parses `pichamber://` links; `deep-links.mjs` runs them, holding those that arrive before the main window is ready (`ready-queue.mjs`).
- `ipc.mjs`: every desktop command, the sender checks and `COMMANDS_SAFE_FOR_REMOTE`.
- `desktop-preferences.mjs`, `settings-store.mjs`: desktop switches and the state file.
- `app-menu.mjs` (`app-menu-template.mjs`), `tray.mjs`, `quit.mjs`, `desktop-notifications.mjs`, `desktop-updates.mjs`: the native surfaces they name.
- `open-in-app.mjs`: "Open in…", with `mac-apps.mjs`, `windows-apps.mjs` and `linux-app-discovery.mjs` per platform and `process-launch.mjs` for spawning.

Most modules without an `electron` import have a `node --test` file or smoke script; keep those free of it so they stay testable.

The preload bridge exposes only desktop-owned capabilities. Main-process handlers enforce every privileged action; remote pages do not receive local filesystem, shell, token, or host privileges. Native application-menu commands that change renderer state are delivered through preload events and handled by the full UI app; Electron roles such as minimize and quit remain main-process actions. Shell settings such as launch at login, tray behavior, keep awake, and process performance recording remain available when the local Electron window uses a remote PiChamber runtime. Electron persists install identity, host connections, local credentials, port, window state, and Windows/Linux minimize and close behavior in the PiChamber data root's `runtime-state.json`. On a new install, minimizing leaves the window in the taskbar and closing hides it in the system tray. Settings in General can configure each action separately. Only the main window goes to the tray; an additional window minimizes and closes normally. Existing installs with an explicit value for the old combined tray setting keep that close behavior until it is changed. It reads the old flat `settings.json` only until the server completes the one-time settings split.

## Process performance recording

Settings → General → Diagnostics can enable local Electron process recording. The main process samples Electron CPU and memory metrics, its Node heap, and the web-contents count every 10 seconds. It writes newline-delimited JSON under `<userData>/performance` and resumes recording after restart until disabled. Records contain aggregate process data only; they must never include session IDs, paths, URLs, credentials, prompts, filenames, or message content.

`process-performance-recorder.mjs` owns sampling and file output. The renderer may only get or set the enabled state through desktop IPC from the local Electron window, regardless of its active PiChamber runtime.

## PiChamber browser webviews

On the **This device** route the PiChamber browser shows pages in `<webview>` elements with the `persist:pichamber-browser` partition. `browser-webview.mjs` resolves a renderer-supplied `webContentsId` only to a webview hosted in a PiChamber window, never the window itself. The local-window-only `desktop_browser_capture_page` IPC command (inspect screenshots) uses it.

## Development

```bash
bun run electron:dev
bun run electron:dev:bundled
bun run --cwd packages/electron type-check
bun run --cwd packages/electron test:architecture
```

## Packaging

```bash
bun run electron:build
```

Packaging builds web assets, bundles the Electron main process, rebuilds native modules, and runs electron-builder. It stages only the web UI and native desktop resources; Pi sessions are served by the in-process PiChamber server. Local dictation uses the same in-process server and loads the packaged `sherpa-onnx` addon only in its forked STT worker. PiChamber's UI is currently English-only, so electron-builder retains only Chromium's English locale pack (`en-US` on Windows/Linux and `en` on macOS) instead of shipping every Chromium translation. The staged `resources/web-dist` is the packaged UI; build filters exclude `@pi-chamber/web/dist` from `app.asar` so those same assets are not shipped twice.

Windows desktop uses the same Pi SDK as the [Pi CLI](https://pi.dev/docs/latest): sessions live under `%USERPROFILE%\.pi\agent`, private IPC is a named pipe, and the bash tool needs Git for Windows (or another `bash.exe` on PATH), matching [Pi's SDK](https://pi.dev/docs/latest/sdk).

Desktop PNG/ICO/ICNS brand assets, the Linux hicolor icon set, web favicons, and mobile launcher/splash PNGs are generated from the PiChamber SVG mark with `bun run icons:brand`. The macOS 26 `Assets.car` catalog still requires `bun run --cwd packages/electron generate:macos-icon` on a Mac with Xcode.

GitHub Releases for this package are produced by `.github/workflows/release.yml`. Desktop artifacts are built on every release. Each platform build saves validated Actions artifacts; one downstream job then revalidates, stages the complete desktop inventory, and uploads files sequentially with bounded retries. A new release remains a draft until the workflow verifies every expected installer, package, blockmap, and applicable update manifest. A repair dispatch preserves an existing release's draft or public state while replacing its assets in place. Android artifacts are built for version tags and can be enabled on a manual dispatch; npm publication is opt-in. PiChamber does not currently publish iOS releases because Apple distribution signing is not configured. See `CONTRIBUTING.md` for the version and tag steps.

Desktop users choose **Desktop app channel** under Settings → About while the Local instance is active. The default `stable` subscription reads only the `latest` manifests. Unsigned macOS development previews are excluded from these manifests and must be updated manually. The `release candidate` subscription checks both `latest` and `rc`, then offers the higher eligible version, so it receives numbered RC builds and their final stable release. When Electron is connected to another PiChamber instance, Settings keeps **Desktop app channel** visible and also shows **Server channel**. About shows separate client and server versions, checks both update feeds, and opens the updater for whichever version is marked as outdated. The desktop preference is read and written through local Electron IPC, while the server preference is written to the active server. Browsers and the mobile app show **Server channel** too (see `packages/mobile/README.md` for the mobile app's own channel). Both preferences live in their owning host's `runtime-state.json`; invalid or missing values fall back to `stable`. The release workflow publishes separate `latest*` and `rc*` manifests so stable subscribers cannot receive an RC.

`updater-check.mjs` serializes desktop checks and downloads across windows because Electron keeps one mutable download target. Each new check invalidates the prior pending record before probing; a failed check requires another successful check before download or installation, even if an older installer remains cached. Download completion must match the selected version before it becomes installable. An absent RC release or missing channel manifest permits the other eligible feed to win, but DNS and server failures remain errors rather than authoritative no-update results. Update dialogs read the relevant Markdown sections from `CHANGELOG.md` at the selected version tag, preserving the full RC range without depending on `main`. If that file is unavailable, the updater reads the selected version's Markdown body from the GitHub Releases API, then accepts electron-updater notes only when they are plain text or Markdown; rendered Atom-feed HTML is never passed to the Markdown renderer.

### Linux distribution

Linux releases include `.deb`, `.rpm`, pacman (`.pacman`), and AppImage artifacts for x64 and arm64. The `.deb` package is the recommended choice for Debian-family distributions, `.rpm` for Fedora-family distributions, and the pacman package for Arch-family distributions. The pacman package is named `pichamber`; its dependency list is set explicitly in `build.pacman.depends` because electron-builder's default list names system libraries the bundled Electron does not use. Building it requires `bsdtar`. Package-manager installations retain Electron's normal Chromium sandbox and use the package-specific updater.

The root `flake.nix` packages the desktop app for Nix (`nix/package.nix`). It repackages the release `.deb` for x86_64 and aarch64 rather than building from source, and patches the bundled binaries against Nix store libraries. It writes `nix` into `resources/package-type`. `updater-capability.mjs` then refuses in-app updates, because the store is read-only and Nix owns upgrades. Launch at login writes `Exec=pichamber` instead of the versioned store path, so it survives upgrades and garbage collection. The store cannot hold the setuid `chrome-sandbox` that the `.deb` falls back to. So the Nix wrapper checks for unprivileged user namespaces before launching. Without them it exits with an explanation, unless `PICHAMBER_DISABLE_SANDBOX=1` asks it to add `--no-sandbox`. `nix/sources.json` names the release and its hashes. After each stable release the release workflow runs `scripts/update-nix-sources.mjs`, which reads the hashes from GitHub's asset digests, and opens a pull request with the change.

AppImages are portable and do not require installation, but the AppImage format cannot provide Electron's root-owned `chrome-sandbox` helper from a user-mounted filesystem. PiChamber therefore launches AppImages with Chromium's `--no-sandbox` compatibility mode; installed `.deb`/`.rpm`/pacman packages should be preferred when the full Chromium sandbox is required. AppImages should be copied to a writable Linux filesystem, such as `~/.local/opt/pichamber`, and kept at a stable filename if a desktop shortcut is created.

AppImages are built with electron-builder's static type2 runtime (`build.toolsets.appimage`). It links FUSE statically and needs only a `fusermount3` or `fusermount` binary, so hosts with fuse3 but no `libfuse.so.2` mount the image instead of falling back to extract-and-run. The legacy runtime extracted every launch into the same `/tmp/appimage_extracted_<hash>` directory and deleted it when any launch exited, so a second launch that handed off to the running instance removed that instance's files. If the packaged UI cannot be read from such an extraction directory, the failure page says another launch may have removed its files and asks the user to restart and install FUSE instead of suggesting `chmod +x`.

Linux AppImage updates are staged and validated before the existing file is replaced. The previous image is retained until the restarted packaged UI confirms a successful launch; a failed restart is recovered on the next launch. The updater preserves the current AppImage path so existing desktop shortcuts do not become stale.

Native Linux package installs run their privileged package command asynchronously. Polkit or sudo authentication does not block the Electron window.

macOS artifacts are unsigned development previews until Apple Developer Program signing and notarization are configured. Their filenames end in `-unsigned`, and the release workflow does not publish them to an updater channel. The public install guide documents the Gatekeeper warning and the manual quarantine workaround. When signed distribution is enabled, restore the normal artifact names, publish a macOS updater manifest, and require signature and notarization checks before release.

## Platform rules

- Keep native windows, menus, updater, deep-link, and IPC behavior in this package.
- Keep shared UI behavior in `packages/ui` and server behavior in `packages/web`.
- Background processes on Windows must use direct hidden spawns (`windowsHide: true`) and never `cmd.exe` wrappers.
- Validate both HMR and bundled UI startup after changing startup, preload, routing, or packaging.
- `desktop_notify` shows a tag-deduped (5 s) native notification; `desktop_notification_close { tag }` dismisses a shown one by tag (bounded registry in `notification-tags.mjs`). Both are local-page only and never in `COMMANDS_SAFE_FOR_REMOTE`. Clicking a notification routes to one live window via `notification-window-routing.mjs` (matching host + sessionId, then a full window on that host + directory, then main/last-active window for that host, then fallback without cross-host session emit), restoring/focusing it and emitting `pichamber:open-session` only to that target `webContents`. Windows report their active `{ sessionId, directory }` via `desktop_set_window_session` (safe for remote pages; remote pages cannot spoof `hostKey`).
- The Windows notification-area icon is `icons/tray/tray-win-on-dark.ico` or `tray-win-on-light.ico`, chosen by the taskbar's Windows mode (not the app or PiChamber theme): read from the `SystemUsesLightTheme` registry value at tray setup, because `nativeTheme.shouldUseDarkColorsForSystemIntegratedUI` reports the app mode until Electron's first native theme update, then from that property on `nativeTheme` `updated`. The Windows app icon (`icon.ico`) carries its own dark tile because an `.ico` cannot follow the theme. macOS uses template images; Linux uses the tiled `icon.png`.
- `desktop_tray_update { dockBadgeCount }` sets the macOS dock badge to the count of sessions needing input (0 clears; the renderer sends 0 while the dock-badge setting is off). A badge-only update never rebuilds the tray menu.
