# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [1.1.2-rc.3] - 2026-12-08

The third 1.1.2 candidate: a folder filter for the session list, a New session button for No folder, and fixes for math in replies, untracked files in the Git panel on Windows, and sessions that would not open.

- **The No folder header gets a New session button (#313).** In By folder, the No folder header shows the same hover New session action as a folder header, and the draft opens on No folder. Opening a new session while a No folder session is active also keeps No folder, instead of moving to the folder the sidebar has active; a project registered at your home folder still owns those sessions.
- **Filter the session list by folder (#315).** In Threads, By folder, and Timeline, a Filter by folder button beside Search narrows the whole list to one folder or No folder: pinned, working, recent, snoozed, and archived sessions, and search results. A pill under the toolbar names the active folder and clears the filter, and the choice is remembered per device. The phone sessions drawer drops its close button, which made room for the filter; the drawer still closes from the dimmed area, a swipe, or Escape.
- **Untracked files show their diff on Windows (#310).** Opening an untracked file in the Git panel showed "Failed to load diff" whenever git printed a warning, such as `LF will be replaced by CRLF` with `core.autocrlf=true`, the default on Windows. The diff now loads, without the warning in it.
- **Sessions with a line separator character open again (#311).** A transcript holding a raw U+2028, for example from mail text in a tool result, was taken as broken: the session left the sidebar and its chat never opened, although the file was fine. Transcripts are now split on newlines only, as Pi does. A transcript that really cannot be read keeps its row and shows "Session file could not be read" in its chat, and it can still be deleted.
- **`\(...\)` and `\[...\]` math renders again (#312).** Replies with this math showed `[object Promise]` where each formula should be. Settled replies draw them with KaTeX again, and while a reply streams the math shows as its source. A `\[...\]` inside a sentence is drawn in place, and one inside a code span stays code.

## [1.1.2-rc.2] - 2026-12-07

Two more fixes on top of 1.1.2-rc.1: Files in a session that does not work in a folder, and the Chat error card after deleting the open session.

- **Files works with Don't work in a folder (#306).** In a new session set to Don't work in a folder, clicking a folder in the Files panel did nothing, and opening a file answered "Outside workspace file access requires a grant". Files, the terminal and git now get your home folder itself for those sessions, so folders and files open.
- **Deleting the open session no longer shows Chat error (#305, #307).** Deleting the session you had open could replace the chat with a Chat error card saying `Minified React error #185`. The deleted session kept taking the selection back from the next one until the page gave up. A deleted session can no longer be selected again.
- **The Chat error card says what failed (#305, #307).** Its Error details now hold the full stack, the same is written to the browser console in every build, and the card no longer blames a network issue.

## [1.1.2-rc.1] - 2026-12-06

The first 1.1.2 candidate: the desktop terminal on a remote server, the Files tree at `/`, and a Nix flake for the desktop app.

- **The desktop terminal opens on a remote server (#296, #299).** After the desktop app connected to another server, the Terminal panel could stay blank: it asked that server to start in a folder from the previous one, such as a Windows path on a Linux host, and the server refused. A new-session folder is now remembered per server, a server no longer stores or returns a last folder it does not have, and after a restart the app waits for the server's own home folder instead of settling on `/`. The terminal's sign-in token is also requested from the server the window is connected to, so the terminal keeps working after the app restarts on a remote server.
- **Folders open when Files starts at `/` (#300).** With the file tree rooted at `/` or at a Windows drive such as `C:/`, clicking a folder did nothing. Folders now open, files in them open, and change marks and the changed-files list work at those roots, in the Files panel, the sidebar tree and on phones.
- **Pages load from an install under a dot folder (#299).** A server installed under a folder whose name starts with a dot, such as `~/.bun` or `~/.local`, answered 404 for page addresses like `/settings/appearance` on reload. They now load.
- **A Nix flake for the desktop app (#298, #304).** `nix run github:RyderAsKing/PiChamber` starts the desktop app on NixOS by repackaging the release `.deb` for x86_64 and aarch64 Linux. A Nix install leaves updates to Nix, so the in-app updater says to update through Nix, and launch at login starts `pichamber` instead of a versioned store path. The flake follows stable releases: each one opens a pull request that points it at the new packages.

## [1.1.1] - 2026-12-06

Fixes for Bun global installs, Windows icons and home-folder sessions, plus clearer install docs and security reporting. Includes everything from 1.1.1-rc.1.

- **Bun global installs start again (#290).** `pichamber serve` could exit at startup with `Cannot get schema for 'AlgorithmIdentifier' target` when Bun's global install left several copies of a package that passkeys use. The package now ships its own built copy of the passkey library, so passkeys work whatever the install looks like. If that library ever fails to load, the server still starts, and passkeys answer with a message to sign in with the password.
- **Windows icons are visible on light taskbars (#288).** The app icon, used by the installer, the taskbar and the window, now sits on a dark tile instead of a bare white mark that faded into light backgrounds. The notification-area icon follows the Windows mode: white on a dark taskbar, dark on a light one, and it switches when you change modes.
- **A project at your home folder owns your home sessions (#291).** Sessions started in your home folder, which is where `pi` usually runs from, could never belong to a project. A project registered at the home folder listed nothing, and By folder put your whole home history under No folder. A project registered at the home folder itself now owns those sessions everywhere: the sidebar, the switcher, the header, the command palette and the phone widget. With such a project, the composer offers it instead of Don't work in a folder. Without one, nothing changes.
- **Security reports go through GitHub (#295).** `SECURITY.md` named an email address that did not work. Report a vulnerability privately with GitHub's Report a vulnerability form on the repository's Security tab; the issue form's security link opens it directly.
- **The npm package states its license (#295).** `@pi-chamber/web` now declares MIT and ships the `LICENSE` file, so npm shows the license.
- **A clearer error on an old runtime (#295).** Bun installs the package without checking the Node or Bun version it needs. When `pichamber serve` finds no supported runtime, the error now also names the runtime the command is running on, such as Bun 1.3.0.
- **`--relay` is out of the help (#295).** The private relay is not offered, so `pair`, `connect-url` and `serve` no longer list `--relay`, and the docs no longer mention it. Scripts that pass it behave as before.
- **Install and quick start docs (#295).** The quick start now says to add a provider, since a fresh server shows No models found. The install guide says to check `bun --version` before installing, and how to get past SmartScreen for the Windows installer, which is not code-signed.
- **One Android build per release (#295).** Releases listed the Android app twice for every build, once as `app-release`. Only the versioned `PiChamber-<version>-<build>-android` files are uploaded now.

## [1.1.0] - 2026-12-04

The plugin release. 1.1.0 replaces the planned 1.0.8 and includes everything from the 1.0.8 and 1.1.0 release candidates since 1.0.7: plugins (Visuals and Sub-agents), Browse and Install for Pi packages, one API for extensions to add controls, panels, cards and views, per-project sandboxing with nono, theme tiles and wallpapers, phone pairing through a reverse proxy, an Arch Linux package, and Pi 1.7.0. One change breaks extensions that call `ctx.ui.form` or `ctx.ui.openUrl`.

- **Plugins: Visuals and Sub-agents (#258).** PiChamber can now ship features of its own to the agent as plugins, which are Pi packages bundled with the app. Two come with it, both off until you turn them on in Settings → Extensions & Plugins, so a default install adds nothing to the prompt. Visuals lets the agent answer with an HTML page drawn in the chat (`render_html`), and show two to six variants for you to pick from (`render_choices`): you see one variant at a time at the chat's full width, switch between them, choose one and can add a note. Sub-agents lets the agent hand tasks to separate Pi runs, each shown as a card that opens the run on its own, with a switch in the composer to turn it off for one session. Each plugin's page lists the tools it adds and what they cost in tokens.
- **Browse and install Pi packages in Settings (#261).** Settings → Extensions & Plugins has a Browse button that searches the Pi packages on npm, the same list as Pi's package gallery, with a short featured list kept in the PiChamber repo above popular ones. An Enhanced for PiChamber filter shows packages whose authors say they add PiChamber-only features with the PiChamber plugin SDK, and each package has a page with what it adds to Pi, its maintainer, license, downloads and links. Install asks whether to load the package in every project or only this one, warns that it runs as code with Pi's access, and runs `pi install` in the background. Installed packages show their version under Pi extensions, with Update to X when npm has a newer one (unpinned npm packages only). PiChamber's own plugins never show as results: a search that matches one shows it with its switch, since it is already here. No registry is hosted by PiChamber; searches go from the PiChamber server to npm, and only package metadata is read (`marketplace`, `PICHAMBER_NPM_REGISTRY_URL`, `PICHAMBER_FEATURED_URL`).
- **Turn Pi extensions on and off in Settings (#258).** Settings → Extensions & Plugins lists your Pi packages and extensions, Global and for This project, with a switch for each and a Remove action for packages. It does what `pi config`, `pi list` and `pi remove` do, and writes the same Pi settings files.
- **Breaking for extension authors: one API on `globalThis.pichamber` (#258, #265).** Everything PiChamber adds for a Pi extension now lives on `globalThis.pichamber`, which plain Pi does not define, so Pi's `ctx.ui` holds only what Pi defines and a method Pi adds later cannot clash with ours. The calls are `pichamber.choose`, `pichamber.form`, `pichamber.openUrl`, `pichamber.card`, `pichamber.control` and `pichamber.panel`. Each takes the tool or handler `ctx` first, returns a promise, and rejects bad input with a `TypeError`. `pichamber.apiVersion` is the one version number (1); it rises only for a change that breaks extensions, so test for a function (`if (pichamber?.card)`) rather than compare versions. Types ship as `pichamber.d.ts` in `@pi-chamber/web`. For people using PiChamber nothing looks different, and cards already saved in sessions still show. If you wrote an extension against 1.0.6 or 1.0.7:
  - `ctx.ui.form(title, fields)` and `ctx.ui.openUrl(url)` are removed. Call `pichamber.form(ctx, title, fields)` and `pichamber.openUrl(ctx, url)` after checking that `globalThis.pichamber` exists. The dialogs and their answers are unchanged.
  - `pi.appendEntry('pichamber.ui', card)` is now `pichamber.card(ctx, card)`. The old entry still renders, and so do cards saved before.
  - `pichamber.version` is now `pichamber.apiVersion`. Detect PiChamber with `globalThis.pichamber`; `__PICHAMBER__` is still set but no longer documented.
  - A card's buttons run the extension's command at once, also while the agent works, and add nothing to the transcript, as composer controls do. A command the extension did not register is refused with a short error instead of being sent to the model.
- **Pi extensions can put controls in the composer (#258, #265, #278).** An extension declares a toggle, a cycle, a menu or an action button with `pichamber.control(ctx, control)`, called from `session_start` and from its command handlers, and each control runs one of the extension's own slash commands. A menu takes separators and disabled items, and a cycle over three options opens a list. The controls sit in the composer footer on desktop and in a sheet on phones, and they work in a new session before the first message is sent.
- **Extensions can add panels (#278).** `pichamber.panel(ctx, panel)` puts a live panel on the context rail, drawn from blocks (sections, item rows that open a detail, actions) or from the extension's own HTML page in the sandboxed frame. A panel lasts as long as the session runs and is not saved, so an extension declares it again at `session_start`.
- **A tool call can draw its own view (#278).** A tool result with `details.pichamber.view` shows as blocks or as a page between the turn's activity and its reply. The view appears when the call finishes. On desktop it has Open in panel; phones have no side panel, so there a row or the page's own link opens the panel as a sheet.
- **Cards update in place and hold more (#278).** A card with an `id` replaces the earlier card with that id. A card can show a `steps` block, or up to 50 `blocks` checked like a panel body.
- **Extension pages get standard parts (#278).** A page can use `pc-status`, `pc-row`, `pc-markdown` and `pc-working`, reads the MCP Apps theme variable names, and its frame opens at its last height.
- **Sub-agents and Visuals use the same public calls (#278).** The Agents tab is now an ordinary extension panel. Run cards and that panel draw only the calls the bundled Sub-agents plugin made. A `subagent` tool from another extension shows as a plain tool call unless it sends its own `details.pichamber.view`.
- **A subagent call says what it did (#278).** It reads as the agents it started, or as a list or status lookup. The turn summary counts only calls that started agents, so a two-agent chain reads "2 sub-agents" where it said 1.
- **Extension screens look like a terminal, in your Pi theme's colours (#241).** Components an extension draws with `ctx.ui.custom()`, such as the permission prompt from `@gotgenes/pi-permission-system`, sat on the chat card with Pi's colour names mapped to PiChamber's own: borders were faint, the accent was near-black in the light theme, and the selected row was grey. They now draw on a terminal screen with the Terminal panel's colours, and Pi's colour names take the colours Pi would use: Pi's default theme follows PiChamber's light or dark mode, and a theme you set in Pi keeps its own colours and background. Tool and message renders, widgets and statuses use the same colours on PiChamber's background; extension dialogs and notices are unchanged. The inline surface's footer now says where keys go and offers to send them there, has Copy text, and a Show key buttons toggle that adds the Esc, Tab, arrow and Enter bar for mouse users. A new Settings → Sessions → Extension interface setting can tell extensions there is no terminal (Standard dialogs), so those that check use Pi's clickable dialogs instead (`extension-palette`, `extensionPalette`, `SurfaceFooter`, `extension-ui-mode`).
- **Extension dialogs show the whole request (#234).** Extensions often pack a whole request into a dialog's title, such as a permission prompt with the full command it asks about, and the dialog squeezed it into one uppercase line cut off at the edge. A title's first line is now a small label and the rest shows below it in full, keeping its line breaks and colours, and scrolls when long; a one-line title shows under an Extension label. Select options wrap instead of being cut off, with a radio mark on the highlighted one and its number key. The label row collapses the dialog to one line, and while collapsed only Esc answers it. The dialog now has the composer's look, and its dismiss button reads Esc. Extensions that draw their own prompt with `custom()`, such as `@gotgenes/pi-permission-system` in a TUI, are unchanged (`ExtensionPromptDock`).
- **Extension notices appear where they arrived (#259).** A notice an extension raised while the agent was working was drawn above everything the turn had produced, right under your message, so new notices piled up above the work instead of at the bottom of the feed. Each notice now sits between the tool steps it arrived between, or among the replies, and later output appears below it. When the turn's activity is collapsed, its notices show just below it. Notices raised while nothing runs are unchanged (`placeTurnNotices`).
- **Extension statuses sit right above the composer (#263).** The pill with an extension's statuses (for example a mode indicator) now comes below the folder, branch and changes row instead of above it, so the changes summary stays at the top and the status sits next to the box it describes (`ExtensionStatusStrip`).
- **The composer follows an extension's mode switch (#264).** When an extension command changes the session's model or thinking (a mode command such as `/balance`, typed or from a composer control), the composer now shows that model and level, even if it was holding a model you had picked but not sent, and even when only the thinking level changed. Before, the composer kept your unsent pick, and the next message switched the session back to it (`session.model` `source: 'extension'`).
- **Show an extension overlay your screen hides (#280).** An extension can keep an overlay off screens below a size it picks (`visible` in its overlay options), which on a phone left a prompt you could only dismiss with Esc. The row above the composer now has Show: the overlay is drawn at your screen's width, takes taps and the key bar like any other, and Hide on its title puts it back. An overlay the extension hid itself stays hidden. The row now reads "is hidden at this screen size".
- **Sandbox a project's agents with nono (#250).** A project can now run its Pi sessions inside [nono](https://nono.sh), so its agents reach only that project's folders and worktrees, the extra folders and hosts you allow, and the model providers you are signed in to. It is off by default; turn it on per project in Settings → Projects → Sandbox, or set a default for all projects. It runs on Linux and WSL2 with Landlock and on macOS with Seatbelt, and needs nono 0.82.0 or newer on the server machine. Each sandboxed project gets its own Pi session daemon, started on demand and stopped after 10 idle minutes; unsandboxed projects keep the single daemon as before. If the sandbox cannot start, the project's sessions stay readable but new turns are refused with the reason, and never fall back to running unsandboxed. Only the agent is sandboxed: the terminal, Git panel, GitHub features and Server browser run outside with your normal access. Settings shows the nono profile in use and lets you customise it. Session rows and the chat header say Sandboxed. See the Sandboxing docs page for what stays outside.
- **Visuals pages sit straight in the reply (#260, #262).** A page the agent draws with `render_html` sits in the reply column on the chat background, lined up with the reply text, with no frame or backdrop of its own, so it sits on any wallpaper too. It grows to its whole content instead of scrolling inside a box, and uses the theme's colour scheme. Its More (Copy HTML, Download page) and Expand buttons appear at its top right on hover; on touch screens they sit in a row under the page, and the Page/Code switch is in the expanded view. The tool tells the agent to leave out outer cards and title banners, keep labels small and muted, and colour a single series with one colour (`--pc-c1`), using its shades (`--pc-shade-1` to `--pc-shade-4`) for ordered values and at most three hues for separate series. `render_choices` keeps its frame, switcher and 560 px cap.
- **Visuals shows a page's code like the Files panel (#278).** The Code tab of an expanded page is highlighted, has line numbers, and wraps long lines.
- **Themes are picked from tiles, one per theme (#262).** Settings → Appearance → Theme now shows a pill for each theme (PiChamber, Flexoki, Nord and so on), with a small swatch of its colours, instead of separate Light theme and Dark theme menus. Picking one sets both its light and dark versions, and Mode (System, Light or Dark) above it chooses which one shows; each swatch shows the version the mode is showing. Five show at first, with the current theme among them, and Show all lists every theme. Custom themes pair up by name, and one with only a light or dark version says so.
- **Wallpapers for the new-session screen (#262).** Settings → Appearance → Wallpaper shows a still swatch for each choice: None, Dither, ASCII, Halftone, Strands, and Grain. The patterns are drawn faintly in the theme's text colour (about half as strong on light themes, where dark ink shows more), kept clear around the title and composer, and run to the bottom edge on desktop. On phones, where the composer is a bar along the bottom, they fade out above it (drawn into the canvas, so no CSS mask can leave a strip unfaded). With Moving wallpaper on (the default), they drift slowly at 6 frames a second. In Chrome each one adds roughly 1 to 2% of one core while the new-session screen is open. The wallpaper is drawn for the whole window and centred on the chat, so opening or resizing a sidebar or panel slides it along without a redraw; resizing the window redraws it once, when the resize stops, without stretching it in between. They stay still when the system asks for reduced motion and stop in hidden tabs; Grain never moves. You can also upload your own PNG, JPEG or WebP picture. The browser scales it to at most 2560 px and re-encodes it, then the server stores it (`/api/wallpaper-image`) so every device shows it. With Show behind the pattern on, it shows dimmed on its own with None, or fainter under any pattern, which then takes its colours at a gentle strength (lighter still on light themes); Dither, ASCII and Halftone also trace its light and dark, with the pattern's bands still drifting through. Show in open sessions (off by default) also puts the wallpaper at the top of open sessions: still, whatever Moving wallpaper says, at a quarter of its strength, and faded out well above the messages and composer. Each wallpaper is drawn after the page shows and fades in, and the last few drawn are kept, so going back to a session or the new-session screen shows them at once instead of redrawing. The wallpaper is off by default and saved on the server with the other appearance settings (`draftWallpaper`, `draftWallpaperMotion`, `draftWallpaperPicture`, `draftWallpaperInSessions`, `draftWallpaperImageVersion`).
- **The composer has no border (#262).** The message box (and an extension prompt in its place) is set off from the page by its fill and a soft shadow instead of an outline.
- **A lighter composer (#262).** On desktop the composer card uses the input-area surface instead of the darker divider grey, and rests a little shorter. The folder, branch, New worktree and changed-files row stays above it. The extension prompt that takes its place matches it. Phones keep their layout and get the same fill.
- **A turn says what it did in one line (#262).** The `Worked for` line above a finished reply now adds what the agent's tools did, such as `2 files read · 1 search · 2 files edited · 2 commands`, and `1 error` in red when calls failed. Files read or edited twice count once. The whole line opens the turn's activity. Shell rows mark `Exit code 1`, `Output truncated` and `Not sent to the model` in small text instead of coloured pills; only a failure is red.
- **Hover, pressed, selected and border colours come from each theme's text colour (#262).** Every theme now gets the same steps (for example 6% of the text colour for hover on dark themes), and they look the same on the page, the sidebar and cards. A theme's own tinted selection colour is kept, and text colours are unchanged. The terminal's unfocused selection colour is valid again for themes whose selection has transparency (`withInkStates`).
- **Reply text is 14 px on desktop (#262)**, as on phones, with the same 24 px line height.
- **Opening a session fades its messages in (#262).** Going from the new-session screen to a session used to blank the whole chat, composer included, for a moment and then show the messages at once. The composer now stays in place, and the messages fade in after they are drawn, so the fade is not cut short. The loading logo shows only when a session takes longer than 0.4 s.
- **One working mark (#278).** Every spinning loader and refresh icon now draws the grid the agent's working line uses.
- **No divider above the sidebar shelves (#262).** Snoozed and Archived sit at the bottom of Threads, By folder and Workspace without the line above them (`SessionShelfStack` callers).
- **More even spacing in sidebar session cards (#257).** A card's details line sat tight under its title while cards sat far apart, and headings like Recent floated as far from their list as cards sat from each other. The gaps are now even, and the Snoozed and Archived headings no longer paint a full-width fill on hover.
- **The starter + appears only when there is a prompt template to pin (#262).** With none left to add, the new-session screen shows only its starters; prompt templates are written in Settings → Prompt templates (`DraftPresetChips`).
- **A clearer unlock screen (#284).** A server with a UI password now asks for it on a screen that names the server, shows the password on request, and says what each option does. "Trust this device" is now "Stay unlocked on this device for 7 days", which is what it always did; without it you are signed in for 12 hours. The lock screen's Add passkey always failed, because the server only registers a passkey for a signed-in session; it is now "Add a passkey after unlocking", which signs in and then registers one. A device with a passkey gets Unlock with passkey first. The tunnel, unreachable-server and too-many-attempts screens use the same layout with new wording, and on desktop the last two offer Switch server.
- **Pair phones through a reverse proxy (#272).** Set `PICHAMBER_PUBLIC_URL` (or `pichamber serve --public-url`) to the address your proxy serves PiChamber at, such as `https://pichamber.example.com`. Pairing links and the Add a device QR code put it first, phones keep it when they refresh their saved addresses, and Settings → Remote access shows it as Public address. Before, a server in Docker advertised only its container address, which phones cannot reach, so pairing failed. Without the setting, a QR code made from a browser that opened PiChamber through the proxy now also leads with that address. Local network addresses stay after it as fallbacks. The value must be the site root. `serve`, `startup enable` and `restart` refuse one PiChamber cannot use, and `restart` checks it before stopping the server. The desktop app ignores a bad value with a warning (#271).
- **A public URL needs a UI password (#274).** A `PICHAMBER_PUBLIC_URL` (or `serve --public-url`) whose host is not loopback means a reverse proxy publishes the server, even one bound to loopback, so `serve`, `startup enable`, `restart` and the server itself now refuse it without a UI password, as they do for a LAN bind. Set `PICHAMBER_ALLOW_UNAUTHENTICATED_LAN=true` only if the proxy authenticates users itself. The desktop app ignores the setting with a warning instead.
- **Settings → About shows the address you actually use (#274).** Instance URLs listed only `http://localhost:<port>/`, which behind a reverse proxy or a Docker port mapping leads nowhere. It now lists the configured public URL, then the address this browser or phone reached the server at (#273).
- **Terminal and other WebSockets work behind a proxy that rewrites `Host` (#274).** PiChamber accepts pages and WebSockets from the configured public URL, so a proxy that sends the upstream address as `Host` (and no `X-Forwarded-Host`) no longer gets `Invalid origin`. Passkeys still need the public hostname in `Host` or `X-Forwarded-Host`, because they are tied to the host the request names. Requests to the public URL are not locked out while a managed tunnel is active either.
- **Docker no longer offers its container address to phones (#274).** Inside a container the interface address (such as `172.17.0.2:3000`) is the container's own, so pairing links, the address refresh and `pichamber pair` leave it out (unless a browser opened PiChamber at it), and Remote access says Local network is Not detected and points to `PICHAMBER_PUBLIC_URL`. Paired phones and desktop hosts also keep the address they connected through when they refresh their saved addresses, and learn an https public URL; the desktop app saves one only after it answers.
- **The reverse proxy guide's Nginx sample works (#274).** It set headers inside each location, which made Nginx drop `Host` and `X-Forwarded-*` there, so the terminal and dictation failed with `Invalid origin`; the server browser and previews had no WebSocket upgrade at all. The sample now sets every header once, with `$http_host` so a non-default port survives, and the guide covers `PICHAMBER_PUBLIC_URL`. `serve` and `status` print the public URL.
- **An Arch Linux package (#238).** Releases now include a pacman package for x64 and arm64 (`PiChamber-<version>-linux-x64.pacman` and `-linux-aarch64.pacman`), installed with `sudo pacman -U`. pacman pulls the libraries it needs from the Arch repositories, and the in-app updater updates it with `pacman -U` like the `.deb` and `.rpm` packages. The package is named `pichamber`.
- **GitHub works on Windows (#235).** The GitHub panel reported the GitHub CLI as missing on Windows even with `gh` installed and on `PATH`, because the lookup appended every `PATHEXT` extension to the name it was given and so searched for `gh.exe.com`, `gh.exe.exe` and so on instead of `gh.exe`. A command that already carries an extension is now looked up as written. Signing in was broken too: `gh auth status --json hosts` returns each host as a list of accounts, and the parser spread that list into a single object, so a signed-in host read as signed out with no login and no scopes. It now reads the list, the `login` field current `gh` sends, and its comma-separated `scopes` string. A rejected token no longer reads as signed in either: `gh` still exits successfully in JSON mode and still sets `active: true`, so `state` decides. A host with several accounts reports only the active one, the account whose token `gh auth token` returns, instead of one row per account (`executable-search`, `gh-cli`).
- **Downloads and file previews work in the mobile app (#269, #270).** Images and PDFs in the Files panel load in a QR-paired app: `/api/fs/raw` accepts the short-lived link token again, for GET only, and SVG files from that route run sandboxed so they cannot read it. In the Android app, Download, Save file and every export (Files panel, session Markdown, tables, diagrams, Visuals pages, Server browser downloads) go into the phone's Downloads folder with a short "Saved … to Downloads" message, as a browser download would; a second file with the same name is saved as `name (1).ext`. Android 9 and older have no Downloads folder for apps, so they use the share sheet, as iOS does. The Files panel also has Share beside Save file, for sending a file to another app. HTML previews in the Files panel still do not load in the app.
- **The mobile app stays signed in after a restart (#268).** An app paired by QR code showed "Unable to reach server" after it was closed and reopened, until the server was picked again. The saved server came back without its token, so every request went out unauthenticated. The app now restores the token before it loads anything, and if that fails, the startup check applies it and loads again. Apps that signed in with a password were not affected, because their session cookie still worked.
- **The mobile app reconnects to a server saved without a token (#285).** A phone connected to a server with no UI password, or signed in with a password, showed "Can't reach" after the connection dropped and never got past it: Retry and the background retries gave up before trying the server, because the connection had no saved token. They now try it the way picking it from the server list does, so the app reconnects once the server answers. A server that answers but refuses the login now opens the login screen instead of retrying forever.
- **Phone keyboards help in the chat composer (#277).** Autocorrect and sentence capitals are on for a normal message. Shell mode keeps both off, so a command stays exactly as typed.
- **Pi 1.7.0 (#283).** PiChamber now runs Pi coding agent 1.7.0 (was 1.5.0), with GPT-6.2 Sol and Astra, more provider failures retried automatically, `!!` commands kept out of the context estimate, and Pi's telemetry removed. The find tool's path patterns are now relative to the search folder, so `src/*.ts` no longer matches `pkg/src/a.ts`; use `**/src/*.ts` for any depth. Extensions that change a component's `render()` output in place must copy it first. Sandboxed projects keep working: Pi 1.7 locks `auth.json` to read it, which a sandbox cannot do, so their sessions now read it through Pi's read-only store. Other dependencies move to their latest patch and minor releases, including the terminal's `bun-pty` 0.4.11, which no longer treats a briefly interrupted read or write as the end of the terminal.
- **Links to files in chat open them (#281).** A reply that links a file with a `file://` URL, a Windows path, or a plain path now opens it in the Files panel, with images and PDFs previewed and other files offered to save. Before, `file://` links did nothing and path links opened a broken browser tab. The web server only reads files in the session's project, so a link to a file elsewhere shows a toast naming it; the desktop app on its own machine still opens those. A missing file says File not found, and on a phone a toast says chat can't open files there (#279).
- **Server browser downloads show progress and can be saved to the server (#255).** A file downloaded in the Server browser was kept on the server under an id with no name or extension, with no progress, no cancel, and no way to put it in the host's `~/Downloads`. Downloads now appear in a Downloads list under the page with live progress and a Cancel action, and wait in a temporary folder under their real names. A finished file offers Save to this device, Save to server (into `~/Downloads`), and Copy path. Save to this device now uses the share sheet on Android and iOS, where the old download did not work.
- **Copy the snippets file path (#256).** The Snippets settings page has a button beside the search field that copies the server path of `snippets.json`, so you can point an agent at it to copy custom snippets over.
- **The model selector shows the model a session is really on (#240).** After a failed turn on one model, reverting to that message and picking the previous model again kept sending to the failed model: the selector showed the new choice while every message came back with the old model's error, until a third model was picked. A session's reported model and thinking level were taken from its last assistant message instead of the live session, so after a revert the app believed the session was already on the model it had just left and skipped the switch. Both now come from the live session, and the last assistant message is used only when the session reports none.
- **Archiving keeps a session's date (#239).** Archiving or unarchiving a session set its last-active time to now, so after auto-archive ran over old sessions, Timeline listed them all under Today, and any view that sorts by recency moved them to the top until the page reloaded. Archive and unarchive now change only the archived mark and its archive time, including Undo, auto-archive, a failed archive put back, and an unarchive when sending to an archived session. The Archive view and Archived shelf still sort by archive time (`pi-session-store`, `pi-session-catalog`).
- **Saving a provider on a fresh install no longer breaks the Providers page (#253).** On a fresh install, saving a custom provider before sending any message made Settings → Providers fail with an error that Retry never cleared. The daemon rebuilt its runtime and tried to reopen a session file that Pi had not written yet. It now starts a fresh session when that file does not exist.
- **Back no longer strands the desktop app on its logo (#254).** In the desktop app, the mouse Back button, Back in the menu, or Ctrl+[ could load the startup splash, which showed the PiChamber logo until the app was restarted. The window now clears its navigation history once the app has loaded. In the Server browser, the mouse back and forward buttons now move only the streamed page and no longer take PiChamber back as well.

## [1.0.7] - 2026-11-12

An Esc button for extension overlays, a fix for stray "Awaiting first prompt" sessions, and project icons in colour since 1.0.6.

- **Switching folders no longer adds "Awaiting first prompt" sessions (#231).** Loading a folder's models, skills, and extensions started an empty Pi session for it, and the session list showed it as a new untitled session. Those sessions now stay out of the list until they hold a prompt or a name, even when an extension adds a message to them; a session you create still shows before its first prompt.
- **Project icons are always in colour (#230).** A project's icon and its first-letter mark now show their own colours everywhere, not only while an agent is working in the project. Sessions still show when an agent is working (`ProjectIcon`).
- **Extension overlays get an Esc button instead of Close (#232, #233).** The Close tab on an extension surface removed it without telling the extension, so one that tracks its overlay still thought it was open: after Close, pi-btw's `/btw` did nothing until PiChamber restarted. The tab is now an Esc button that presses Esc for you, Pi's own key for closing, and the extension closes the overlay the normal way. Each press is one Esc and does what Esc does in Pi's terminal: if it only stops a running answer or asks you to confirm, the overlay stays until you press again or answer. The Esc reaches only that extension, never the session's turn. A component that takes no keys at all is closed at once. One that takes keys but ignores Esc stays open however often you press, as in Pi's terminal, until the extension closes it or the session closes or reloads (`extension-custom-host`, `ExtensionSurfaces`).

## [1.0.6] - 2026-11-11

The Threads sidebar view with Snoozed and Archived shelves, Archive and auto-archive, extension UI in the chat, open requests and the Server browser, shell commands from the composer, a new Add folder dialog, update channels on every runtime, cross-site request protection, project icons, and a round of interface polish since 1.0.5.

- **Threads sidebar view, and shelves in every folder view (#223, #226, #229).** A new Threads view (Settings → Appearance → Sidebar view) lists sessions from every folder by state instead of by folder, under the same headings as Timeline: Pinned, Working, and Recent, with collapsible Snoozed and Archived sections at the bottom whose sessions read quieter. Snooze hides a session until later today, tomorrow, or next week; it comes back marked Woke, or sooner if it needs your input. Archived lists the most recently archived sessions first, 10 at a time with Show more, and keeps the open session in view. A collapsed Snoozed or Archived section shows only its heading and count, even for the open session. On desktop, drag a session to Pinned and back to the list. By folder uses the same Pinned section and Snoozed and Archived shelves, so folders show only current sessions without Show more; folder names are medium weight, and a collapsed folder shows its session count. Workspace has an Archived shelf too, holding the selected folder's or worktree's archived sessions. The open session's title is now medium weight in every view, and session titles keep to one line. Shelf state is stored by the server in `pi/session-shelf.json`, so it is the same on every device (`SidebarThreadsList`, `SessionShelfStack`, `useArchivedShelfItems`, `sessionShelf`, `session-shelf-store`).
- **Archive and auto-archive (#226, #229).** The hover Archive button (Shift makes it Delete) and the row menu archive a session without a confirmation, and a toast names the session with Undo, which unarchives the same sessions and restores their pins. Archiving a session archives its forks with it. Archived sessions move to the Archived shelf. A search shows archived matches in place with muted titles, and Timeline, now listed under Legacy views in Settings → Appearance, shows every session. Unarchive is in the row menu. Sending a prompt, steer, follow-up, or command to an archived or snoozed session brings it back. Settings → Sessions has Archive and delete: Auto-archive archives sessions idle for N days (7 on a new install, 0 turns it off) and Auto-delete deletes archived sessions N days after they were archived (off by default). Pinned, working, waiting, open, and snoozed sessions are never auto-archived. Installs with the old retention settings keep their meaning: archive after N days stays N days, and delete after N days becomes archive after N and delete 30 days later. The passes run in an open client, 10 seconds after load and hourly, with no toast; Run now is in Settings. They reach sessions in every folder that holds them, including removed worktrees and folders that are no longer projects, which the session daemon now lists and deletes. Sessions settled in a 1.0.6 release candidate become archived (`sessionArchive`, `sessionShelf`, `useSessionAutoCleanup`, `session-shelf-store`, `ui-settings-store`, `SessionRetentionSettings`, `session-daemon`).
- **Extension UI in the chat (#216).** Pi extensions that call `ctx.ui.custom()` now work in PiChamber. Before, the call did nothing: `/btw` from pi-btw printed that it cannot open outside Pi's TUI, and a tool that asked through `custom()`, such as `question`, ended its turn without asking. The session daemon runs the component and the chat draws it. Inline components take the composer's place and keep the draft, which comes back when they close. Overlays float over the chat with a Close tab. A capturing overlay dims the pane and takes the keyboard. ANSI colours, links, wide characters and block graphics render, so pi-doom draws. Touch screens get a key bar with Esc, Tab, the arrows, Enter and the phone keyboard. The device that acted last sets the size, and other devices scale the frame to fit. A running extension command keeps the session busy, so new messages queue until it returns. Extensions now see `ctx.mode === "tui"` where they saw `"rpc"`, so Pi's `/mcp` opens its interactive manager. Extensions that used `mode === 'rpc'` to detect PiChamber should check `PICHAMBER=1` instead. Keyboard shortcuts from `pi.registerShortcut` are still not routed (`extension-custom-host`, `ExtensionSurfaces`).
- **Open requests reach your device (#207).** A page that an agent command or extension opens, through `$BROWSER` (`gh … --web`, `vite --open`) or `ctx.ui.openUrl`, used to open a browser on the server, where nobody using PiChamber from another device saw it. The URL now goes to your devices, and each one asks before opening it. Server-local pages open in the PiChamber browser, and other pages open in the device's own browser. When no device is connected, the original `$BROWSER` handles it as before.
- **Server browser (#207, #213).** Browser pages have a route. Server runs the page in Chrome on the server machine and streams it to the device, so `localhost:<port>` works from any device over LAN, Tailscale or a tunnel. This device loads the page on the device itself: a native webview in the desktop app, an iframe elsewhere. Server is the default except in the desktop app connected to its own server. The Server route needs Chrome or Chromium on the server (`PICHAMBER_BROWSER_CHROME`, `CHROME`, `PATH`, or the Playwright cache); PiChamber never downloads one. It runs on `playwright-core`: frames are sharp on HiDPI screens, input keeps working while a page loads, a crashed page reloads, titles set after load reach the tab, popups open as their own Browser pages and keep `window.opener`, and uploads stay in memory (50 MB per file chooser answer). A public page cannot load a server-local or private address in a page or frame, by link, script or redirect. Scrolling streams lighter frames and sends a sharp one when it stops (`server-browser/DOCUMENTATION.md`).
- **Shell commands from the composer (#208).** Typing `!` at the start of the composer switches to shell mode, and sending runs the command in the session's working directory through Pi, as `!cmd` does in the Pi CLI. Shell mode used to send the text to the model as a prompt. Output streams into a Shell row in the transcript with a Stop button. The transcript scrolls with it, and the output box keeps its newest lines in view until you scroll up inside it. The finished command is saved in the session like the Pi CLI's. `!!` runs a command whose output is not sent to the model, and the composer and the row both say so. A command run while the model is responding finishes right away but joins the conversation when the response ends, and the row says so. Extensions that handle `user_bash` can replace the command's output. Output over 50 KB shows its last 50 KB; the desktop app on the same machine also shows the path to the full output. Double Escape stops a running command first. The daemon adds `POST /api/pi/sessions/:id/bash` and `/bash/abort` and the `session.bash`, `session.bash.output` and `session.bash.recorded` events. Output is batched every 100 ms and does not re-render the transcript (`user-bash`, `BashExecutionRow`).
- **Add folder asks where the project comes from (#223).** The dialog is one field over one list, anchored near the top of the window, with key hints along the bottom. It opens on three sources: a folder already on the server, a repository to clone, or a new project. Typing a path or pasting a Git URL into the first step skips straight to that source. Clone asks for the URL, then the location, and shows `Clones into ~/code/web` above the folders. New project asks for a name, then the location, with an `Initialize a Git repository` row in the list that runs `git init` in the new folder. The dialog names the problem when it can't finish, such as a folder that already exists, and a failed clone or `git init` shows git's reason and can be retried. Steps switch without animation, and opening a folder reads it before the list changes, so the list never empties or flashes a loading state in between. Going up highlights the folder just left, Tab opens the highlighted folder, and Backspace in an empty field steps back. The server adds `POST /api/git/init`, which leaves a folder that already has its own `.git` unchanged (`DirectoryExplorerDialog`, `useDirectoryBrowser`, `useAddFolderSubmit`, `git/service`).
- **Update channels on phones and in browsers (#228).** The Android and iOS app was always checked against stable releases, so an installed release candidate said it was on the latest version while newer release candidates were out. Settings → About now has **App channel** in the mobile app, and **Server channel** everywhere except the desktop app's built-in server, including desktop and phone browsers, which had no way to change it. The app's channel is stored on the device; until one is picked, a release candidate build follows release candidates. The server compares the app against the channel it sends, and an app that sends none still gets stable. About on a phone now uses the desktop layout: the Version row shows the version and its status on one line (1.0.5 · Up to date) with Check for updates beside it at every width, and each channel sits beside its label under Updates, whose rows are now named Desktop app channel, App channel, and Server channel. About says Up to date only after a check returns, and Check failed when one doesn't. A check that finishes after a newer one, or after switching to another server, no longer replaces its result, and the server channel stays off until the connected server's setting loads, with Retry after a failure (`updateChannel`, `UpdateChannelSettings`, `useServerUpdateChannel`, `AboutSettings`, `useUpdateStore`, `pi/routes`).
- **Cross-site requests refused (#215).** With UI auth off, the terminal, dictation, Server browser and preview proxy WebSockets never checked `Origin`, so any page open in your browser could open a shell on a loopback-only server, and some state-changing HTTP routes had the same gap. Requests and upgrades that another site's page starts now get 403 in every auth mode. Requests without an `Origin` (the CLI, the desktop app, curl), PiChamber's own origin, packaged clients, and loopback pages are allowed. The dev proxy forwards the browser's Host and no longer rewrites WebSocket `Origin`.
- **Project icons (#214).** Projects show their own icon instead of the same folder glyph: a favicon, app icon, or icon declared in `index.html`, also looked up in `apps/*` and `packages/*` of a monorepo. Projects without one show their first letter on a tint taken from the name. An icon is in colour only while an agent is working in that project or one of its worktrees. Long branch names are shortened in the middle, so both ends stay readable on session cards, worktree rows and the composer.
- **Extension notices in the chat (#198).** `ctx.ui.notify` messages used to show as toasts that disappeared quickly and collapsed newlines. They now render as rows in the chat, where Pi's terminal shows them, with a Notice, Warning or Error header, kept line breaks and colours, and a Show more toggle past 12 lines. A notice sent during a turn shows inside that turn. Like Pi, notices are live-only and are gone after a reload.
- **Waiting sessions show only the needs-input dot (#217).** A session waiting on you showed the needs-input dot next to the working spinner and glow, so it still read as working. The dot now takes the spinner's place until you answer.
- **Needs-input fixes.** Input-needed toasts and OS notifications now clear for a session whose sidebar row a listing had dropped. Extension dialogs opened with an already-aborted signal are cancelled at once instead of staying pending and keeping the session from going idle. Closing an alert on a desktop app connected to a remote server now closes its page notification.
- **Unreachable saved server says so (#221).** On Android and iOS, opening the app on a network where the saved server's address doesn't work, such as a LAN address from another Wi-Fi, left the full-screen PiChamber logo up until the server answered. The shell now shows with a Reconnecting to <server> banner for the first retry, then Can't reach <server> with Retry and Use another server once another probe fails or the retries run out. Background retries continue, so moving to the right network still reconnects on its own. On every surface, the session auth check and passkey status now give up after 15 seconds and fall into the login gate's retry handling instead of waiting for the OS to drop the connection (`MobileConnectionRecoveryBanner`, `sessionAuthHelpers`, `passkeys`).
- **Desktop app on a remote server (#229).** The desktop app passed its own home folder to whichever server it was connected to, so a Windows app on a Linux server asked it for sessions in `C:/Users/…` and got an error. The app now uses its home folder only with its built-in server (`global-session-directory`).
- **Session renames persist (#208).** The session list no longer drops a rename made in the middle of a long transcript. It used to read only the first 512 KB and the last 128 KB of each session file. It now reads each file once, caches the result, and later reads only appended bytes, so listing an unchanged folder costs one `stat` per file. A session that is open takes its name from the running session, so a new name shows before it is written. Renames go through Pi's `setSessionName`, so extensions now receive `session_info_changed`. When Pi clears a name, the title falls back to the first prompt. Like the Pi CLI, PiChamber no longer writes the automatic first-prompt title into the session file; it still shows the same title. Titles already saved are kept (`session-jsonl`, `session-daemon`).
- **Rows that arrive while idle stay in view (#209).** An extension notice or card that arrives after a turn has ended, for example from a timer, used to land below the visible part of the transcript. If you are at the bottom, the transcript now scrolls to show it. If you have scrolled up, it stays where you are (`useChatAutoFollow`).
- **Slash commands and models for the right project (#212).** A new session draft in one project could list another project's slash commands, skills and models when that other project held the daemon's active runtime. Catalog reads are now answered by the runtime for the draft's own directory, and provider refreshes are kept per directory.
- **Hidden models stay hidden (#201).** Model preferences autosave sent every model-picker list whenever one changed, so a window with an older copy (the desktop mini-chat, another tab, a phone) brought hidden models back as soon as it used a model. Autosave now sends only the fields that changed.
- **All diff scope shows every change (#205).** In the Git panel's All scope, a file whose changes were all staged showed its diff for a moment and then went blank, and a file staged and then edited showed only the later edits. All now shows every change since the last commit (`git diff HEAD`).
- **Installed iPhone app fits the screen (#204).** In a Home Screen PWA on iOS 26, the composer controls were cut off at the bottom, and after that a large gap stayed under the composer. The composer now sits at the bottom edge above the home indicator.
- **Interface polish (#223).** In a panel narrower than 720 px, the Files panel folds its tree while a file is open so the code gets the width, and the tree toggle brings it back until the next file opens. Shell mode's send button reads Run, and an existing session runs a command without a model selected. On desktop an existing session names its branch once, in the header, whose session menu gains Copy branch name. The command palette uses the Add folder frame: anchored near the top, with Commands and Sessions headings, key hints, and the project beside each session. Add folder's finishing button uses the primary style. Unselected settings radios no longer look disabled. Projects settings drops the repeated heading and the second Add button, names the action Add folder, and shortens long paths in the middle. The Changes scope reads `Staged 3 files`. The transcript's top fade is shorter, dialogs blur the page behind them less, and on a phone a reply's actions stay on one line (`ContextPanel`, `CommandPalette`, `ComposerActionButtons`, `ProjectsPage`).
- **More interface polish (#223).** Projects have one name everywhere: a saved label as written, otherwise the folder name title-cased, in the sidebar, header, composer, session switcher, command palette, Projects settings, and window title. Sessions outside any folder lose their row shade, which looked like a second selection. In By folder, pinned and shelved sessions name their folder, a folder with nothing to collapse has no chevron, and the shelves sit at the bottom behind a divider like in Threads. In a narrow panel the Files tree opens over the whole open file, like a drawer, instead of squeezing it or leaving an unreadable strip beside it. The file path bar's Changes control is a button, and line numbers are easier to read. Shell mode in the composer says Shell and whether output goes to the model, uses a monospace font, and hides the model picker, which a shell command doesn't use; the default placeholder is shorter. A Shell row in the transcript leads with the command, and a failing exit code shows as a red badge. The command palette shortens a long branch before a session title and writes `Ctrl` in shortcuts. On a phone the sessions drawer's New session button has a label and sits in a footer under the list, so the shelves end right above it, and the drawer is capped at 360 px. Add folder's Continue button is primary like its finishing button, each step names its task (Open folder, Clone, New project) beside the field. A reply's footer no longer repeats the turn's duration, which the Worked for header already shows. Session card details use secondary text instead of tertiary, except on snoozed and archived rows. The Files tree's selected file drops its open-in-a-tab dot. Off macOS, shortcuts spell out Shift and Alt instead of mixing words with symbols. The new-session folder and New worktree chips keep their width, so a long branch shortens first, and the starter suggestions lose their borders. Session cards and command palette rows name a branch only for a worktree session on a branch other than its folder's, since the header already shows the folder's branch. A narrow Git header moves an idle sync button into its overflow menu and shortens the branch in the middle, and a narrow Files tree puts New, Refresh, and Collapse all in one menu so search keeps its room (`projectDisplayLabel`, `EditorTreeColumn`, `GitUnifiedHeader`, `SidebarFilesTree`, `BashExecutionRow`, `CommandPalette`, `MobileSessionsSheet`, `DraftTargetSelectors`, `shortcuts`).
- **Calmer files and code (#223).** Changed files keep their names in normal text and show the change only in the M, A, or D mark, and search results name the folder in readable secondary text. With no file open, a narrow Files panel is all tree, and a tree laid over an open file has a Back to file button (Escape works too). The dark theme's code colors are calmer: brighter keywords, a softer yellow and green, plain properties, and clearer line numbers. The context ring in the panel rail and the phone header shows a plain icon until the session reports token usage, instead of an empty ring that looked like a stalled spinner. In By folder, session titles are full strength under their folder headers, and the Snoozed and Archived headings are row-sized controls with the chevron at the right edge. A new `solid` button style fills the one action that finishes a flow: Add folder's Add, Clone, Create, and Continue, and Commit & sync. Add folder's clone step names the repository on a From line under the destination. The tree's back button reads Back to file, shelf counts sit in a small badge, the context icon is a pie chart rather than a ring that looked like a spinner, the phone drawer's scroll fade is shorter, and light-theme borders are a step darker (`fileChange`, `ContextPanel`, `EditorTreeColumn`, `ContextPanelRail`, `MobileSessionMetadata`, `sidebarRowChrome`, `button`, `DirectoryExplorerDialog`, `CommitSection`, `pichamber-dark`, `pichamber-light`).
- **Clearer states (#223).** A disabled `solid` button drops its fill and matches a disabled outline button, so Commit & sync no longer looks ready before there is a message. The composer's send button fills once a draft can be sent. The open panel's button in the right rail keeps a fill. Add folder's Open folder step names what Add will add (Adds ~/code), so the highlighted folder in the list never reads as the target, and its footer drops the shortcut the Add button already shows. Tertiary text (timestamps, parent paths) is a step brighter on dark surfaces, as are dark-theme line numbers. Sidebar section labels (Recent, Today, Snoozed, Archived) share one style. File search results set the matched text in bold, the command palette names sessions started without a folder as No folder, and settings pages fade at the edge when they scroll (`button`, `ComposerActionButtons`, `ContextPanelRail`, `DirectoryExplorerDialog`, `cssGenerator`, `sidebarRowChrome`, `FileListRow`, `CommandPalette`, `SettingsPageLayout`, `pichamber-dark`).
- **Steadier labels and destinations (#223).** Sidebar section labels are medium weight with a plain count beside them. Add folder's path fields look like fields, the destination line under them is set at label size, the keyboard cursor in the folder list is a light fill so it never outranks that line, and Clone uses a download icon. Project cards show home-relative paths, light-theme function names are a calmer blue, and the transcript's top fade and the phone drawer's bottom fade are shallower (`sidebarRowChrome`, `DirectoryExplorerDialog`, `AddFolderPaletteParts`, `ProjectCard`, `ChatViewport`, `SidebarProjectsList`, `SettingsPageLayout`, `pichamber-light`).
- **Clearer runs, names, and wrapped code (#223).** In shell mode the composer's send button is a labeled Run button. A shell row whose output passed 50 KB has an Output truncated badge in its header and, above the output, says the earlier output was discarded, or on the local desktop app where the full output is. Add folder's New project location step keeps the name as a labeled Name field above its Creates line, so it can be changed in place and a bad name is reported there. With line wrapping on, a wrapped line's later rows sit two characters past that line's own indentation, so they never look like the next line. In the Git panel's All view, each file header says whether the file is Staged, Partly staged, or Not staged. (`ComposerActionButtons`, `BashExecutionRow`, `DirectoryExplorerDialog`, `hangingIndent`, `FilesView`, `diffSource`, `MultiFileDiffEntry`).
- **Ways back and plain actions (#223).** Add folder's location step for a new project or a clone keeps the earlier answer editable: the new project's name stays a field, and Change sits beside the repository URL. The Git panel opened from a file's Changes button shows only that file, under Back to the file's name and Show all changes. A file's Stage, Revert, and Unstage actions are labeled buttons in a row under its diff instead of an icon pill laid over the last lines of code. Message footers (model, time) use metadata size, which quiets the always-visible actions on phones, the shell row's Not sent to the model badge has a visible border, and dark-theme comments, tool descriptions, timestamps, and edit line numbers are a step brighter (`DirectoryExplorerDialog`, `ContextPanel`, `useUIStore`, `FileDiffActions`, `MultiFileDiffEntry`, `AssistantMessageBody`, `UserMessageBody`, `BashExecutionRow`, `pichamber-dark`).
- **Actions that say what they reach (#223).** In the Git panel's All view, a partly staged file's actions read Revert unstaged and Stage the rest, since they leave the staged part alone. On a phone without a keyboard, shell mode has an Exit shell button where desktop shows Esc to exit; it keeps the typed command. The hover Wake button's tooltip says where the session goes. Settings → Appearance describes the chosen sidebar view under its previews, the wrap setting reads Wrap long lines in files and diffs, and unselected preview tiles have a firmer border. The Esc Close hint in Add folder and the command palette is also a button (`FileDiffActions`, `diffSource`, `ChatInput`, `SessionNodeItem`, `NavigationSection`, `visualSettingsConstants`, `SettingsSection`, `KeyHints`).
- **Plainer markers and controls (#223).** Diffs mark added and removed lines with `+` and `-` beside the line numbers, so a change reads without relying on color. The Files panel's tree toggle uses a tree icon, keeps a fill while the tree is shown, and its tooltip says Show file tree or Hide file tree. On a phone the sessions drawer is headed Sessions and has a close button beside settings, search, and selection. Dark-theme secondary text and icons are a step brighter, so enabled controls no longer look disabled, and By folder's folder groups sit closer together (`PierreDiffViewer`, `ToolOutputDiffComponents`, `ToolPartDiffPreview`, `ContextPanel`, `SidebarHeader`, `SidebarFolderTree`, `pichamber-dark`).
- **Focused scope, quieter phone actions (#223).** When the Git panel shows one file, its scope reads `Staged · billing.ts` instead of the scope's file count. In a wrapped diff, a long line's later rows hang four characters in, past the `+` and `-` markers. On touch screens a message keeps Copy and puts Revert to here, Fork to new session, and Save as image in one ⋯ menu with written labels. Unchecked checkboxes and borders on hover are a step firmer in both themes, and select chevrons are easier to see (`ChangeScopeSelector`, `DiffView`, `PierreDiffViewer`, `MessageMoreActions`, `useMessageHistoryActions`, `checkbox`, `select`, `pichamber-dark`, `pichamber-light`).
- **States you can tell apart (#223).** Diffs show their `+` and `-` markers again with line wrapping on; the wrapped-line indent had pushed them out of view. A shell row's badges each have their own tone: a failing exit code is red, Output truncated is amber, and Not sent to the model is blue. Settings → Appearance → Sidebar view says under each preview what that view does, and the Threads preview shows its shelves at the bottom. On a phone the composer reads Ask anything. @ files, / commands (`PierreDiffViewer`, `BashExecutionRow`, `SettingsSection`, `NavigationSection`, `SidebarViewPreview`, `visualSettingsConstants`, `ChatInput`).
- **Files you can find your way back from (#223).** An open file's path bar is a breadcrumb: the project name and each folder are buttons that open the Files tree to that folder (over the file in a narrow panel, with Back to file), so you can leave a file without hunting for the tree toggle. The open file's actions are one ⋯ File actions menu with written labels (Save now, Save automatically, Wrap long lines, Find in file, Go to line, Copy contents, Copy path, Download, Open in, Full screen) instead of a row of icons that appeared on hover; the docked icon toolbar setting and phones keep the icon row. In Threads and By folder, hovering a snoozed session shows Wake in place of Archive. In By folder, a folder header's hover actions are one evenly spaced pair, New session then a horizontal ⋯ folder menu, each with its own hover fill. (`FilePathBar`, `FileActionsMenu`, `FilesView`, `SidebarFilesTree`, `ContextPanel`, `useUIStore`, `sortableItems`, `SessionNodeItem`, `NavigationSection`).
- **Labels read as written (#223).** Buttons no longer force lowercase, and labels, titles, menus, and settings use sentence case, so "Save changes" reads the same on a button, in a tooltip, and in settings search (`Button`, `settings/search`, `toolHelpers`).
- **Phone layout polish (#227).** Saved servers use the same title, rows, and search terms on phones and desktop. On a phone the composer's send button sits evenly inside its corner, and your messages fit their text instead of stretching to the bubble's maximum width. GitHub lists drop their counts footer. A By folder search keeps every match in its folder, and archived or snoozed matches keep their shelf actions in the row menu. On touch screens a folder header shows only its name and chevron instead of always-visible New session and menu buttons; a long press opens the folder menu (`MobileServersManager`, `ServerRow`, `ChatInput`, `ChatMessage`, `GitHubListView`, `SidebarFolderTree`, `sortableItems`).
- **Pi SDK 1.5.0 (#202, #211).** `@earendil-works/pi-coding-agent` moves from 1.0.0 to 1.5.0, which brings upstream's newer models, provider fixes, and codemode and MCP improvements. Sessions, settings, credentials, and custom models stay in place without migration. Upstream moved OpenCode models off `zen/v1` to per-protocol endpoints under `https://opencode.ai/inference/`, and replaced OpenCode `deepseek-v4-flash` with `deepseek-v4.1-flash`. A `models.json` that sets the OpenCode provider `baseUrl` still overrides every OpenCode model. Upstream renamed the Azure provider from `azure-openai-responses` to `azure`, so Azure users rename it in `auth.json`, `models.json`, and `settings.json` or log in again. Extension tool and message renderers get Pi 1.5.0's `keyText()` and `keyHint()`. PiChamber leaves out Pi's terminal shortcuts, which it does not bind, so a hint like `ctrl+o to expand` reads `to expand`. Tool argument errors the model sees now use pi-schema's wording (`session-daemon/DOCUMENTATION.md`).
- **Dependency refresh (#202).** Third-party packages move to their latest release within the current major version, including React 19.3, Electron 41.10, Capacitor 8.6, Vite 7.3, Tailwind 4.3, Zod 4.6, and CodeMirror view 6.43 and language 6.13. The lockfile is regenerated, which leaves a single copy of each CodeMirror core package. `bun-pty` stays pinned at 0.4.8 because its patch is tied to that version. Major-version upgrades are left for later.
- **Faster releases and pull request checks (#220).** The Docker image builds on native amd64 and arm64 runners instead of under emulation, and a final job joins the two into one tagged image. The desktop web UI is built once and shared by all six desktop jobs. Pull request checks run as parallel jobs and finish in about 80 seconds instead of 3–4 minutes.
- **Screenshot command for contributors (#206).** `bun run screenshots [label] [page...]` captures named UI states with headless Chrome, and `--seed <dir>` builds a throwaway demo repo and data directory for them.

## [1.0.5] - 2026-10-19

Tailscale remote access, needs-input alerts on every device, push notification removal, and composer, diff, and config fixes since 1.0.4.

- **Tailscale remote access (#190, #193, #194).** Settings → Remote Access can make PiChamber reachable through Tailscale. Private uses `tailscale serve`, so only devices on your tailnet can reach it. Public uses `tailscale funnel` and is reachable from the internet after a confirmation. Both are off by default and need a UI password. PiChamber applies the mapping after the server starts listening, removes it on quit, and only removes mappings it can confirm are its own. The ts.net URL stays the same for a machine. The CLI adds `serve --tailscale [--public] [--https-port N]` and `pair --tailscale`, and `status` shows the Tailscale state (`lib/tailscale`, `TailscaleRouteRow`).
- **Tailscale probe works in containers (#193).** When the host cannot reach its own ts.net name, for example tailscaled with `--tun=userspace-networking` or a resolver without MagicDNS, the probe checks `/health` through `tailscale nc` over the tailnet. A `probe_failed` error says to check that MagicDNS and HTTPS certificates are enabled (`tailscale/nc-probe`, `tailscale/service`).
- **Public Tailscale links report DNS readiness (#194).** Public (Funnel) mode is active as soon as the server answers over the tailnet, instead of the URL looking ready while it still fails on the internet. Tailscale can take 10–15 minutes to publish the public DNS record for a new Funnel link. Until it appears, Remote Access says the public link is waiting for DNS and that tailnet devices can connect now. It switches to ready on its own. The server checks with public resolvers (1.1.1.1 and 8.8.8.8), sending only the ts.net hostname. `pichamber status` shows `public DNS pending`, and `--quiet`/`--json` report `publicDns` (`tailscale/public-dns`, `TailscaleRouteRow`).
- **Remote Access and Servers settings (#190).** Remote Access covers incoming connections: ways to connect, devices with access, and security. Each address shows as one field that copies on click, with the Tailscale open-link button inside it. When Tailscale needs a UI password, one callout says so. Adding a device no longer asks for a transport. The QR code carries every reachable route and shows an expiry countdown and a New code button. Servers covers outgoing connections. The desktop switcher, the Servers page, the mobile Servers sheet, and first-run share one server list and one set of status labels. Each server shows its route as text after its name (`my-server · Local network`), and a server with several routes picks one from a dropdown. Re-pairing a server over a different route updates its existing entry instead of adding a second one (`RouteRow`, `ServerRow`).
- **`connect-url` is now `pair` (#190).** The old name still works as a hidden alias and prints a deprecation notice. With `--quiet`, stdout carries only the link, and a Tailscale approval or failure goes to stderr.
- **Cloudflare quick tunnels removed (#190).** Quick tunnel requests fail with `quick_tunnel_removed`. Managed Cloudflare tunnels are unchanged.
- **One stable server identity (#190, #193).** `/health`, `/api/version`, pairing links, and the Tailscale probe report the same `serverId`. Its signing key moved from `settings.json` to a host-local `relay-identity.json` (mode 0600), so saving UI settings can no longer change the id and orphan paired devices. Existing installs keep their id: the key is copied from `settings.json` on first read. The server logs a warning if it cannot save the key (`relay/identity-store`, `relay/server-id`).
- **Per-client login rate limits (#190).** A successful login clears only the requester's own rate-limit bucket. Before, it reset the bucket shared by all Tailscale Serve and Funnel traffic, which arrives on loopback.
- **Sessions that need input show on every device (#191).** When an extension dialog waits for an answer, the session shows a "Needs input" marker in the sidebar, the session switchers, and folder and project rollups. A strip above the composer lists the other waiting sessions. A device that connects later still sees the prompt, and answering on any device clears it everywhere. A device looking at another session gets a toast with an Open session action. Desktop and browser clients in the background also get an OS notification, controlled by the new Input needed setting (on by default). The Electron dock badge, the browser app badge, and the tab title show how many sessions are waiting. Idle disposal no longer cancels a dialog that is still waiting, and a daemon restart dismisses alerts for requests it ended. The daemon adds `GET /api/pi/sessions/pending-input` and a `session.input` event (`pending-input`, `NeedsInputAlerts`).
- **Consistent session names (#191).** An empty session reads "Awaiting first prompt" in the header, sidebar, switchers, toasts, and strip on every device. The generic fallback is "Untitled session".
- **Push notifications removed (#192).** No push service ever existed behind them. The `/api/push/*` routes, the delivery runtime, the `web-push` dependency, and the background push settings section are gone. The mobile app drops `@capacitor/push-notifications`, the iOS APNs entitlement and notification service extension, and the Android Firebase wiring and `POST_NOTIFICATIONS` permission. Desktop OS notifications, browser notifications, in-app toasts, and needs-input alerts are unchanged. An existing `notifications.json` is no longer read.
- **No default relay endpoint (#192).** Pairing links include a relay route only when `PICHAMBER_RELAY_URL` or `settings.privateRelay.relayUrl` is set, and relay identity keys are not generated otherwise. `pair --relay` without a relay URL fails with a usage error.
- **Large pastes become attachments (#183).** Pasted text over 16,000 characters is attached as `pasted-text.txt` instead of being inserted into the composer, where it could be truncated. Smaller pastes, images, and mixed image and text pastes work as before (`useComposerPaste`).
- **Symlinked config files stay symlinks (#185).** Saving `settings.json`, `snippets.json`, the STT config, and other server-written files through a symlink, for example one managed by GNU Stow, now writes the link's target. Before, each save replaced the link with a regular file. A failed write leaves the previous content in place (`fs/atomic-write`).
- **Wrap long lines in diffs and files (#189).** Diff headers and the Files view have a per-file Wrap lines toggle. A new Wrap long lines by default setting under Appearance is on by default. With wrapping off, a horizontal scrollbar stays pinned to the bottom of the visible pane.
- **Extension message renderers show inline (#188).** Custom messages from an extension that calls `pi.registerMessageRenderer` now render the way the Pi terminal shows them instead of as raw text. For example, `@tintinweb/pi-subagents` completion notices show the plugin's summary instead of their `<task-notification>` XML. The daemon runs the renderer collapsed and expanded with the extension theme, on live messages and in history, and redacts attachment paths in its output. The chat shows the collapsed lines with a Show more toggle, and the original text and details move into a collapsed Raw message section. A renderer that throws or returns nothing leaves the message as a plain note. The route caps each render at 200 lines of 2000 characters (`extension-message-render`, `routes`, `ExtensionNoteRow`).
- **Sign in with ChatGPT for the `openai` provider (#182).** Pi 1.0's ChatGPT subscription login for the `openai` provider failed immediately in PiChamber. The daemon now passes Pi's installation device ID to provider logins the same way the Pi CLI does. The Providers page guides browser sign-in in two steps: open the sign-in page (with a copy-link button for another device), then paste the redirect URL. It rejects a pasted URL that isn't the redirect address before sending it. A failed login now shows Pi's reason, with URL query strings stripped so an authorization code never reaches the response. If the browser callback already settled the login, a later paste reports that state instead of a false failure (`session-daemon`, `routes`, `ProviderLoginFlow`).
- **Session engine routing (#187).** The session daemon can route sessions to registered engines. PiChamber registers none, so behavior is unchanged except that `GET /api/pi/engines` returns an empty list and `POST /api/pi/sessions` with an unknown `engine` value fails with `INVALID_ARGUMENT`.
- **Device setup docs (#178).** The Quick start and Connect devices pages explain loopback, LAN access, tunnels, browser links, and app pairing links, plus guided setup, generated passwords, startup integration, and shutting down.

## [1.0.4] - 2026-10-05

GitHub pull requests and issues, Pi SDK 1.0.0 with MCP, codemode, and tool search, Pi extension UI in the chat, by-folder and timeline sidebar views, faster startup, and mobile reconnect fixes since 1.0.3.

- **GitHub pull requests and issues in the workspace (#162).** New `/api/github/*` routes read pull requests and issues through the user's existing `gh` CLI login. The server asks `gh auth token` for the token on each request and stores nothing. The pull request view lists and searches PRs, jumps to `#N`, and shows Summary, Code, and Checks tabs. It supports inline diff review with pending-review drafts, viewed-file tracking, merge, ready, close, reopen, re-running failed checks, and checking a PR out into a new worktree or the current checkout. The issue view covers lists, comments, close and reopen, labels, assignees, new issues from templates, and starting a session from an issue. "Ask agent" and "Send to agent" fill the composer with a visible prompt and quoted context and never send on their own. PRs and issues also show up in the context panel, the mobile workspace tabs, and as PR badges in the session sidebar (`lib/github`, `RuntimeAPIs.github`, `views/github`, `stores/github`, `workspace/host`).
- **Pull request creation redesigned in the Git view (#162).** The form has a remote base-branch picker, a draft or ready split button, and in-memory drafts. PiChamber does not generate titles or bodies (`GitView`).
- **Git identity profiles removed (#162).** PiChamber no longer manages commit-author profiles. The profiles settings UI, the clone-time identity picker, and the silent default auto-apply are gone, along with the server profile storage, credential discovery, and the config-writing routes. Commits, pushes, and clones use only the user's own git configuration and credentials. PiChamber leaves any saved profiles file and any git config it wrote into repositories untouched. Set authorship with plain git (`git config user.email …`).
- **Pi SDK 1.0.0 (#167).** `@earendil-works/pi-coding-agent` moves from 0.85.1 to 1.0.0, which brings upstream's newer models, provider fixes, and login options. Sessions are now saved when the first user message is accepted, so a first turn that fails or is aborted is no longer lost. The daemon follows the SDK's new prompt acceptance contract, where the preflight callback reports `started`, `queued`, or `handled`. Without that change every prompt was rejected on 1.0.0. Tool calls an extension makes through `ctx.executeTool()` stay out of the live tool rows, which matches saved history. The extension theme adds `appearance`, `colors`, and `style()` (`session-daemon`, `extension-theme`, `session-daemon-turn.e2e.test`).
- **MCP servers, codemode, and tool search (#167).** PiChamber sessions now load the three built-in extensions that Pi 1.0 added, the same way the Pi CLI does. Add servers to `~/.pi/agent/mcp.json`, or to `.pi/mcp.json` in a trusted project, in the format Claude Code and Cursor use. By default the model reaches a server's tools from `codemode` scripts, and the chat shows one codemode row that lists each call the script made. Set `"exposure": "direct"` on a server to get an ordinary tool row per call, or `"deferred"` to have `tool_search` load tools on demand. `/mcp` shows server status, and `/mcp login <server>`, `/mcp logout <server>`, and `/mcp reconnect <server>` work from the chat. There is no MCP settings screen yet. An installed extension that registers `/mcp`, such as a third-party MCP adapter, replaces the built-in one, and `"extensions": ["-builtin:mcp"]` in Pi's settings turns it off. Pi's llama.cpp built-in is not loaded (`builtin-extensions`, `daemon-process`, `session-daemon-mcp.e2e.test`).
- **Broader `ctx.ui` support for Pi extensions (#166).** The session daemon now handles dialogs, a PiChamber `ctx.ui.form`, `notify`, `setStatus`, `setTitle`, `setWorkingMessage`, `setWorkingVisible`, string and component widgets, `setEditorText`, `pasteToEditor`, and `getEditorText`. `getEditorText` reads a server-side copy of the composer draft that exists only while an extension asks for it. Extensions get the full `Theme` interface mapped to PiChamber theme colors. TUI-only calls such as `setHeader`, `setFooter`, and `custom` stay no-ops (`session-daemon`, `extension-theme`).
- **Extension tool renderers show inline (#166).** The daemon runs `renderCall` and `renderResult` for extension tools on live tool events and in history, and the chat shows the output in the tool row. A collapsed row shows the header and an expanded row shows the extension's expanded view. Built-in tools keep PiChamber's own renderers. Session detail includes a running tool's latest render, so a chat opened mid-run shows the working state. The route caps each render at 200 lines of 2000 characters (`extension-tool-render`, `routes`).
- **Extension widgets, dialogs, and messages moved into the chat (#166).** Widgets live in a sidebar Extensions panel, with a chip to reach it on mobile. Dialogs open in a prompt dock above the composer, and extension messages render as note rows. The `pichamber.ui` live panel dock and `pichamber.app` frames are removed for now. A `pichamber.ui` entry with a stable `id` renders nowhere, and an entry without an `id` still renders as a transcript card.
- **Sessions create correctly when an extension writes at session start (#163).** `POST /api/pi/sessions` rejected a create response that already held an extension message, returned `503 DAEMON_PROTOCOL_MISMATCH`, and left an orphaned session on every retry. The route now projects the created detail the same way a session read does and passes through `streamEpoch`, `serverNow`, and extension UI state (`routes`).
- **By-folder and timeline sidebar views (#170).** A new Sidebar view setting picks how the session sidebar is organised. Workspace keeps one folder at a time. By folder lists every folder with its sessions nested underneath, and folders collapse and reorder by drag. Timeline groups sessions from every folder into Pinned, Today, Yesterday, This week, Last week, and Older. The server stores the choice as `sidebarViewMode`, so every client of a server shows the same view, and a missing value falls back to Workspace. All three views read the session catalog that is already loaded and add no requests (`SessionSidebar`, `components/session/sidebar`, `ui-settings-store`).
- **Session rows and folder headers reworked (#170).** Workspace and timeline rows are two-line cards with the title and timestamp above a details line. By-folder rows are one compact line. A running turn shows as a glow on the row's right edge instead of moving the row content. Folder headers keep the folder icon on the left and the collapse chevron on the right. An expanded folder's header sticks to the top while scrolling. Rows fade under it on Chromium 133 and later, and other engines show a hard edge. Sidebar content starts 20px from each edge instead of 24px.
- **Shared settings refresh without a reload (#170).** Clients re-read the shared settings when the page becomes visible or focused, the network returns, or the mobile shell reconnects, so a change made on another client shows up. A refresh is skipped while a write is pending, and a failed read changes nothing. The server's folder order is authoritative (`settingsResumeSync`, `persistence`, `useProjectsStore`).
- **Appearance settings show previews (#170).** Sidebar view and Color mode are illustrated tiles. The Light Theme and Dark Theme selects sit side by side and show a swatch of each theme's colours. The App install options moved into a collapsed "Show legacy options" block at the bottom, and a settings search result inside the block opens it (`PiChamberVisualSettings`, `SettingsSection`).
- **Faster startup (#164).** On a cold local load the composer becomes interactive in 0.58 s instead of 0.8 s. With 50 ms of round-trip latency it takes 0.63 s instead of 1.75 s. Eager JavaScript dropped from 1,394 KB to 952 KB gzip. Boot vendors ship in one `vendor-boot` chunk, hashed assets are served `immutable`, and Shiki, DOMPurify, the GitHub views, the file-type sprite, and composer grammar packs load on demand. The models.dev download waits until after first paint, and the open session's transcript is fetched while project selection and the session list resolve (`vite.config`, `static-cache-control`).
- **Fewer duplicate requests at boot and idle (#164).** Runtime health, resource lists, shared settings, filesystem home, dictation status, and the command catalog are each read once per runtime. Git status, branches, log, and worktree discovery are coalesced, and concurrent session-catalog refreshes join each other. Runtime-scoped caches clear when the runtime endpoint changes (`runtimeEndpointReset`).
- **The server no longer stalls after boot (#164).** Package-manager detection ran dozens of `spawnSync` probes on the event loop and blocked every HTTP request for about 36 s. It now runs in one child process and caches the result (`package-manager`).
- **Reconnect fixes (#159).** A session the user picks wins over an in-flight automatic focus, so mobile no longer jumps to the first listed row. Session lists report the daemon's `live` lifecycle, so running sessions show activity on a fresh launch before they are opened. The chat shows "Reconnecting · last seen working" while the transport is unverified instead of a finished turn. A daemon restart is detected even when no frames arrive, and activity from the old daemon settles. With no folder focused, the page still attaches the event stream so the sidebar stays live (`PiSessionStore`, `session-daemon`, `transport`, `routes`).
- **Mobile reconnects after the app is backgrounded (#174).** Coming back to the app could leave "Unable to reach server" in the sidebar against a healthy server until you opened another session. A session detail that fails to load during resume now fails only that chat while the live stream still owns the connection state, and opening an already-loaded chat re-checks the connection instead of assuming it is back. Health checks and native requests now give up after a fixed time instead of hanging on a waking network. On a cold launch with a saved server the splash holds while the connection is checked, and an unreachable server keeps retrying instead of dropping to the connect screen. After the bounded retries run out the app keeps checking every 60s while it is open and online. A missing or unreadable saved credential asks you to pair again, and a temporary keychain read failure retries (`pi-session-store`, `mobileConnectionRecovery`, `mobileConnectionTransport`, `transport`).
- **Finished turns no longer show as running after resume.** Closing the app while the agent was working and reopening it after the turn ended left the chat's stop button and the sidebar row's working timer running. On reconnect, the session's state from the server now settles the turn in the chat and the sidebar. The event stream also resumes from the last event this client applied, so a turn that ended in another session while the app was away settles too (`pi-session-store`, `reconnect`).
- **Settings load after a resume (#174).** When the connection is ready but the app settings never loaded, every client retries loading them with backoff, and retries right away when the page becomes visible or the network returns (`useConfigStoreReconciliation`).
- **Dead relay and terminal connections are replaced after resume (#174).** A suspended app can come back to a socket that still looks open but never delivers data. On resume, the relay tunnel sends a ping and reconnects if nothing comes back within 5 seconds. The terminal reconnects if a keepalive or resume ping gets no reply within 10 seconds (`tunnel-client`, `terminalApi`).
- **Android saves and shares files (#174).** Session exports, code block downloads, and message images open the Android share sheet. They previously did nothing because the Android WebView cannot download files. Draft attachments restored after a restart now upload their contents instead of an empty body (`PiChamberFilesPlugin`, `nativeFileSave`, `runtime-upload`).
- **Android back button and links (#174).** Back closes the connect screen and the QR scanner and otherwise minimizes the app. `pichamber://` links open the app. Saved credentials are excluded from Android backup and device transfer because a restored copy cannot be decrypted; the app asks you to pair again instead. The app background is restored after scanning a QR code (`mobileNativeChrome`, `AndroidManifest`).
- **Mobile diagnostics survive restarts (#174).** The diagnostics log in Instances → Export diagnostics is kept across app restarts and records app lifecycle, reconnect, and connection events. On Android it exports through the share sheet.
- **Mobile About shows client and server versions.** The native app checks its own version and its server's version separately and lists both with their own update status. A failed check reads "Couldn't check" instead of up to date (`useUpdateStore`, `InstanceServiceUrls`).
- **AppImages no longer need libfuse2, and the filename drops `linux` (#171).** AppImages are built with the static type2 runtime, so hosts with fuse3 but no `libfuse.so.2` mount the image instead of extracting it to `/tmp`. Before, a second launch that handed off to the running instance could delete that instance's files. The AppImage is now named `PiChamber-<version>-<arch>.AppImage`, which follows the AppImage naming convention. The `.deb` and `.rpm` names are unchanged. Existing installs update in place and keep their current filename (`package.json`, `main.mjs`, `release.yml`).
- **Daemon spawn failures no longer crash the desktop app.** A session daemon that fails to launch now returns a recoverable `DAEMON_SPAWN_FAILED` error instead of crashing the main process (`supervisor`).
- **macOS builds are unsigned previews (#158).** macOS DMG and ZIP files carry `-unsigned` in their names and are left out of the update manifests, because Gatekeeper would reject an unsigned update. macOS users update by downloading the new build. The install docs cover the Gatekeeper steps and explain why iOS builds are not published (`release.yml`, `finalize-latest-yml`, `install.mdx`).
- **Workspace header and Git UI updates (#164).** Mobile and tablet workspace tabs share one compact header. The Git header is the same across layouts, with the branch picker and a borderless sync button. Fetch moved into an overflow menu, and the commit author line and remote-removal button are gone. GitHub list actions moved into the view headers. The full branch name shows above the composer on larger screens.
- **Chat and sidebar fixes (#164, #166).** A plain prompt no longer flashes the working indicator on the previous turn before the server echoes the message. Expanding a finished tool with a large result shows the full result instead of the trimmed copy. Switching chats can no longer show the previous session's snapshot value. Double-clicking a PR badge no longer renames the session. The composer clears after resending a reverted message.
- **Phone layout fixes.** The update dialog wraps the version details under the title, and release candidate changelog headings render as version sections. Settings page actions and search fields fit narrow panes. Settings preview radios stay dot-sized, and by-folder sidebar rows stay one line on touch layouts (`UpdateDialog`, `SettingsPageLayout`, `radio`, `sidebarRowChrome`).
- **Select lists clear the notch and home indicator (#170).** On devices with safe-area insets a select list stops short of both, and options are at least 36px tall on touch devices (`select`).
- **Readable error surfaces (#162).** Status-error surfaces use a bordered tinted background with normal foreground text.

## [1.0.3] - 2026-09-21

Manual provider models, mobile composer hardening, and worktree recovery since 1.0.2.

- **Allow manual model adding on existing providers (#154).** New `POST /api/pi/providers/:providerId/models` validates id, name, reasoning, thinking level map, input, context and max tokens, then forwards one atomic `providers.models.add` daemon request with structured error mapping. The Providers page adds `AddProviderModelDialog` with shared `CustomProviderModelFields` and `ThinkingLevelsInput`, plus edge case validation for append and duplicate models (`routes`, `model-config-store`, `session-daemon`, `AddProviderModelDialog`, `add-provider-model`, `custom-provider-form`).
- **Mobile attachment picker and worktree handoff (#148, #149).** The composer replaces `MobileAttachmentSheet` with a shared picker input owning the `multiple` plus `accept` contract, gated by one authoritative composer disabled flag across footer triggers, drag overlay, and file selection. Attachments survive worktree sends through centralized snapshots and queued handoff state, with expired refresh coverage (`ChatInput`, `ComposerAttachmentControls`, `ComposerFooter`, `ComposerAttachmentPickerInput`, `attachmentInputProps`, `attachment-snapshots`, `worktreeAttachments`).
- **Leading slash command catalog on mobile (#151).** Slash autocomplete now triggers only on a leading slash. The inline skill autocomplete and its wiring are removed in favor of a compact one line per command mobile list backed by shared `filterAndSortCommands`, with tap versus scroll guards, listbox semantics, and assistive tech exposure for the selected command (`triggers`, `CommandAutocomplete`, `commandAutocompleteItems`, `commandComboboxAria`, `ComposerAutocompletePopups`).
- **Failed worktree sends stay recoverable.** Failed worktree creation keeps its prompt, attachments, and error in the store, restores drafts from the background tasks menu, and retains recovery through prompt settlement instead of dropping the attempt (`useWorktreeCreationStore`, `useWorktreeCreationFailedSend`, `worktreeFailedSend`, `BackgroundTasksMenu`, `WorktreeCreationToasts`).
- **Sessions survive failed first input.** A rejected first prompt no longer deletes the session. Durability cleanup is serialized so one holder retries once, recycle disposal coordinates with session open, cancelled leases hand off to delete and stop drains, and failed create disposal is retained and retried (`session-daemon`, `session-persistence-gap`, `session-failed-create-cleanup`).
- **Worktree session load no longer falls back to stale state (#150).** Unpersisted sessions expire cleanly, stale missing session lookups are rejected, and archived session fallbacks are removed so a failed lookup opens a current project without carrying the unverified id (`pi-session-store`, `useQueuedMessageAutoSend`).
- **Last turn diffs respect explicit opens (#153).** Explicitly opened last turn diffs render, and visible diffs sync from committed expansion state (`useDiffViewState`, `useBranchAndTurnDiffs`, `useDiffScrollManager`).
- **Mobile reconnect indicator refined (#155).** Native mobile keeps its saved endpoint, cached sessions, and drafts during an outage with a quieter reconnect signal (`MobileApp`).
- **Release publishing and updater assets hardened.** Desktop assets stage before publish and upload through bounded HTTP requests with stalled upload bounds. Repair runs resolve draft releases with pagination, compare SHA-256 digests instead of trusting equal file sizes, and finalize the existing release by numeric id, preventing mixed-build updater manifests, duplicate releases, and tags on the wrong commit (`release.yml`).

## [1.0.2] - 2026-09-17

Docker server deployment, connected-server identity, and Termux guidance since 1.0.1.

- **Supported Docker server deployment (#145).** The published image `ghcr.io/ryderasking/pichamber` runs the web server only with `PICHAMBER_UI_PASSWORD` required, `PICHAMBER_HOST=0.0.0.0` in-container, and host loopback publish on `32145` by default (`PICHAMBER_HOST_PORT`, `PICHAMBER_BIND_ADDRESS`, `PICHAMBER_DATA_DIR`, `PICHAMBER_VERSION` overrides, per-project `-p`/`DATA_DIR` isolation). The entrypoint pre-creates mount roots as root then permanently drops to UID `1000:1000` via `setpriv` with no capabilities, keeps the server as PID 1 in foreground `serve`, and tolerates read-only/unwritable SSH mounts with warnings instead of failing. Images ship `init: true`, `no-new-privileges`, `/health` healthchecks, OCI labels, and pinned cloudflared `2026.3.0` multi-arch digest, with `docker.mdx`, install/quickstart/security/environment/cli docs, `CONTRIBUTING.md`, and web README coverage for projects, Pi config copy/bind, symlinked dotfiles, backups, upgrades, network access, and ownership (`Dockerfile`, `docker-compose.yml`, `docker-compose.build.yml`, `docker-entrypoint.sh`, `.env.example`, `docker.mdx`, `install.mdx`, `quickstart.mdx`, `security.mdx`, `environment.mdx`, `cli.mdx`, `connect-devices.mdx`).
- **Container server defaults and origin metadata (#145).** Docker images set `PICHAMBER_DEPLOYMENT_KIND=docker` and seed a fresh-store-only `Workspaces` project at `/home/pichamber/workspaces` via `createDockerInitialLocalSettings`; removing it is respected and never re-seeded. `/health`, `/api/version`, and server status report `deploymentKind`, `serverPlatform`, and `serverDistribution` verbatim so clients adapt without probing, backed by `detectLinuxDistribution` (`ID` plus `ID_LIKE` aliases for Arch/Ubuntu/Fedora/CentOS derivatives, null off-Linux or unknown) with a documented contract (`index.js`, `ui-settings-store.js`, `core-routes.js`, `linux-distribution.js`).
- **Connected server identity in the header (#145).** Remote runtimes show a `This server` menu with the deployment/distro icon, platform label, version, and copyable address, replacing the desktop services menu when connected. Copy uses the shared `copyTextToClipboard` fallback, open state is shared with the header shortcut, and Docker/Windows/macOS/Linux-distro icons are added to the sprite (`ConnectedServerMenu`, `serverPlatformIcon`, `serverPlatformLabel`, `Header`, `DesktopServicesMenu`, `clipboard`, `sprite`, `generate-icon-sprite`).
- **Container updates direct to Compose with release publishing (#145).** In-container `pichamber update` stays disabled; `DOCKER_DEPLOYMENT` capability now returns copyable `docker compose pull` / `docker compose up -d` commands with persisted-volume guidance. The Release workflow publishes `linux/amd64`+`linux/arm64` images on stable and RC tags (dry-run aware) and gates release finalization on its success; the manual Docker image smoke workflow stays parked (`package-manager`, `release.yml`, `docker-image.yml`).
- **Fresh-install draft starters preserved (#145).** The desktop settings migration preserves an absent starter list as the fresh-install sentinel for built-in starters instead of persisting an empty list, while still sanitizing legacy skill/command starters idempotently via `buildDraftStarterMigrationPatch` (`persistence`).
- **Tested Termux server setup (#147).** Install docs cover Android Termux with `pkg install nodejs clang make python` plus `npm install -g @pi-chamber/web --nodedir="$PREFIX"` for the node-gyp Android-headers workaround (`nodejs/node-gyp#3355`), normal `serve`/`status`/`stop`/`restart` use, no `nohup` foreground wrapping, and no systemd boot startup (`install.mdx`).

## [1.0.1] - 2026-09-16

Pi completion alerts, supported-runtime gates, and turn-status fixes since 1.0.0.

- **Pi completion and error alerts (#144).** A server-owned Pi daemon watcher delivers completion and terminal-error notifications across web/PWA, Electron, hosted mobile, and Capacitor mobile via Web Push, APNs/FCM relay, and native callbacks. Notifications fire only for completed work or terminal errors with stable deduplication tags, settle affected messages and tools, ignore bootstrap snapshots and interruptions, and suppress background push while an interactive client is visible unless always-notify is set. Bodies exclude prompt text, model output, tool output, and error details, and push registrations live in a private bounded store (`pi-notification-watcher`, `delivery-runtime`, `routes`, `notification-store`, `pi-session-store`, `useNativePushRegistration`, `push`, `notifications`).
- **Terminal errors show once per turn (#144).** Tool-heavy failed turns no longer render the same terminal error on every streaming assistant message; the final assistant message owns the terminal chat error while earlier continuing segments settle without error duplication (`streamReducers`, `event-reducer`).
- **Retired notification preferences removed (#144).** Subtask/question notification toggles and notification templates are removed from UI state, desktop/server persistence, and settings sync with a v20 UI-store migration, leaving Work completed and Errors event rows (`useUIStore`, `settingsSanitizers`, `settingsStoreSync`, `ui-settings-store`, `NotificationSettings`, `settings/search`).
- **Supported runtimes pinned to Node.js >=22.19.0 and Bun >=1.4.0 (#143).** Unsupported Node/Bun versions now fail fast before server startup or startup-service installation with clear upgrade guidance, while help/status/stop remain available. CI pins Bun 1.4.2 and Node 24, Docker uses Bun 1.4.2, `.nvmrc` tracks Node 24, and Electron keeps its bundled Node in-process. Linux x64 is supported on Node 24 and Bun 1.4.0/1.4.2 with Pi 0.85.1, gated by runtime smoke across Node 22.19/24 and Bun 1.4.0/1.4.2 (`runtime-requirements`, `server-runtime`, `cli-startup`, `pi-runtime-smoke`, `runtime-smoke`).
- **Background and dev servers prefer Node with Bun fallback (#142).** Background `serve` reuses the current supported Node executable, then probes PATH `node`, then falls back to the configured Bun binary instead of starting a half-working server; dev servers share the same helper with single-child lifecycle, and foreground serve stays inline with no spawned runtime (`server-runtime`, `dev-server`, `commands-serve`, `cli`).
- **Continuing assistant turns stay live across tool execution (#141).** `assistant.message.end` with `continuing: true` now keeps `streaming: true` and live `streamingMessages` ownership across the text-segment boundary, so the working footer no longer flashes settled mid-turn or freezes on later `tool.start` mutations; terminal and error ownership semantics are unchanged (`streamReducers`, `continuingMessageLiveStatus`).
- **Updater release notes render as markdown.** Desktop update checks consume the full changelog range and render GitHub release bodies with markdown instead of raw text, with fallback parsing that accepts numbered RC versions (`updater-check`, `main.mjs`).
- **Settings navigation icons refreshed.** Settings nav swaps to clearer icons (equalizer, server, brush, chat, voiceprint, puzzle, terminal-box, history, git-repository, global, PiChamber mark) and prunes unused sprite entries (`metadata`, `sprite`, `generate-icon-sprite`).

## [1.0.0] - 2026-09-14

Desktop menu repairs, separate client and server update status, and clearer npm guidance since 0.9.9.

- **Electron application menu actions work again (#140).** Renderer-owned menu commands now reach the full desktop UI through the preload event bridge, restoring About, Settings, update checks, the command palette, session and project navigation, theme controls, sidebars, terminal actions, help, diagnostics, and mini-chat. Native Electron roles remain in the main process, invalid payloads are ignored, and listener cleanup covers partial setup and unmounts (`useDesktopMenuActions`, `desktopMenuEvents`, `AppEffects`, `folderCycle`).
- **Remote desktop shows client and server updates separately.** About now reports both versions, checks each update feed, marks the outdated target, and opens the matching updater instead of combining desktop-client and connected-server state. Update channel rows use the saved server label when available and keep local desktop installs as one update target (`AboutSettings`, `DesktopUpdateChannelSettings`, `SettingsSection`, `useUpdateStore`).
- **The npm package README is easier to use.** `@pi-chamber/web` now leads with runtime requirements, package-manager install and one-shot commands, guided and non-interactive serve examples, a concise command table, automation guarantees, and security guidance (`packages/web/README.md`).

## [0.9.9] - 2026-09-14

Predictable server updates with transient workers and pollable jobs since 0.9.8.

- **RC updates select the highest available release.** Desktop and server RC subscriptions now compare the stable and numbered RC channel heads and offer the higher semantic version instead of requiring an intermediate stable update first. Stable subscriptions remain stable-only, and final releases continue to outrank prereleases of the same version (`updater-check`, `package-manager`, `DesktopUpdateChannelSettings`).
- **Server update channels with RC subscriptions (#139).** The server now supports `stable` versus `rc` update channels alongside the desktop app channel. RC subscribers compare `latest` and `rc` heads and are offered the newest eligible version; stable subscribers stay stable-only (`package-manager`, `routes`, `ui-settings-store`).
- **Desktop app and server channels are configurable.** Settings → About configures the desktop app channel over local Electron IPC and the server channel against the active runtime while the Local instance is active. Both persist host-local in `runtime-state.json` (`desktopUpdateChannel`, `serverUpdateChannel`, default `stable`), reject unknown values, and are searchable in Settings (`DesktopUpdateChannelSettings`, `Header`, `SettingsView`, `desktopSystemActions`, `persistence`, `settings/search`).
- **Managed systemd updates run in a transient worker.** Startup-enabled servers no longer refuse updates from inside `pichamber.service` on generic `INVOCATION_ID`: detection uses the generated unit marker plus cgroup leaf, and installs launch via `systemd-run` outside the service so the updater survives restarts. Non-secret job state persists under the PiChamber run dir with cross-process locking, worker liveness, and stale-job replacement, with deployment capability reporting for Docker, source checkouts, custom units, and ownership mismatches (`update-job-store`, `package-manager`, `cli-startup`).
- **CLI updates coordinate through jobs and systemd delegation.** `pichamber update` runs shared deployment-capability preflight with stable reason codes, delegates browser-terminal and in-service runs to the transient systemd worker, claims jobs for direct runs to prevent concurrent installs, records `installing`/`verifying`/`restarting` progress, and verifies the newly installed global package path. Generated systemd units are marked and systemd markers are stripped from persisted startup env (`commands-update`, `cli-args`, `package-manager`, `DOCUMENTATION.md`, `cli.mdx`).
- **Update installs return pollable jobs.** `POST /api/pi/update-install` returns 202 with a persisted job id and `GET /api/pi/update-install/:jobId` supports reconnect-safe polling across restarts. Capability is checked server-side before claiming jobs, version context flows into the launcher, and PTY shells carry `PICHAMBER_SERVER_TERMINAL` so custom-unit guidance only applies to server-descended terminals (`routes`, `update-job-store`, `terminal/runtime`).
- **Update dialog follows jobs and shows deployment commands.** Web update networking lives in `web-update.ts` with job-state polling across restarts, immediate worker-failure reporting, and lost-job handling. `UpdateDialog` follows `queued`/`installing`/`verifying`/`restarting`, preserves server-provided manual commands, and renders per-command copy actions with errors before commands (`web-update`, `UpdateDialog`, `server-update-events`, `useUpdateStore`, `Header`).
- **Job lifecycle and desktop checks hardened.** Runtime-scoped job observation, serialized newest-eligible desktop checks, and hardened RC feed handling keep one failed entity from blocking unrelated updates (`update-job-store`, `updater-check`, `main.mjs`).
- **Docs explain app/server channels and systemd flow.** App versus server channel ownership, transient-unit updates for startup-enabled servers, persisted job polling, and required manual actions for containers, source checkouts, custom units, and ownership mismatches (`cli.mdx`, `install.mdx`, `packages/web/README.md`, `packages/electron/README.md`, `terminal/DOCUMENTATION.md`).
- **Update channel settings show full channel names.** The Desktop app and Server update channel dropdowns now display `Stable` / `Release candidate` in the closed trigger instead of the raw `stable` / `rc` values. The server row keeps a single-line label with the connected host shown underneath, so both Updates rows share the same shape (`DesktopUpdateChannelSettings`).
- **Update dialogs show release notes for desktop and server releases.** Desktop updates now consume electron-updater's full-changelog arrays and limit them to the selected version range. When updater or hosted notes are absent, desktop and server checks read the exact GitHub release body before falling back to the selected tag's `CHANGELOG.md`; the fallback parser accepts numbered RC versions instead of silently dropping them (`updater-check`, `main.mjs`, `package-manager`).

## [0.9.8] - 2026-09-12

Desktop update channels, stream-epoch-bound sends, and startup-recovery hardening since 0.9.7.

- **Desktop update channels with RC subscriptions (#137).** Settings → About now offers Stable versus Release candidate while the Local instance is active. Stable reads only the `latest` updater manifests; Release candidate checks `latest` first, then `rc`, so it receives numbered RC builds and then the final stable. The subscription is host-local in `runtime-state.json` (`desktopUpdateChannel: stable | rc`, default `stable`), rejects unknown values, and is searchable in Settings. The release workflow publishes separate `latest*` and `rc*` manifests (`rc-mac.yml`, `rc.yml`, `rc-linux.yml`, `rc-linux-arm64.yml`), marks RC GitHub releases as prereleases, and publishes opt-in npm RCs under the `rc` dist-tag (`npm install -g @pi-chamber/web@rc`); the Electron setting does not affect npm installs (`updater-channel`, `updater-check`, `finalize-latest-yml`, `release.yml`, `ui-settings-store`, `DesktopUpdateChannelSettings`, `AboutSettings`, `install.mdx`).
- **Stable launches wire to the website; RCs stay quiet.** Stable releases require `PICHAMBER_WEBSITE_REPO_TOKEN` and send `site_refresh_requested` to `RyderAsKing/PiChamber-web`; prereleases skip the dispatch and docs sync. The docs-source workflow now only validates and archives `packages/docs` without auto-syncing a website (`release.yml`, `docs-source.yml`, `DEPLOYMENT.md`).
- **Sends bind to the stream epoch (#138).** Prompt, steer, and follow-up intents now carry the health-verified `streamEpoch`, and send identity is `kind + session + operationId + streamEpoch`. A missing, changed, or retired epoch becomes `STALE_STREAM_EPOCH` (HTTP 409) / `PiSendUnconfirmedError` instead of executing under the wrong daemon lifetime. Receipt lookups include the epoch and never invoke Pi; queued and composer sends hold for explicit Check-status review instead of cross-epoch replay (`send-operation-registry`, `session-daemon`, `routes`, `client`, `transport`, `messageQueueStore`, `useQueuedMessageAutoSend`, `ChatInput`).
- **Startup replay starts from a snapshot baseline.** Pre-bootstrap recovery streams omit `fromSequence`/`streamEpoch` until an epoch is established, and health preserves the restart-safe epoch so cursors stay scoped to the current daemon lifetime (`transport`, `client`).
- **Persisted session directories are revalidated.** Startup no longer trusts a stale persisted directory hint: web/desktop rediscover the session by id against the connected runtime, native mobile confirms against its authoritative catalog restore, and a failed lookup falls back to a current project without carrying the unverified session id (`pi-session-store`, `pi-session-context`, `last-session-cache`, `sync/DOCUMENTATION.md`).
- **Desktop credentials restore before URL-token minting.** Web bootstrap waits for `restoreDesktopRelayRuntime` before minting runtime URL auth tokens, so startup uses the active endpoint and credential instead of producing a startup 401 from a stale injected token (`runtimeConfig`).
- **Shell settings stay visible on remote runtimes.** Launch at login, tray, keep-awake, and performance-recording desktop settings remain available when the local Electron window uses a remote PiChamber runtime; only network-access controls stay local-only (`DesktopNetworkSettings`, `PiChamberPage`, `main.mjs`, `README.md`).
- **Release-branch workflow documented.** `CONTRIBUTING.md` now describes `release/X.Y.Z` stabilization branches, numbered `-rc.N` candidates, and cherry-pick forward-ports instead of merging the release branch back to `main`.

## [0.9.7] - 2026-09-12

A stability release for live connections, reconnects, and session recovery.

- **Device revocation now ends live access (#9).** Revoking a paired device immediately closes its authenticated event stream, terminal, and dictation connections, whether they are direct or relayed. Sign-out closes every tracked live connection while rotating the JWT secret. New SSE and WebSocket connections re-check the verified credential at establishment, so a revoked credential cannot win an in-flight token race. Revocations made by another process reach the running server within the bounded 15-second credential poll (`client-auth`, `ui-auth`, `terminal`, `stt`, `server`).
- **Event streams recover safely across server restarts.** Each daemon start has an opaque stream epoch. Clients reject stale-epoch events and cursors, then establish an authoritative baseline instead of replaying the wrong process's history. SSE setup and URL-token minting have deadlines; known authentication failures stop retrying and return to the existing authentication flow, while temporary failures keep local work and retry with bounded backoff (`session-daemon`, `transport`, `bootstrap`, `reconnect`, `runtime-auth`).
- **SSE connections have bounded cleanup and backpressure.** Server event streams install cleanup before subscription completes, stop subscriptions on disconnect or shutdown, and close slow readers once their buffered output reaches the 8 MiB limit or their drain deadline expires. Shutdown now has a finite termination deadline, so a stalled client cannot hold the server open (`event-stream`, `routes`, `server`).
- **Reconnect recovery preserves complete state.** Same-epoch replay no longer reloads resident sessions unnecessarily. A verified resync or epoch change queues bounded recovery for selected sessions and known directory catalogs; failed scopes retain retry obligations until they complete, and successful scopes remain usable. Epoch resets preserve drafts, attachments, optimistic prompts, navigation, and catalog metadata while replacing stale transcript cursors (`pi-session-store`, `sync`, `reconnect`).
- **Session deletion stays authoritative across runtimes.** Runtime-scoped deletion tombstones prevent a deleted session from returning from stale cache, replay, or reconnect data. The current-session deletion path opens the correct fresh draft without erasing unrelated session state (`pi-session-store`, `session catalog`).
- **Terminal and mobile connections tolerate temporary transport loss.** Terminal streams reattach after a runtime transport switch. Native mobile clients retain their saved endpoint, cached sessions, and drafts during an outage, pause sends until recovery, and use bounded foreground retries that do not overwrite an explicit disconnect or host switch (`terminal`, `MobileApp`, `mobile connection recovery`).
- **Desktop tray behavior is configurable.** General settings now let desktop users choose separate minimize and close behavior for the system tray. New installs minimize to the taskbar and hide on close; existing installations retain their previous tray preference until changed (`Electron`, `DesktopNetworkSettings`).

## [0.9.6] - 2026-09-10

Send reliability, revision-safe file saves, and file-search correctness release.

- **Deleting the current session opens a fresh draft (#123).** `deleteSession`/`deleteSessions` now route through `session-ui-store` so deleting the visible session clears the selection and opens a new-session draft instead of leaving a deleted transcript on screen. Deleting another session keeps the current selection, failed deletes stay put, and a session selected mid-delete wins without being stolen (`session-ui-store`, `SessionDialogs`, `session-ui-delete-navigation`).
- **`/api/fs/find` resolves workspaces and filters ignored files safely (#124).** Find uses shared workspace resolution with realpath boundary checks, directory stat, and 1–500 limit clamping, keeps result paths in the requested symlink space, and emits directory candidates for `type=directory`. Git-ignore filtering uses bounded concurrency with a shared in-flight cache and a configurable timeout (`PICHAMBER_GIT_CHECK_IGNORE_TIMEOUT_MS`, 2500 ms default), failing closed on error/timeout instead of returning possibly-ignored files, with regression coverage and contract docs (`fs/routes`, `fs/search`, `fs/DOCUMENTATION.md`).
- **Editor saves are revision-guarded with explicit conflict recovery (#125).** Reads expose opaque `v1:<size>:<mtimeMs>[:<sha256>]` revisions (`x-pichamber-file-revision`, `Cache-Control: no-store`), `GET /api/fs/stat` supports `?knownRevision=` fast-path checks, and `POST /api/fs/write` accepts `{ expectedRevision, overwrite }` with create-only `null`, explicit force, idempotent noop on identical content, per-file serialization, atomic temp+rename, and HTTP 409 `{ reason: 'file-revision-conflict' }` on stale writes. The UI keeps a revision cache, drops stale completions across file/runtime switches, reconciles stat updates, and offers reload/overwrite/compare via `FileSaveConflictDialog`; standalone `DiagramView` recovers without losing edits. CORS exposes revision headers for HMR/desktop/Capacitor, and the exact `~` sentinel resolves to the server home before workspace validation (`fileRevisionCache`, `useFileEditorSave`, `useFileViewerModes`, `useFileStatReconciliation`, `FilesView`, `DiagramView`, `files-errors`, `files`, `fs/routes`, `cors`, `workspace/host`).
- **Send operations deduplicate by stable identity with exact receipts (#126).** Clients label prompt/steer/follow-up sends with a stable `operationId`; the daemon claims `kind+session+id` before Pi activation, deduplicates identical retries to the original receipt (`deduplicated: true`), shares pending outcomes, rejects payload mismatches with 409 and expired retention with 410, and serves exact read-only `POST /api/pi/sessions/:sessionId/send-receipt` lookups (`accepted`/`pending`/`expired`/`unknown`) without invoking Pi (`send-operation-registry`, `session-daemon`, `routes`, `protocol`, `client`).
- **Receipts wait for Pi acceptance and survive preparation races (#126).** The daemon confirms SDK preflight before recording send receipts instead of acknowledging rejected prompts, preserves delivery intent across preparation races, separates pending attachment metadata for steering and follow-ups, and documents bounded dedup retention with acceptance/rejection/pending-duplicate/ordering coverage (`session-daemon`, `prompt-operations`, `prompt-preflight`).
- **Uncertain sends recover without replay (#126).** The UI forwards stable operation/message IDs with captured runtime and directory scope, disables automatic retries after uncertain responses, recovers only from exact accepted receipts, and preserves uploads when acceptance is unknown (`pi-session-store`, `pi/client`, `protocol`, `session-ui-message-routing`, `pi-session-connection`).
- **Follow-up and steering delivery is predictable (#126).** Follow-ups stay independent with atomic send claims, drafts and captured config survive dispatch, uncertain delivery pauses for read-only status checks, and capacity overflow rejects without deleting pending messages. `Queue` is renamed to `Follow-up` with saved behavior/defaults preserved, SDK pending counts surface in the composer, and follow-ups remain device-local (`ChatInput`, `QueuedMessageChips`, `messageQueueStore`, `queuedSendReceipt`, `useQueuedMessageAutoSend`, `composer/DOCUMENTATION.md`).
- **Steered turns keep honest timing (#126).** Working status requires ownership of the authoritative stream, steered turns show `Steering agent` live and `Worked for <duration> · Steered` when settled, and settled turns no longer invent a duration before completion (`TurnBlock`, `TurnItem`, `TurnWorkingHeader`, `assistantWorkingState`, `projectTurnRecords`).
- **Workspace edge cases hardened.** Branch-only history requests use the resolvable-base gate so a missing conventional `main` fallback never reaches the Git log API, and Git history scope follows `branchScopeAvailable` (`GitView`, `apps/DOCUMENTATION.md`).

## [0.9.5] - 2026-09-09

Pi-native cleanup, bounded performance, LAN reliability, and refreshed model catalog release.

- **Pi SDK 0.85.1 refreshes the OpenCode model catalog (#122).** Bundled `opencode.json` drops `deepseek-v4-flash-free` and picks up the upstream catalog fixes. Existing Pi sessions, credentials, settings, and custom models stay in place with no manual migration or cache deletion; custom additions and overrides still apply to the updated catalog. Adds disposable-directory catalog/session regression coverage (`sdk-upgrade.test.js`) and upgrade notes (`session-daemon/DOCUMENTATION.md`, `packages/web/README.md`, `@earendil-works/pi-coding-agent`). If a saved default points at a removed model, pick an available replacement.
- **File tree and daemon work stay bounded (#117).** The file tree builds one per-snapshot `fileTreeStatus` index (`openPaths` set, git status map, folder-badge ancestor counts) so rows answer with O(1) lookups instead of scanning changed files per directory, with gating that skips tree work when the Files surface is not visible (`fileTreeStatus`, `useFilesTree`, `FilesView`). The daemon keeps only a contiguous byte- and count-bounded replay suffix (1024 events / 8 MiB wire bytes, whole-event eviction, oversized events broadcast live but not retained with snapshot fallback) plus bounded idle runtime residency and replay (`session-replay`, `session-daemon`, `prompt-operations`). STT no longer queues work after shutdown (`worker-client`).
- **Session catalog is single-owner with concurrent-mutation reconciliation (#118).** The duplicate `useGlobalSessionsStore`/`globalSessions` list is retired; `pi-session-catalog` is the owner with `session-catalog-access` reads and `pi-session-catalog-feeder` wiring, reconciling catalog lists against concurrent create/archive/remove mutations instead of dropping live entries. Mobile last-session restore and widget snapshots move to focused owners (`mobileLastSessionRestore`, `mobileWidgetSnapshot`, `sessionDirectory`), session auto-cleanup threads the owning directory through archive/remove, and per-session selection preferences consolidate into `selection-store` (retiring `contextStore`, `contextUtils`, `permissionUtils`). (`pi-session-catalog`, `session-catalog-access`, `pi-session-store`, `session-ui-store`, `selection-store`, `useSessionAutoCleanup`, `MobileApp`, `AppEffects`).
- **Chat keeps one activity path with safe send gates (#118).** Assistant turns render through a single `TurnActivityRail`/`AssistantMessageBody` path; the duplicate tool-state owner (`useChatMessageToolsState`) is replaced by `useChatMessagePopupState`, unreachable response-lifecycle branches and `assistantMessageTypes` variants are removed, and render comparison covers the retained path (`renderCompare`, `StaticToolRow`, `chatDefaults.regression`). Queued auto-sends gate on live Pi session state instead of persisted history, response-style instructions inject only on the first user prompt (`responseStyle`), and unused session/viewport fields, retired streaming/directory state (`streaming`, `viewport-store`, `global-session-status`, `session-ordering`, `useSessionPrefetch`, bootstrap demands), and dynamic imports for already-bundled stores are removed. (`ChatMessage`, `AssistantMessageBody`, `TurnActivityRail`, `useAssistantMessageLifecycle`, `useQueuedMessageAutoSend`, `ChatInput`, `composer/DOCUMENTATION.md`, `sync/DOCUMENTATION.md`).
- **Retired Pi-duplicated and dead UI state removed (#118).** The Pi-native generic-agent registry/loading/selection layer (agents, `currentAgentName`, agent model selections, agent-mention parsing) and obsolete sync/bootstrap/permission plumbing (`child-store`, `global-sync-store`, bootstrap demands, directory shims, permission/question hooks) are deleted with consumer updates and owning-docs coverage. Chat/file/window defaults are fixed: obsolete presentation preferences (reasoning traces, collapsible thinking, draft persistence, spellcheck, wide layout, line wrap, file icons, changed-files pills, expanded tools, mermaid/user rendering modes, collapsible/sticky user, prompt navigator, split actions, `directoryShowHidden`, `fileViewerPreview`) and `userModelChoice`/`executionMeta` helpers are retired with `MANUAL-ONLY COLLAPSED` reasoning, always-markdown user text, always-wrap code, SVG mermaid, and edit-default file viewers plus regression coverage; server `ui-settings-store` allowlists drop the same retired keys so saved values cannot restore retired behavior. Gitmoji picker/matcher/preferences and `useGitmojiList` are removed. Window chrome is right-side classic minimize/maximize/close on frameless Windows/Linux (native traffic lights on macOS, none on web/mobile) with the persist v19 migration. (`config`, `session-ui-store`, `session-ui-types`, `persistence`, `appearancePersistence`, `ui-settings-store`, `ModelControls`, `useConfigStore`, `WindowsWindowControls`, `Header`, `TitlebarLeftControls`, `PiChamberVisualSettings`).
- **LAN HTTP works without `crypto.randomUUID` (#121).** New shared `createBrowserUuid` uses `crypto.randomUUID` when available and formats `crypto.getRandomValues` bytes as UUID v4 otherwise (no `Math.random` fallback; missing sources throw), so prompt IDs and mobile connections work on insecure LAN HTTP contexts across web, desktop, hosted-mobile, and Capacitor. (`uuid`, `mobileConnections`, `mobileConnectionStorage`, `pi-session-store`, `pi-session-connection`).

## [0.9.4] - 2026-09-07

Settings-safe idle activation, stable run timers across reload, and responsive Linux updates release.

- **Pi settings apply when sessions go idle (#115).** Provider catalog, project trust, resource, behavior, and prompt-template writes now persist immediately without interrupting active turns. Resident-runtime recreation queues behind a revision counter and flushes at the next safe lifecycle edge, staying pending across transient rebuild failures so a later edge retries; new sessions read the committed file at once. Responses carry a `deferred` flag through the public `/api/pi/*` projections so browsers distinguish saved-but-pending activation from immediate effect. Behavior, provider catalog, project trust, and prompt-template surfaces show saved-when-idle info instead of success or `SESSION_BUSY` errors via shared `isDeferredPiMutation` / `isSessionBusyError` helpers, and prompt-template mutations return deferred/busy distinctly instead of reporting a committed write as failed after a runtime switch (`session-daemon`, `prompt-operations`, `routes`, `protocol`, `client`, `mutation-status`, `usePromptTemplatesStore`, `BehaviorPage`, `useProvidersPageState`, `ProjectTrustDialog`, `PromptTemplatesPage`).
- **Agent and tool timers survive reload (#116).** The session daemon keeps a bounded per-session timing cache (2048 entries, cleared on delete and shutdown), projects `startedAt`/`endedAt` through `getSession` hydration, and samples `serverNow` on tool start/update/end (whitelisted on the public route projection) so a second client or browser reload keeps tool origins. The UI normalizes server-epoch stamps to the client clock via a shared `server-clock` helper (older runtimes without `serverNow` pass through), adopts `runStartedAt`/`serverNow` on bootstrap, reconnect, background refresh, and snapshot (busy or retry with a finite start, with repeated busy events no longer beating the first snapshot), hides the thinking-loader elapsed readout while `startedAt` is null, and prefers the server start over the local pending fallback once present so reload resumes the same count instead of flashing a fresh one (`session-daemon`, `routes`, `protocol`, `types`, `server-clock`, `sessionProjection`, `streamReducers`, `bootstrap`, `reconnect`, `session-activity-timing`, `pi-session-store`, `pi-session-connection`, `AgentThinkingLoader`, `ToolPart`, `WorkingPlaceholder`).
- **Hidden history pages keep loading.** `loadOlderMessages` now returns whether another page remains, and the new `useOlderHistoryDemand` hook keeps demand active across cursors: when a loaded page adds no scrollable height (records hidden inside an existing turn gate), it advances to the next server cursor without requiring a scroll event the browser cannot emit at `scrollTop 0`. `MessageList` uses the hook with viewport-anchored prepends, keeping underfill and near-top behavior unchanged (`pi-session-store`, `useOlderHistoryDemand`, `MessageList`, `sync-context`, `sync/DOCUMENTATION.md`).
- **Linux updates stay responsive (#113).** AppImage validation extracts asynchronously (`spawn` with timeout instead of blocking `spawnSync`), so a slow extraction no longer freezes the Electron window, with a heartbeat regression test. New `linux-package-update` support installs downloaded `.deb`/`.rpm`/`pacman` packages through the resolved native manager (`dpkg`/`apt`, `zypper`/`dnf`/`yum`/`rpm`, `pacman`) via an async elevated runner that unescapes electron-updater installer paths; polkit/sudo authentication no longer blocks the window, `desktop_restart` guards against re-entry, and `window-all-closed`/`before-quit` defer while the Linux installer owns shutdown (`linux-appimage-update`, `linux-package-update`, `main.mjs`, `README.md`).
- **Extension mode status stays live.** Stale hydration no longer erases a newer live `mode` extension status when a fetch lands behind an accepted live event, local live extension fields (`notices`, `errors`, catalog/session-tree revisions, editor) survive hydration regardless of sequence, and changing models always reapplies the selected thinking level since Pi resets thinking to the model default during `setModel` (`pi-session-store-helpers`, `session-ui-message-routing`).

## [0.9.3] - 2026-09-07

Large-session reliability, portable settings, and terminal/desktop polish release.

- **Large sessions open via bounded transcript pages (#112).** Opening a session whose projected transcript exceeds the 16 MiB daemon IPC frame no longer fails with a misleading `MALFORMED_DAEMON_RESPONSE`. `sessions.open`, `navigate`, `fork`, `clone`, and `create` now return metadata plus a byte- and count-bounded tail page; older history loads on demand through a new `sessions.messages` daemon command and `GET /api/pi/sessions/:sessionId/messages` (`before`/`limit` validated). The shared 16 MiB frame limit lives in `ipc-protocol.js` so client and daemon cannot drift, complete newline-delimited frames parse before the incomplete remainder is bounded, and oversized versus malformed frames map to distinct `DAEMON_RESPONSE_TOO_LARGE` / `MALFORMED_DAEMON_RESPONSE` 502 codes. Pages that start inside a tool loop anchor to the owning user message, a single unpageable message fails explicitly, and snapshots read the latest assistant directly instead of projecting everything. The UI carries `hasMoreBefore` / `beforeCursor` through `PiSessionDetailResponse` plus `piClient.getSessionMessages`, deduplicates older-page requests per cursor, merges pages with resident live records winning, preserves loaded history across reconnect tail refreshes, and loads older pages on underfill or near-top scroll with viewport anchoring; navigation replaces the branch and drops stale page state (`session-daemon`, `ipc-protocol`, `ipc-client`, `routes`, `protocol`, `client`, `sessionProjection`, `pi-session-store`, `pi-session-store-helpers`, `MessageList`, `sync-context`).
- **Portable preferences separate from machine state (#110).** `settings.json` now holds only allowlisted portable preferences (`__pichamberSettingsScope: portable-v1`) while host, device, and secret-bearing values live in `runtime-state.json`. `/api/pi/ui-settings` keeps its merged route contract, reading both files and splitting writes by scope; legacy flat files migrate automatically (local state written before the portable replacement, atomic writes, malformed files stay errors, unknown fields dropped by allowlist). Copying the portable file to another host no longer imports absolute project paths or that host's home directory. Electron persists install identity, host connections, local credentials, port, and window state in `runtime-state.json` with a pre-migration fallback to the legacy flat file, and the web CLI reads the desktop local port and client token from runtime state with the same fallback (`ui-settings-store`, `main.mjs`, `cli-paths`, `session-daemon/DOCUMENTATION.md`).
- **Terminal paste no longer duplicates input (#111).** Keyboard paste on Linux/Windows (`Ctrl+Shift+V`, `Shift+Insert`) now relies solely on the native xterm paste event, matching the existing macOS path, instead of firing both the native event and a manual clipboard read. One paste gesture produces one terminal input. Context-menu paste is unchanged (no browser paste event on click, so it keeps the manual clipboard read); copy shortcuts, `Ctrl+C` SIGINT behavior, and OSC 52 policy are unchanged (`TerminalViewport`, `terminalClipboard`).
- **Fresh installs keep reasoning expanded (#109).** The `collapseThinkingByDefault` install default flips from `true` to `false`, so new installs show a one-line reasoning trace unless the user opts into collapse. Existing persisted `true` values are preserved; only the missing-value default changes (`useUIStore`).
- **Linux desktop branding.** Linux packages ship the full hicolor icon set (16–1024px) generated from the PiChamber SVG mark via `bun run icons:brand`, `.deb`/`.rpm` gain a proper synopsis/description, and the desktop entry `Comment` is branded (`Run Pi Coding Agent sessions from the PiChamber desktop app.`). AppImage verification now checks the branded comment plus every hicolor icon path (`package.json`, `after-pack`, `verify-linux-appimage`, `generate-brand-icons`).

## [0.9.2] - 2026-09-06

Linux distribution and desktop update reliability release.

- **Native Linux packages.** Releases now include `.deb` and `.rpm` packages alongside portable AppImages for x64 and arm64. Package-manager installs retain Electron's normal Chromium sandbox and use the native package updater.
- **AppImage startup compatibility.** AppImages launch through a compatibility wrapper that passes `--no-sandbox` before Electron starts, avoiding the SUID sandbox failure on user-mounted filesystems. Installed `.deb` and `.rpm` packages keep the normal sandbox setup.
- **Safe AppImage updates.** Downloads are validated before replacement, the current image path is preserved for desktop shortcuts, and the previous image remains available until the restarted packaged UI confirms a successful launch. Failed restarts roll back on the next launch.
- **Startup diagnostics.** Missing packaged UI assets now show version, package, AppImage, and log diagnostics with recovery guidance instead of leaving a blank desktop window.

## [0.9.1] - 2026-09-06

Server-profile daemon isolation, first-run settings persistence, and public-launch cleanup release.

- **Pi daemon isolated by server profile (#103).** Dev/HMR and packaged servers (plus concurrent instances) no longer share or tear down each other's Pi daemon. Profile-scoped state covers sessions, folders, settings, snippets, model config, archive, client-auth pairing/remote-clients, git identity, STT config, and UI auth/passkeys, guarded by a cross-process lock with explicit `DAEMON_PROFILE_IN_USE` / `DAEMON_LOCK_UNAVAILABLE` / `DAEMON_OWNERSHIP_MISMATCH` errors and lease-aware supervisor restarts (`server-profile`, `cross-process-lock`, `supervisor`, `daemon-process`, `session-daemon`, `session-lease`).
- **Composer locks when a session is open elsewhere (#103).** A session leased by another instance now surfaces `SESSION_IN_USE`: send, voice, model, attach, and draft-target controls lock with a `Session is open elsewhere` placeholder instead of retrying into 409s. The transcript is preserved and the lock clears on the next successful hydrate (`ChatInput`, `protocol`, `pi-session-store-helpers`, `ChatContainer`).
- **Settings persist before the first folder (#106).** Appearance and model-preference autosave start right after desktop-settings sync, even with no folder selected. Local retention settings (`autoDeleteEnabled`, `autoDeleteAfterDays`, `sessionRetentionAction`) migrate from hydrated UI state when the server has no value, and providers/agents load in global scope on first run instead of skipping unknown/empty directories (`App`, `persistence`, `appearanceAutoSave`, `useConfigStore`).
- **Model favorites survive restarts (#104).** Model-preference autosave seeds from the current snapshot, flushes immediately on runtime switch and unmount, and only starts after settings sync; mini-chat and mobile init await settings before autosave so favorites are no longer lost across sessions (`modelPrefsAutoSave`, `persistence`, `App`, `renderElectronMiniChatApp`, `renderMobileApp`).
- **Git clone 404 fixed (#101).** Directory clone now posts to the registered `POST /api/fs/clone` route (was `/api/git/clone`), which supports stored Git identities and returns 409 for an existing destination, with server docs and regression coverage (`useDirectoryCloneAndAdd`, `fs/routes`, `fs/DOCUMENTATION.md`).
- **Mobile live feed tightened.** Phone-width chat uses a smaller semantic type scale, narrower message gutters, and compact activity-rail rows, tool indentation, expanded tool bodies, reasoning blocks, and task summaries. Desktop styling and larger controls are unchanged (`mobile.css`, `ChatMessage`, `TurnActivityRail`, `ReasoningPart`, `StaticToolRow`, `ToolPart`, `ToolExpandedContent`, `TaskToolSummary`, `AssistantTextPart`).
- **CLI machine modes are script-safe.** `--json`/`--quiet` seed before argument parsing so syntax errors still honor the strict JSON contract; `pichamber update` propagates warning/error exit codes in JSON and quiet output; `logs --lines` rejects non-positive-integer values instead of silently using the default; tunnel auto-start and `connect-url` auto-serve run quiet and non-interactive; QR art renders only on TTY so non-TTY `--qr` still emits a capturable pairing link; `--token-stdin` streams stdin with a 64KB cap (`bin/cli`, `cli-args`, `commands-update`, `commands-tunnel`, `commands-connect-url`, `cli-tunnel-profiles`, `package-manager`).
- **Documentation refreshed for public launch.** Reworked contributor setup, release guidance, security reporting, and reverse-proxy requirements; repositioned the README around the Pi-native product and added the Discord community link; updated install/quickstart/security/troubleshooting plus a new CLI reference (`cli.mdx`); refreshed mobile/runtime docs and project skills (`CONTRIBUTING.md`, `README.md`, `SECURITY.md`, `REVERSE_PROXY.md`, `packages/docs`, `packages/web/README.md`, `packages/mobile/README.md`, `packages/electron/README.md`, `.agents/skills`).
- **Maintenance:** removed stale OpenChamber-era planning, migration, research, and reference assets (`PROVIDERS_PLAN.md`, pi workstreams, `pichamber-pimigration`, per-message revert plan, research notes, badge/reference screenshots, mobile `HANDOFF.md`, `oc-dev.config` example), dropped the release-workflow Discord notification step, corrected desktop smoke defaults, and renamed the review workflow to `pr-checks` with a simplified release-build test script.

## [0.9.0] - 2026-09-05

Terminal renderer, guided CLI flows, Git header consolidation, and desktop performance recording release.

- **Terminal moves from ghostty-web to xterm.js.** Swaps the renderer to `@xterm/xterm` with the fit addon, keeps one mounted renderer per tab with directory-wide subscriptions so full-screen programs survive tab switches, adds a focused clipboard shortcut policy and xterm-aligned theme, and removes the `ghostty-web` dependency, type shim, patch, and legacy output helpers (`TerminalViewport`, `TerminalTabPane`, `useTerminalSessionStream`, `useTerminalTabsManager`, `terminalClipboard`, `terminalTheme`).
- **Terminal header collapses to a single row (#94).** Replaces the per-terminal tab strip plus new/restart buttons with a `TerminalTabDropdown` using shared dropdown-trigger chrome, portalled into the `ContextPanel` header left of maximize. Hosts without panel chrome keep a single local dropdown row (`TerminalView`, `TerminalTabDropdown`, `ContextPanel`).
- **Terminal viewport interaction fixes (#94).** xterm.js renders to canvas so the Electron native menu reports Copy/Paste as disabled: the shared context menu is now driven from the xterm selection (Copy/Paste/Select All) with the native menu suppressed on every runtime. The full-page terminal main view gains an opt-in close-view button back to chat, matching `DiagramView` (`terminalClipboard`, `TerminalViewport`, `TerminalView`, `MainLayout`).
- **WebSocket auth tokens bind to connections (#99).** `websocket()` accepts an explicit per-connection `oc_url_token` and `refreshRuntimeUrlAuthToken()` returns the token reserved for that dial, so terminal (`TerminalTransport`), Pi event streams (`transport`), and dictation (`DictationClient`) no longer race on the shared token. `clearRuntimeUrlAuthToken(expectedToken)` only clears when the expected token is still current, so a stale pre-open failure cannot invalidate a newer connection (`runtime-url`, `runtime-auth`, `terminalApi`, `transport`, `dictation-client`).
- **Guided serve and update flows (#98).** Explicit `pichamber serve` with no setup flags opens an interactive access, port, authentication, content, and process-mode wizard with a final review and confirmation; bare `pichamber`, flag-driven runs, non-TTY, `--quiet`, and `--json` stay non-interactive. `pichamber update` reviews old → target versions plus package manager and restart impact with `--yes`/`-y` to skip, verifies the installed version after upgrade, distinguishes previous/installed/latest in JSON and quiet output, and reports partial restart failures (foreground instances and stop failures) instead of silently skipping them. Tunnel `start` ends with a review and confirmation unless profile/mode are fully specified, broad `stop` confirms when more than one instance is affected unless `--force` or an explicit port is given, and `logs --quiet` emits raw lines (`commands-serve`, `commands-update`, `commands-tunnel`, `commands-lifecycle`, `commands-logs`, `cli-args`, `bin/cli`, `DOCUMENTATION.md`).
- **Git and diff headers consolidate into one row (#100).** Replaces `GitHeader` two-row layout plus the embedded `DiffView` toolbar with a single `GitUnifiedHeader` (branch, identity, change scope, sync, repository/diff overflow) and `IdentityDropdown`, portalled into new `ContextPanel` `gitHeaderSlot`/`diffHeaderSlot` following the terminal dropdown pattern. Upstream status folds into the sync tooltip, the dead PR chip wiring is removed, and mobile plus non-panel surfaces keep the inline toolbar with no action lost (`GitUnifiedHeader`, `IdentityDropdown`, `SyncActions`, `GitView`, `DiffView`, `ContextPanel`).
- **Git history and graph gain dedicated sidebar buttons (#97).** `History` and `Graph` move out of the Repository views overflow into their own ghost icon buttons (`h-8 w-8`) in the Git header.
- **Folder-cycle navigation follows the sidebar rail (#95).** `Ctrl+Shift+F` changed the active project and session but left the left folder rail highlighting the previous folder because selection was `SessionSidebar`-local. Selection is lifted into `useSidebarSpaceStore` so folder-cycle shortcuts move the rail exactly like a rail click; row-level session selection still never changes the view filter, with `folderCycleSelection.test.ts` regression coverage (`folderCycle`, `useSidebarSpaceStore`, `SessionSidebar`).
- **Electron process performance recording (#96).** Main process samples Electron CPU/memory metrics, Node heap, and web-contents count every 10 seconds and writes newline-delimited JSON under `<userData>/performance`, resuming after restart until disabled. Records carry aggregate process data only (no session IDs, paths, URLs, credentials, prompts, filenames, or message content). Renderer gets/sets enabled state through local-origin-gated desktop IPC, with a Settings → General → Diagnostics toggle plus search indexing (`process-performance-recorder.mjs`, `main.mjs`, `desktopSystemActions`, `DiagnosticsSection`, `PiChamberVisualSettings`, `README.md`).

## [0.8.2] - 2026-09-04

Prompt-template safety, shortcuts, background worktree tasks, and reliability fixes.

- **Prompt template edits no longer kill sessions.** Creating, updating, or deleting a prompt template no longer calls `runtimeRegistry.disposeAll()` and no longer fails with `SESSION_BUSY` while a runtime is streaming. Idle runtimes pick up the change through Pi `session.reload()` in place (session file, ID, and transcript untouched); busy runtimes defer until `agent_settled`/compaction completion. Global changes fan out to all runtimes, project changes stay scoped to that directory, and committed files return immediately while activation is deferred (`session-daemon`, `extension-bridge`, `prompt-operations`).
- **Terminal and dictation WebSockets survive restarts (#92).** `oc_url_token` minted at `/auth/url-token` is now an `EncryptJWT` (`dir`/`A256GCM`) sealed with a key derived from the persisted JWT secret instead of an in-memory map, so a server restart no longer invalidates a token the browser may still use for `/api/terminal/ws` or `/api/stt/ws`. Global sign-out still rotates the secret and invalidates outstanding tokens (`ui-auth`).
- **Shortcuts pruned, folder cycling added.** Removes dead bindings (`go-to-line`, `terminal-expanded`, `toggle-files`, prompt-navigator toggle, right-sidebar git/files tabs, services-tab cycle) and their Header/FilesView/keyboard/Electron-menu handlers, renames `toggle_right_sidebar` to `open_right_sidebar`, and adds `cycle_session_folder` / `cycle_draft_folder` backed by a new `folderCycle` module with unit tests. `HelpDialog` widens to Settings-window size with a two-column grid (`shortcuts`, `folderCycle`, `useKeyboardShortcuts`, `HelpDialog`, `KeyboardShortcutsSettings`, `main.mjs`).
- **Model picker ignores key repeat (#82).** Holding `mod+shift+m` no longer re-triggers the model selector on auto-repeat keydowns (`shouldHandleModelSelectorShortcut`).
- **Worktree creation moves to background tasks (#85).** New-session worktree sends are non-blocking: a `Worktree queued` toast fires and a fresh draft opens while the captured prompt materializes on `setup-ready`. Replaces the global banner with `BackgroundTasksMenu` (hidden when empty, no count badge, leftmost of the header right-side buttons) plus `WorktreeCreationToasts`; draft helpers and `useWorktreeCreationStore`/`session-ui-store` updated with regression tests.
- **Retention cleanup threads the owning directory (#84).** `PiSessionStore.archive/remove` accept an optional directory and resolve explicit arg → `catalog.byId` → focused sessions, `PiService.deleteSession` forwards `scope.directory` as `?directory=`, and `useSessionAutoCleanup` passes the resolved directory through. Fixes foreign-session `INVALID_SESSION` rejections when cleanup candidates live outside the focused folder, with client/store/candidate plus server owning/wrong-directory regression tests.
- **Activity and response reveal gates separated (#90).** `TurnAssistantBlock` now gates only final-response messages (filtering activity-rail `activityPartIds`, tool-only records, and progress text projected to the rail) instead of raw message count, and `TurnActivityRail` hides the `Load earlier activity` control while collapsed. Large settled turns still defer behind `Load earlier response` / `Load full response` at the 32-message boundary (`TurnAssistantBlock`, `TurnItem`, `TurnActivityRail`).
- **Tool and thinking presentation polish (#86).** Expandable tool rows hug context text instead of stretching `surface-subtle` across the row with duration pinned far-right like static read rows, static skill/read rows normalize to `items-center` rhythm, and thinking headers share a 20px line box (`items-center`, `h-5`, `leading-none`, preview at markdown size) so mono glyphs no longer drop (`ToolPart`, `StaticToolRow`, `ReasoningPart`).
- **Copy working directory in the header session menu (#87).** Adds a copy-CWD action to the header session menu (`Header`).
- **Dialog copy fixes (#88, #89).** Drops stray literal backslashes from quoted names in the Archive session, folder delete, desktop host-switcher toast, git-identity delete, and dev-server error copy (plain quotes matching `HeaderRetentionDialog`), and makes close-worktree warnings legible in dark and light themes (`ConfirmDialogs`, `SidebarSpacesBar`).
- **Relay test reliability (#83).** Scripted relay client test finishes async setup before dialing so the loopback socket cannot emit its one-shot `open` before the listener attaches (`host-client.test.js`).

## [0.8.1] - 2026-09-04

Turn activity timeline, authoritative live status, and attachment upload fix release.

- **Unified turn activity timeline.** Assistant turns now project reasoning, progress text, and tools through one chronological disclosure rail (`TurnActivityRail`, `TurnWorkingHeader`, `turnActivityModel`, `turnActivityDisclosure`, `useTurnToolsState`) with a one-line working header (live status while running, `Worked for <duration>` when settled) and batched tool reveal that preserves per-message expansion caches. Assistant message body, reasoning, and text parts align with the rail without rebuilding settled siblings during streams.
- **Live activity status is authoritative.** `useAssistantStatus` derives working/thinking/tool phrases from live channels (streaming assistant message, Pi snapshot, session activity timing) instead of persisted history, with normalized tool-name mapping (dotted/suffixed names plus expanded edit/search/fetch/task phrases) and authoritative start time. Temporary fallbacks clear when live state arrives; fetch failure never masquerades as idle.
- **Running-tool shimmer scoped to live verbs (#81).** Reintroduces `oc-shimmer-verb` with CSS-owned transparent fill reusing `AgentThinkingLoader` gradient stops/keyframes, a reduced-motion static dim fallback, and settled rows on static dim — without restarting sweeps on streaming remounts or touching footer gating (`MinDurationShineText`, `index.css`).
- **Refined tool presentation.** Compact static rows (`StaticToolRow`) for navigation tools plus refined expandable `ToolPart` headers, task summaries, and shared row typography; docs updated (`parts/DOCUMENTATION.md`).
- **macOS/Windows build fix.** Renames case-colliding `ChatSurfaceContext.tsx` to `chatSurfaceProvider.tsx` and updates imports so case-insensitive checkouts build.
- **Attachment uploads unblocked on desktop/mobile.** CORS preflight now allows `x-pichamber-mime` for `POST /api/pi/attachments`, fixing image uploads from `pichamber-ui://app`, `capacitor://localhost`, and loopback HMR (`cors.js`).

## [0.8.0] - 2026-09-03

Snippets, prompt templates, command catalog, streaming polish, and architecture consolidation release.

- **Snippets and prompt templates are now first-class.** Server adds a PiChamber snippets store backend with CRUD plus native commands catalog routes; Pi client and protocol are directory-scoped with snippets and commands. UI adds an ID-based snippets store with directory-scoped UI, a prompt-templates store/page with variable helpers, insert-only draft starters pinned to prompt templates (including one-time built-in text starters on the new-session welcome screen), and separate Snippets vs Prompt-templates settings surfaces with search. Skill mentions render as `/skill:name` links.
- **Composer slash and skills align with Pi resolution.** Adds a shared command catalog with executable invocation identity, clears runtime-scoped catalogs on endpoint reset, and integrates the catalog into the composer. Removes PiChamber-owned slash commands, refines command source filters, and keeps extension-command sessions on the composer-first empty surface. Session titles gain a shared helper with awaiting-first-prompt titles, and awaiting-first-prompt label plus extension toast delivery are fixed.
- **Chat streaming polish (#79, #80).** Fluid streaming arrivals with live tool/thinking shimmer and stable footers, stabilized streaming footers and tool states, pixel-grid Dots loader with shimmer status and footer arrival fade, and a copy button next to the composer branch name. Also removes the composer drag ring while keeping drop overlay edges distinct and widens chat columns (60rem base, 76rem wide).
- **Faster, more reliable new-session sends.** New-session sends show instant pending feedback, preserve feedback through dispatch, hide empty assistant echo until first renderable content, and speed up dispatch. Attachment drafts survive session switches with files kept consistent through send and render; relay connects fail fast with diagnostics instead of hanging on stall and handle already-connected host state.
- **Mobile and desktop UI polish.** Mobile new-session action moves to a floating button at the sidebar bottom, stale mobile header on session switch is fixed, composer changes trigger and header alignment are corrected, working loader type matches the stream with tool-sized timer, desktop header title/metadata collapse to a single line, performance overlay is draggable, model picker drops sorting/footer, and worktree close gains a safe confirmation flow.
- **Reduced surface.** Removes legacy desktop SSH instance manager, AI commit generation, deprecated context workflows, obsolete project notes surface, and dead presentation wrappers; docs align with the reduced feature surface. Attachment filename CORS header is allowed for browser uploads.
- **Architecture consolidation preserving behavior.** Stacked on `pichamber/reduce-size-p1`, this is a behavior-preserving consolidation that merges duplicated mobile/desktop Files and Git implementations, decomposes large config, UI, Git, session, persistence, chat, message, tool, and composer modules into focused owners (including shared Files/Git mobile chrome), cleans up the runtime Git contract, and removes shallow/dead wrappers; review fixes restore private relay client URL parameters (`v`, `role`, `serverId`, optional `grant`) and retryable handshake timeouts with regression tests.

## [0.7.2] - 2026-09-01

Attachments, worktree, extension, and startup reliability release.

- **Attachments upload before the prompt leaves.** Composer picker, drop, and paste now create card previews immediately and stream each file to `POST /api/pi/attachments` as `application/octet-stream` with `x-pichamber-filename`/`x-pichamber-mime` before prompt dispatch. The composer shows one strip inside the card that wraps on wide layouts and scrolls on narrow layouts; each card reads its own `preparing` / `uploading` (determinate progress when the runtime reports bytes) / `ready` / `failed` / `expired` state from `input-store.ts` with Retry and Remove actions. `Send` and `Queue` are gated until every draft attachment is `ready` (`Uploading attachments…` / `Retry or remove failed attachments` on the send/queue buttons and as toasts), keyboard submission repeats the gate, and queueing detaches cards without deleting server uploads. Prompt dispatch keeps cards visible until Pi accepts the prompt; payload-too-large, network, and runtime-changed failures leave attachments available for another attempt instead of clearing them. Server validates filenames, enforces expiry/TTL and per-file limits in `attachment-store.js`, supports `DELETE /api/pi/attachments/:id`, and the web client exposes `uploadAttachment`/`deleteAttachment` plus `runtime-upload.ts` progress reporting. Queued messages serialize ready attachments for persistence and restore (`#70`, `runtime-upload`, `attachment-store`, `ChatInput`, `FileAttachment`, `input-store`, `session-ui-store`).
- **Background worktree creation no longer steals focus.** The submit that starts a draft worktree captures its draft snapshot, prompt, and model config and keeps the returned receipt through completion. Selecting another session while the worktree builds no longer redirects the prompt or steals session focus; materialization creates the worktree session with `select: false` and prompts its new directory in the background, leaving the current session and active directory untouched. Failure preserves the draft and never falls back to the source checkout (`#71`, `useDraftWorktreeCreation`, `pi-session-store`, `session-ui-store`, `session-actions`).
- **Extension state hydrates on open and reconnect.** `sessions.open` and `session.snapshot` now include live extension state (`extensionStatuses`, `extensionWidgets`, `extensionDialogs`, `extensionPanels`, `extensionApps`, `extensionTitle`) built by `projectExtensionSnapshotState` and seeded from the daemon's per-session maps. First attach after a cold start no longer misses one-time startup statuses before the browser stream connects, and a second tab reopens with the same live panels (`#75`, `session-daemon`, `routes`, `event-reducer`, `bootstrap`, `reconnect`).
- **Large settled history no longer rebuilds on every token.** Settled assistant turns with long histories defer older blocks behind `Load older history` / `Load all history` (deterministic `TurnAssistantBlock` + `turnAssistantReveal`), so live replies avoid rebuilding the whole transcript and `MessageList` virtualization stays cheap (`#73`, `MessageList`, `TurnItem`, `TurnAssistantBlock`).
- **Interactive `startup enable` and `pichamber version`.** In an interactive terminal with no setup flags, `pichamber startup enable` now walks through access (`This machine only` / `Local network` / `Custom bind address`), port (1–65535 validated), authentication (`Use configured password` / `Enter a password` with confirmation / `Generate a secure password` / `No password` when local), and a final confirmation before installing the native service. Flag-driven, non-TTY, `--quiet`, and `--json` runs stay non-interactive. Re-running enable rewrites and restarts the systemd unit (`daemon-reload` + `enable` + `restart`) so new settings take effect instead of requiring a manual restart. Adds `pichamber version` (and `--version`) that prints the installed package version and supports `--json` (`bin/cli`, `cli-args`, `commands-startup`, `cli-startup`, `DOCUMENTATION.md`).
- **Web updates use the correct Pi endpoint and a detached launcher.** The client now posts to `POST /api/pi/update-install` (was `/api/pichamber/update-install`) and the server validates the install is a trusted global package-manager copy before spawning a detached updater (`pichamber update --quiet`, `detached` + `stdio: ignore`). Container and systemd-hosted servers are refused with an actionable message instead of attempting an in-place replace (`#74`, `UpdateDialog`, `routes`, `package-manager`, `launchUpdateCommand`).
- **Directory focus no longer loops on Windows spellings.** The chrome bridge compares normalized path identities (slash style, drive-letter case, trailing separator) before writing the daemon focus back into `useDirectoryStore`, preventing an update loop between `C:\\repo` and `C:/repo/` (`AppEffects`, `normalizePath`).

## [0.7.1] - 2026-09-01

Composer, project, and desktop-auth polish after 0.7.0.

- **Thinking changes wait until send.** Composer thinking-level picks stay local until the next send, so mid-turn or idle picker changes no longer rewrite the active session (`apply-composer-thinking`).
- **Skills trust without a popup.** Opening a project no longer shows a trust dialog for skills; PiChamber projects are trusted automatically.
- **Worktree create stays in the background.** Creating a worktree shows global progress instead of blocking the composer, so you can keep chatting while checkout finishes (#66).
- **Desktop reload keeps the last host unlocked.** Reloading an Electron window reapplies the stored client token for the hydrated last runtime before the password gate runs (`restoreDesktopRelayRuntime`, #65).
- **Projects settings match other pages.** The Projects settings page follows the Providers/Skills layout, and the Settings nav no longer repeats the PiChamber heading (#63, #69).
- **UI polish.** Left sidebar border removed, tablet composer padding and header burger aligned with desktop, and the OpenAI logo shows for the `openai-codex` provider (#64).

## [0.7.0] - 2026-09-01

Streaming reliability and faster session startup.

- **Live turns survive reload.** Reopening a chat that is still running restores the working/tooling state from `getSession` (`isStreaming` / `lifecycle: 'busy'` plus in-flight tools) instead of showing a settled transcript until the next token.
- **Event stream stays attached.** Transport switches reconnect from the last accepted sequence without treating a disconnect as an empty session. Missed replay windows force-hydrate from an authoritative snapshot.
- **Remembered desktop host auth.** Reloading an existing Electron window reapplies the selected remote host URL and stored client token so a remembered password is not prompted again (`startup-url-selection`, `main.mjs`).
- **Warm sidebar catalog.** Stable session-list metadata is cached per runtime and restored as idle rows before directory lists return. Failed folder refreshes keep cached rows; authoritative empty lists persist an empty tombstone. Busy/retry and hydrated transcripts are never restored from cache (`pi-session-catalog-cache`).
- **Faster crowded folder lists.** `sessions.list` reads up to eight JSONL session files at a time in a directory. One unreadable or header-malformed file still fails that folder only.

## [0.6.0] - 2026-08-25

Worktree-aware sidebar and no-folder session fixes.

- **Worktree-specific busy indicator.** When a project has linked worktrees, the sidebar now shows the busy spinner on the exact worktree that is running. Collapsed projects aggregate activity on the project row; expanded projects show the spinner only on the primary checkout or the linked worktree that is actually busy. Single-project and no-worktree behavior is unchanged (`SessionSidebar` → `activeDirectoriesByProject`, `SidebarSpacesBar` per-worktree `AgentThinkingLoader`).
- **Sessions without a folder stay global.** Sessions created with “Don’t work in a folder” at literal `~` no longer leak into every registered project’s ownership bucket or focused catalog slice, so switching folders cannot retain or select an unrelated home session. `isKnownActiveSessionDirectory` and directory-ownership logic now scope correctly to authoritative known directories and global session home, with header location hiding the stale active project for home sessions (#59).
- **Electron update manifest verification handles multiple artifacts.** `verify-update-manifest.mjs` now finds the expected artifact by matching its URL among multiple `files` entries instead of requiring exactly one, fixing checksum validation for macOS `latest-mac.yml` which lists both DMG and ZIP.
- **Sidebar labeling.** “All sessions” is now labeled “All Folders” across the sidebar and docs; global/home sessions carry the neutral “No folder” shade and correct empty states when no folder is selected.

## [0.5.2] - 2026-08-25

Folder-scoped session reliability release.

- **Folder switching shows the correct sessions.** Home sessions no longer enter every registered project's ownership bucket or focused catalog slice, so changing folders cannot retain or select an unrelated home session.
- **Explicit no-folder sessions.** The new-session picker always offers "Don't work in a folder" at literal `~`, whether the runtime home is registered as a folder or not. The selection remains stable instead of snapping back to the active project.
- **All folders keeps global sessions accessible.** Sessions created at `~` appear only in All folders, carry a "No folder" secondary label, and use a neutral theme-aware background. Project views remain strictly folder-owned.
- **Release integrity.** Desktop release jobs independently verify macOS, Windows, and Linux updater-manifest checksums against their generated artifacts. The npm job publishes the exact attached tarball and verifies its SHA-512 integrity, SHA-1 shasum, and downloaded registry bytes.

## [0.5.1] - 2026-08-25

Focused composer and reload reliability release.

- **Repository-free sessions.** The new-session folder picker now offers "Don't work in a repository", creates the session in the connected runtime's home directory, and shows those home sessions in every project folder. Literal `~` and expanded-home catalog entries merge without duplicate rows.
- **Reload restores context.** Reloading the web or desktop renderer preserves the selected runtime and its last active session instead of reverting to Local server. Runtime endpoint persistence remains credential-free, and Capacitor mobile keeps its existing validated restore flow.
- **Safe worktree names.** Small-model utility inference now runs in an isolated Pi text-transformation session without coding-agent instructions, repository context, skills, extensions, templates, or tools. Worktree naming accepts only a complete lowercase ASCII hyphenated slug within 48 characters; conversational or malformed replies fall back to the deterministic task-derived name.

## [0.5.0] - 2026-08-24

Pi extension release: existing extensions now run inside PiChamber's session daemon, their commands and standard UI prompts work across clients, and extensions can add native cards, panels, forms, and sandboxed app views to the workspace.

- **Pi extensions run in PiChamber.** The session daemon loads global and trusted project extensions through Pi's standard discovery flow. Registered tools, commands, lifecycle hooks, prompt modifications, and session state work without a PiChamber-specific dependency; child-process extensions resolve the real `pi-coding-agent` binary inside the detached daemon (`session-daemon`, `extension-bridge`).
- **Extension dialogs and live UI.** Standard `ctx.ui` select, confirm, input, editor, notification, status, and widget calls render in web, desktop, hosted mobile, and Capacitor clients. PiChamber's versioned extension protocol adds validated markdown, key-value, list, table, progress, badge, and code cards; reconnect-safe live panels; structured forms; command actions; and script-only sandboxed app views (`extension-protocol`, `extension-ui`, `ExtensionDialogOverlay`, `ExtensionStatusWidgets`, `ExtensionMessageCard`, `ExtensionPanelDock`, `ExtensionAppSurfaces`).
- **Extension commands in the composer.** Registered slash commands appear in autocomplete and dispatch to their extension with arguments. Settings can pin commands as composer buttons and bind global shortcuts without shadowing built-in shortcuts (`CommandAutocomplete`, `ComposerCommandTriggers`, `CommandTriggersSettings`).
- **Extension state stays in sync.** Model and thinking-level changes made by commands such as `/balance` or `/juicer` now update the composer instead of being overwritten by stale local selection. Dialog responses are validated, ANSI and truecolor dialog content is normalized on mobile, notifications appear as toasts and transcript cards, and extension listings expose opaque IDs rather than host paths (`model-selection-sync`, `ansi`, `extension-bridge`).
- **Faster worktree switching.** Changing sessions or worktrees no longer recreates the project list. Filtered worktree views remove redundant group headers and indentation, while draft target controls and pending-change details are more compact (`useProjectsStore`, `SidebarProjectsList`, `SidebarSpacesBar`, `DraftTargetSelectors`, `PendingChangesBar`).
- **Mobile composer polish.** Speech recording no longer shows a timer that crowds the mobile composer, and long model and thinking-level labels use tighter limits (`ComposerVoiceInput`, `ModelControls`, `ThinkingLevelControl`).
- **Pi-native cleanup.** The remaining internal OpenCode compatibility clients, status/config helpers, route aliases, and fallback contracts have been removed. PiChamber now uses the Pi-native session, settings, Git, and runtime paths directly.
- **Release integrity.** npm publishing now publishes the exact tarball attached to the GitHub Release, then verifies its SHA-512 integrity and SHA-1 shasum against npm metadata and the registry download before attaching it (`release.yml`).

## [0.4.0] - 2026-08-24

Worktree, composer, skills and voice release: linked Git worktrees become first-class peers, branch checkout is deferred until send, Pi skill reads render as navigation rows, and final-only speech dictation ships with waveform feedback.

- **Git worktree integration.** Linked worktrees are auto-discovered via `git worktree list --porcelain` regardless of filesystem location and owned by their registered project — never as separate projects. The composer folder picker and sidebar show them as indented branch rows under the owning project; selecting one filters sessions and targets `New session` without registering another project. A new `Current checkout` / `New worktree` composer mode treats the selected branch as `Start from`, derives a `pichamber/<name>` branch with the configured small model (local slug fallback, never blocking), creates the worktree without mutating the source checkout, waits for `setup-ready` (`Creating worktree…` → `Checking out files…` → `Setting up project…` → `Starting session…`), then creates and sends against the server-confirmed directory. Failures preserve the draft and prompt and never fall back to the source checkout. Server adds `GET /api/git/worktrees`, `POST /api/git/worktrees/validate`, `POST /api/git/worktrees`, `GET /api/git/worktrees/bootstrap-status` and `POST /api/pi/small-model/generate` (Pi-native one-shot, no tools/persistence); `getWorktrees` now exposes `isPrimary`/`detached`/`locked`/`prunable` and throws on failure; runtime-scoped discovery is coalesced, visibility-bounded and preserves the previous list on failure (`useWorktreeStore`, `worktree-discovery`, `pi-session-catalog-feeder`, `known-session-directories`, `sessionOwnership`, `projectResolution`, `useConfigStore`, `ChatInput`, `small-model-generation`).
- **Composer defers branch checkout until send.** Picking a different branch now records a directory-and-runtime-scoped draft intent without touching Git; the first send confirms surrounding sessions and completes checkout with `expectedCurrent` + `localOnly` preconditions before creating the session, with a dedicated confirmation dialog when other local branches would be disrupted (`useDraftTarget`, `useDraftBranchCheckout`, `DraftBranchCheckoutDialog`, `DraftTargetSelectors`, `session-ui-store`).
- **Pi skill reads render as navigation rows.** `skill` tool calls render as compact navigation rows like file reads, with pill alignment and hidden `id`, improving skill discoverability on desktop and mobile (`skillToolPresentation`, `ProgressiveGroup`).
- **Final-only speech dictation.** Composer gains hold-to-talk dictation with final-only transcripts, canvas waveform visualizer, audio worklet capture, thinking-level slider and mobile footer integration; no provider is required beyond the model catalog (`dictation-client`, `audio-capture`, `audio-worklet`, `ComposerVoiceButton`/`Visualizer`/`Input`, `DictationSettings`). Includes `fix(ui): keep dictation composer height stable`, `perf(ui): scroll dictation waveform on canvas`, and `feat(ui): align dictation controls with composer footer`.
- **Remote development WebSocket fix.** Authenticated dev WebSockets are now proxied through the PiChamber server so HMR and provider streams remain authenticated on remote hosts (`fix(web): proxy authenticated dev websockets`).
- **Mobile parity fixes for v0.3.2 / v0.3.3.** Subtask "Open subtask session" now closes the sessions sheet and workspace drawer on dedicated mobile after switching sessions (`MobileApp`, `mobileAppContext`, `MessageBody`); fork-family accent paints a 3px solid `borderLeft` on phone/tablet where the previous 11% wash was invisible against `bg-sidebar` (`forkFamilyColor`, `SessionNodeItem`); persisted `ui-store` v16→17 re-sanitizes `contextPanelByDirectory` and strips `chat` from `contextRailOrder` for stale hosted-mobile tablet tabs (`useUIStore`); four `Refresh catalog` / `Refresh providers` buttons use `size="sm"` on mobile to hit the 36px touch target (`ProvidersPage`).
- **Polish.** Sticky folder label deduplication, fork session prompting and mobile color fixes, and docs for Git worktree and small-model generation.

## [0.3.3] - 2026-08-22

Hotfix for the 0.3.2 desktop startup crash.

- **Fixes immediate Electron crash on every platform.** 0.3.2 shipped a regression in the retry-limit feature: the session daemon imported the PiChamber data-root from `../pichamber-data-dir.js` instead of `../../pichamber-data-dir.js`, so the Electron main process (and the web server) failed at startup with `ERR_MODULE_NOT_FOUND`. The import is now correctly resolved and the desktop app again starts and serves the Pi session daemon (`session-daemon`). Re-bundle the Electron main (`bundle:main`) after this change; installed 0.3.2 users should update to 0.3.3 via `pichamber update` or the auto-updater.

## [0.3.2] - 2026-08-22

Remote access and consistency release: remote terminal works over LAN/tunnel again, agent run duration is identical on every device, desktop clients can pair new devices, and Cloudflare Tunnel external access ships end to end.

- **Remote terminal WebSocket fix.** Browser WebSocket upgrades cannot send headers, so remote clients mint a 60-second `oc_url_token`; the server's URL-token gate had no WebSocket allowlist, so every non-local terminal connection failed with "HTTP Authentication failed". `/api/terminal/ws` is now an explicit URL-token WebSocket path (still origin-checked, still scoped, unknown upgrade paths still rejected), restoring remote terminals over direct LAN, reverse proxy, relay, and tunnel (`ui-auth`, `terminalApi`).
- **Consistent agent working duration across devices.** The daemon now owns the authoritative turn start: `session.lifecycle` busy/retry events, snapshots, and session details carry `runStartedAt` plus `serverNow`, and clients derive elapsed time from the server clock offset instead of local observation. Opening the same running session on a second device (or after reload/reconnect) shows the same duration instead of restarting from zero; completed/failed/interrupted turns settle identically everywhere (`session-daemon`, `routes`, `protocol`, `session-activity-timing`, `pi-session-store`).
- **User-configurable default retry limit.** Sessions settings gains a Default retry limit control (0–10 retries, default 3) persisted in the PiChamber sidecar and applied to new sessions through Pi's `retry.maxRetries`; explicit per-run values keep precedence. 0 disables automatic retries (`settings-store`, `session-daemon`, `DefaultsSettings`).
- **Cloudflare Tunnel external access.** A server-owned tunnel manager wires the previously unwired Cloudflare provider into the live server: quick, managed-remote (token + hostname), and managed-local modes with status, start/stop, doctor diagnostics, one-time bootstrap connect links, and secret handling that stores tunnel tokens mode-`0600`, reports only presence booleans, and redacts everything else. Routes are authenticated; docs cover setup, required Cloudflare token permissions, and systemd (`tunnel-service`, `server/index.js`, `install.mdx`).
- **Desktop clients can pair new devices.** Trusted paired-desktop client tokens may now create short-lived pairing tickets through a narrowly scoped auth path (separate from general device management, which stays UI-session/desktop-local only). Tickets stay one-time, time-limited, revocable, and rate-limited on redeem; mobile and other client kinds remain blocked from creating pairings (`core-routes`).
- **Forked sessions render like normal sessions.** The sidebar drops the nested fork tree and its dropdown: every session sits in the unified recency order, and fork families are identified by a deterministic per-family accent color derived from the family root ID — stable across clients, reloads, and restarts (`useSessionGrouping`, `SessionNodeItem`, `forkFamilyColor`).
- **Sidebar archive on touch devices.** The hover archive action is now desktop-only; tablets and phones manage archive/delete through the press-and-hold context menu, preventing accidental archives from ordinary taps (`sessionQuickActions`, `SessionSidebar`).
- **Provider model visibility fixes.** Show all / Hide all publish immediately and deduplicate reliably (rows re-render via the shared hidden-models check), and the Refresh catalog button is now an accessible icon button with loading state, disabled state, and success/error feedback (`ProvidersPage`, `useUIStore`).
- **Snippet editor opens in Write mode.** New snippet creation defaults to the Write tab; existing snippets still open in Preview and in-progress mode choices are never overwritten while editing (`SnippetMarkdownEditor`, `SnippetsPage`).
- **Root VPS installs work out of the box.** On Linux, root installations register a system systemd unit (`/etc/systemd/system/pichamber.service`, `multi-user.target`) instead of a user unit needing lingering, so `pichamber startup enable` survives reboot under root; user installs are unchanged. `pichamber update` restarts whichever scope is active and keeps configuration, env files, and data intact (`cli-startup`, `commands-update`).
- **Side panel chat removed.** The experimental "Open in Side Panel" surface, embedded chat iframe plumbing, and related theme/router guards are deleted; subtask links navigate in place and stale persisted panel state migrates away (`ContextPanel`, `useUIStore` v16, `useRouter`).

## [0.3.1] - 2026-08-22

Stability and cross-device reliability release. No new surfaces — every change is a targeted fix for live streaming, retry, revert, and daemon recovery discovered immediately after 0.3.0.

- **Cross-device stream recovery.** `EventSource` now resumes from the last accepted sequence after reconnect, so a session started on desktop rehydrates correctly on a second tab or phone without orphaning live messages. Native `EventSource` transport stays outside CapacitorHttp (which buffers SSE), and WKWebView dead-connection retention is handled by replacing rather than reusing the stalled stream. Hydrate vs. live merging was reworked so a newer fetch does not erase the partial transcript of a restarted client (`pi-session-store`, `transport`, `supervisor`, `session-daemon`).
- **Live message tree IDs are now alias-resolved.** Hydrated transcripts already carry Pi `entry.id`; live `message_start` synth IDs (`user-<session>-<n>` / `assistant-<session>-<n>`) are now mapped to the persisted entry ID by object identity at `message_end` and resolved before navigation/fork. The mapping is cwd+session scoped, survives idle daemon disposal, and clears on deletion/shutdown. Fixes revert/retry on messages created after the last hydrate and prevents synthetic parent references from orphaning turns in a second tab (`message-entry-aliases`, `session-daemon`, `session-ui-store`).
- **Pi retry lifecycle ownership.** The daemon is the single owner of the retry state: transient provider errors (`SessionRetry`, `continuing: true`) keep the session in `retry` instead of flipping to `error`, `session.lifecycle: retry` now carries `{ attempt, next, message }`, and the server projects the same retry meta on snapshots and event frames. The client treats `retry` as a live continuation so tool calls and follow-ups survive the retry window (`session-daemon`, `routes`, `protocol`, `event-reducer`).
- **Retry and tool continuation rendering.** The chat overlay keeps `retry` visible through Pi's preparatory `busy` frame and the next `assistant.message.start`, clearing only on accepted text/thinking/tool output. Error-ended assistants remain the active stream until a retry or terminal lifecycle clears the footer. The assistant working-state and `Retry` banner copy are corrected (`Retrying after an error:`), `continuing` assistant content is rendered without a spurious retry badge, and catalog/turn records upsert stubs so the sidebar never drops the session during a retry (`event-reducer`, `pi-session-catalog`, `applyRetryOverlay`, `MessageList`, `assistantWorkingState`, `sync-context`).
- **Revert restore is now durable.** The per-message revert control is hidden on the newest message (no-op navigation) while fork stays available. Partial restores keep the original pre-revert leaf; navigation state clears only after the abandoned branch is fully restored, so a second restore no longer goes backward. `restore`/`redo` now reject on failure and the `RevertedMessageDock` surfaces the error via toast instead of silently swallowing it. Companion alias fix for live assistant turns described above (`session-ui-store`, `session-actions`, `MessageRevertAction`, `message-entry-aliases`).
- **Windows daemon timeout recovery.** The supervisor treats `DAEMON_TIMEOUT`/`DAEMON_START_TIMEOUT` as recoverable, and the store's `reportError` keeps a transport-owned backoff loop alive even when the initial runtime probe failed before the SSE stream attached. On reconnect the store triggers an authoritative bootstrap instead of treating the stream itself as state, preventing Windows users from getting stuck in `error` after a slow daemon start (`supervisor`, `pi-session-store`, `pi-session-connection`).
- **Cross-tab retry alias is now sticky.** Canonicalizes streaming assistant IDs and mutation metadata to the hydrated Pi entry ID so a resumed SSE alias renders in a second tab. Resumed assistants whose synthetic user parent predates the second tab's cursor are attached to the latest hydrated user turn, eliminating orphans. Retry survives `busy`→`assistant.message.start`→`error`→`retry` transitions correctly; added regression coverage for alias fix and orphan prevention (`event-reducer`, `suspend-live-tail-records`).

## [0.3.0] - 2026-08-21

This release ships per-message branching, rebuilds Providers, Skills, and
Snippets around a unified grid and detail pattern, and makes tunneling and
settings honest about what PiChamber actually supports.

- **Per-message revert and fork with timeline.** Any user message can be
  reverted or forked from its own action menu. Reverted messages are tracked
  per-message with a dedicated dock and a `TimelineDialog` showing the full
  branch. Forking creates a durable server-side branch (real Git branch) with
  a forked title, and navigation intent keeps blank/draft routing predictable.
  Server work lives in `session-daemon` and `protocol`, with
  `revert-navigation-store`, `pi-session-store`, and `session-ui-store`
  owning the client state.
- **Providers catalog rebuilt.** List + sidebar is now grid `ProviderCard`s
  with auth-first sort, search, refresh, and a detail drill-down. Per-model
  default variant is set inline, catalog refresh and connected-state handling
  are fixed, and Settings polish removes stale polling. `ProvidersSidebar` is
  removed.
- **Skills catalog rebuilt.** Grid `SkillCard`s with project-first sort,
  markdown detail view, pill left-aligned and `id` hidden, and markdown
  loading for content. Mobile `/skill` now works: case-insensitive hint
  matching, warm catalog load, and touch-friendly autocomplete. `SkillsSidebar`
  is removed.
- **Snippets rebuilt.** Grid `SnippetCard`s with browse + full-page
  `SnippetMarkdownEditor`, consolidated to a single kind (the kind selector is
  gone), and the trigger is rewired from `/` to `#` with direct content
  expansion. Mobile `SkillAutocomplete`/`SnippetAutocomplete` and
  `ThinkingLevelControl` touch handling are fixed.
- **Settings cleanup.** Utility prompts are renamed/hidden, tunnel provider is
  renamed and hidden to match the Cloudflare-only reality, Behavior and Skills
  now edit markdown, usage reporting is removed, mobile headers are deduped,
  settings padding and `SettingsPageLayout` are fixed, and PiChamber visual
  and defaults panes are tuned. Mobile Settings adds a Remote Servers card and
  sidebar cleanup; desktop context chart on the rail gets a mobile-style hover
  with git changed-files count interpolation (`ContextProgressIcon`,
  `ContextUsageDisplay`).
- **Tunnels: Cloudflare only (breaking).** `ngrok` is removed entirely:
  `ngrok-tunnel.js`, tests, provider, types, `package-manager` helpers, and
  `cli-tunnel-capabilities` ngrok paths are deleted. `TunnelSettings`,
  `DOCS/references`, and research notes now document Cloudflare as the sole
  provider. If you relied on `ngrok`, reconfigure to Cloudflare (`cloudflared`)
  before upgrading.
- **Desktop and rail polish.** Context rail tooltip interpolates live git
  changed-file counts, header/titlebar controls are aligned (collapsed-sidebar
  toggle matches row-mates, spacer fixes), and prompt navigator rail count is
  corrected.
- **Mobile and drawer reliability.** Directory explorer no longer auto-focuses
  on mobile (prevents keyboard pop), drawer swipe can close from anywhere with
  shared `gestureMath` fixes, thinking slider stays interactive while
  dragging, and `ChatInput`/`ComposerEditor` focus handling is tightened.
- **Session drafts that stay put.** New-session drafts are preserved across
  folder changes and runtime switches, blank draft navigation intent is
  documented and tested (`session-intent`), and `ArchiveView`/`SidebarHeader`
  routing handles drafts consistently.
- **Pi provider resilience.** Session daemon now handles the Pi SDK provider
  retry lifecycle correctly so transient provider errors no longer stick
  sessions in failed state, with daemon tests.
- **Docs and housekeeping.** README previews and “why PiChamber” refreshed,
  revert and external tunnel behavior clarified, lint (`prefer-const`,
  `require-imports`, `exhaustive-deps`) cleaned, and patch releases bundled for
  provider/skill/snippet polish.

## [0.2.2] - 2026-08-20

This release polishes mobile and tablet interaction, smooths drawer and
sidebar motion, and removes a few nagging UI leftovers.

- Mobile drawers now open from edge swipes and close reliably with
  velocity-aware gestures; accidental opens while scrolling are suppressed.
  Shared gesture math and drawer surface handling are extracted and covered
  by unit tests.
- Tablet header now toggles workspace tabs directly (Changes / Files /
  Terminal / Notes) on the right, with tap-to-close on the active tab.
  Collapsed-sidebar overlap is fixed with header spacers, and the
  context-usage ring is visible like on phones.
- Tablet composer now matches desktop detail: full model/branch/project
  names (no 20/26-char truncation), full pending-changes and task text, and
  desktop draft selectors/sheets.
- Performance: titlebar no longer flushes layout on sidebar toggle, and
  drawer and tablet sidebar interactions are throttled for smoother frames.
- Phone composer truncates long model/project (20 chars) and branch
  (26 chars) labels to keep the input readable, condenses the pending-changes
  pill to icon + diff on mobile, and makes the thinking-level slider
  draggable on touch without selecting nearby text.
- Mobile workspace drawer is now fullscreen with an explicit close button
  in the header.
- Session menus, the header session menu, and the bulk action bar no longer
  show Share or Move to folder.
- Adding a folder no longer auto-pops on launch or instance/runtime switch;
  the directory dialog opens only from explicit user action (sidebar,
  command palette, settings) and dismisses when the runtime changes.
- Android adds a debug variant (`com.pichamber.app.debug`,
  "PiChamber - Debug" with `-debug` version suffix) that can be installed
  side-by-side with the release build for development.

## [0.2.1] - 2026-08-19

This release restores responsive, complete chat rendering while making session
startup and reconnect behavior more reliable.

- Tool cards are no longer hidden after dense turns. Interrupted persisted tool
  calls render as explicit errors, while genuinely active calls remain running.
- Reopening or switching sessions coalesces overlapping open and hydrate work,
  preserves authoritative in-flight tool state, and avoids transient runtime
  conflicts being reported as a disconnected server.
- The Pi session daemon warms after HTTP starts listening, and concurrent
  settings and Git branch loads now share one request.
- Closed timelines, hidden diff panels, and collapsed historical Task tools no
  longer hydrate or subscribe to session data they cannot display.
- Update polling waits for session bootstrap, and Strict Mode remounts continue
  to share the existing event-stream owner.
- Production streaming profiling now drives the authenticated browser API,
  supports Windows-hosted Chrome profiling a WSL server, and validates
  virtualized histories through visible character growth.

## [0.2.0] - 2026-08-19

This release makes the server install path honest: you install and upgrade
`@pi-chamber/web` through the package manager that owns it. It also fixes
session titles, sidebar motion, and a few desktop and tablet layout bugs.

- Server install is package-manager only. The curl `scripts/install.sh`
  wrapper is gone. Docs recommend `bun add -g @pi-chamber/web`, with npm,
  pnpm, and yarn examples.
- `pichamber update` upgrades only the global install that owns the running
  CLI, and restarts a Linux user systemd unit instead of spawning a second
  server on the same port. Startup help documents `--lan`, `--port`, and
  `--ui-password`.
- Remote sessions keep the title Pi already stored, instead of falling back
  to a generated label after reconnect or catalog refresh.
- The Electron window menu stays usable while the sessions sidebar is open.
- Closing the sessions panel now shrinks in lockstep with the header, so the
  title no longer slides the wrong way first.
- Tablets use desktop chrome instead of the phone sheet layout. The composer
  stays pinned in the chat footer.

## [0.1.9] - 2026-08-19

This release improves runtime switching and makes the native mobile client
usable on direct LAN connections.

- Runtime switches now reset host-specific paths, projects, sessions, routes,
  and caches before the authenticated target runtime boots, preventing
  Windows-to-WSL path leakage and stale session requests.
- First session attachment reuses its health and session-list results, while
  background catalog work waits until the focused chat is ready.
- Native Capacitor clients use authenticated `EventSource` for direct LAN Pi
  event streams instead of the buffered HTTP adapter.
- Mobile Instances can export a bounded, redacted diagnostics log for stream,
  connection, health, and send failures.
- Mobile sidebar project rows are tighter, and the global mobile overflow rule
  no longer turns clipped UI elements into nested scroll containers.

## [0.1.8] - 2026-08-18

This release publishes the PiChamber server/CLI to npm as `@pi-chamber/web`.

- Install with `npm install -g @pi-chamber/web` or the existing curl installer. The command is still `pichamber`.
- `pichamber update` and desktop SSH-managed installs use that package. npm `latest` is trusted only when the registry repository is RyderAsKing/PiChamber.
- Desktop installers stay on GitHub Releases. npm publish is opt-in on the Release workflow (`publish_npm` plus the `NPM_TOKEN` secret).

## [0.1.7] - 2026-08-18

This release lets phones reach a desktop on the same Wi-Fi, keeps streaming
cheap on long chats, and cleans up chat and session chrome.

- Android phones on the same network as a PiChamber desktop can connect:
  pairing advertises the real LAN address, packaged app origins are allowed
  for CORS, and launcher/splash art uses the PiChamber mark.
- Live replies no longer rebuild the whole transcript on every token. Folded
  history uses **Load older history** and **Load all history** instead of a
  picker.
- Non-working message actions are gone. Session rename and history navigation
  stay put when older turns appear.
- Changes covers Pi-native last-turn edits and Git branch diffs. Embedded
  quick-chat loads against the panel's project instead of guessing.
- Native app menus on Windows and Linux open from the title-bar control.

## [0.1.6] - 2026-08-18

This release updates the dedicated mobile UI and enables Android APK builds
on version-tag releases.

- Dedicated mobile gets a sessions drawer, workspace drawer, full stacked
  composer, and folder-style project list with working Add folder.
- Tapping a project folder keeps the sessions drawer open while that folder's
  session loads, so another session can still be chosen. Tapping Settings
  closes the drawer.
- Files browsing uses full-width rows and an Up one level control. Sidebar
  type and icons are denser.
- Tagged GitHub releases now build and upload a signed Android APK (and AAB)
  instead of skipping mobile artifacts by default.

## [0.1.5] - 2026-08-18

This release keeps long chats cheaper to keep on screen, and makes adding a
folder a single, obvious action.

- Long sessions stay smoother by reusing settled transcript records, showing
  compact rows for older turns, and stubbing large tool bodies until you
  expand them. Scrolling to a folded message restores the full turn.
- Settings → General → Diagnostics can turn on a this-browser-only Performance
  overlay for frame time, long tasks, and existing render counters. It stays
  off by default and does not sync to other devices.
- Adding a folder is driven by the path field: Browse picks a location without
  adding it, and **Add folder** is the only primary action. Clone lives in the
  directory list header. Already-added folders stay openable so a nested folder
  can still be added. On Windows, Browse uses the modern folder picker.

## [0.1.4] - 2026-08-18

This release keeps long chats readable while they stream, and restores session
history that could vanish after a few turns.

- Older session history no longer disappears after sending a message once a
  chat is long enough to virtualize. The transcript stays on screen, and
  switching sessions still uses the existing cache.
- Streaming replies stay smoother: token updates are batched per frame,
  settled markdown is left alone, and live prose wraps at the full chat
  width instead of a narrow strip.
- Thinking traces collapse when the answer or a tool starts, stay cheap
  while they stream, and can be collapsed by default. Those reasoning
  preferences now persist across reloads.
- Settings layout and project spacing are tighter, and About PiChamber is
  available from the app.

## [0.1.3] - 2026-08-18

This release makes everyday PiChamber use feel calmer and more predictable: the
composer takes up less space, model choices are easier to understand, and
returning to an older chat keeps using the model that chat was built with.

- The composer now uses a cleaner stacked layout with the model and thinking
  controls kept together, while removing the unused desktop focus-mode control.
- Thinking is now presented as a larger, discrete slider with clear minimum and
  maximum labels. The available levels follow the selected Pi model.
- New-session thinking defaults can be saved per model, so different providers
  can keep their own preferred level.
- Reopening an existing chat restores its most recently used model and thinking
  level instead of inheriting whichever model was selected most recently
  elsewhere. You can still change either choice manually.
- Model pickers now use the configured-provider catalog and can hide models
  that should not appear in everyday selection lists.
- Project settings use the shared model picker, with a more consistent layout
  for choosing a project's default model.
- Session and project navigation is quieter and more compact, with cleaner
  sidebar spacing, simpler session rows, and a unified Git/Changes rail.
- Live conversations stream more smoothly, with less duplicate text while
  responses arrive and better preservation of the active chat during switches.
- Incomplete project actions no longer trigger premature validation errors while
  they are still being filled in.

## [0.1.2] - 2026-08-17

Desktop 0.1.2 is a Windows-focused reliability cut. Packaged Electron should get past Loading, show models, and talk to the Pi session daemon on native Windows.

- First launch with no project selected marks the Pi session cluster `ready` with an empty folder focus instead of staying on Loading.
- A leftover empty or unreadable Pi daemon lock is retried and stolen instead of failing `/api/pi/*` with `DAEMON_LOCK_UNAVAILABLE`.
- Built-in providers that are not in `models.json` return `config: null` instead of HTTP 400, so Settings/Providers no longer fail on amazon-bedrock, openrouter, or opencode-go.
- Model pickers (including Small Model) list every catalog provider that has models, including unauthenticated ones, so you can browse before login. The leftover `/api/small-model` call is gone.
- Windows Pi session directories match the Pi SDK cwd encoding, including drive letters and Git Bash/MSYS/Cygwin/WSL `/c/...` paths, so PiChamber and the Pi CLI share the same JSONL sessions.
- The private daemon listens and connects over a Windows named pipe with IPC `path` options. Sidecar `chmod` failures on Windows no longer prevent the daemon from recording ready/failure state.
- Unpackaged `electron:dev` pins a real semver onto `app.setVersion` before `electron-updater` constructs, so host Electron version `0.0` no longer crashes the desktop shell.

## [0.1.1] - 2026-08-17

- Desktop and web packaged icons now use the PiChamber hexagon-and-pi mark instead of the inherited OpenChamber cube.
- Packaged Electron no longer blocks filesystem fetches from `pichamber-ui://app` (CORS now allows the workspace directory header), and the Pi session daemon is spawned as Node so Windows desktop no longer sticks on Loading with `/api/pi/*` 400s.

## [0.1.0] - 2026-08-17

First public **PiChamber** release. This cut ships **Electron desktop** only (macOS, Windows, Linux AppImage). The npm CLI package and native mobile apps are not published yet.

### Why this exists

PiChamber is a community fork of [OpenChamber](https://github.com/openchamber/openchamber). OpenChamber proved that a coding-agent workspace can live on the desktop, in the browser, and on a machine you reach from anywhere. The product direction here is different: **a GUI and remote-hosting surface for [Pi Coding Agent](https://pi.dev)**, not another OpenCode wrapper.

People love Pi because it stays small. The agent, the session files, the skills, the prompts, and the config all belong to Pi. The missing piece was a serious remote UI: something that feels like OpenChamber, but talks to Pi, so you can run and supervise that same agent from your desk or from another device.

That is the whole bet. Keep Pi's minimalism. Add the "use it from anywhere" layer OpenChamber already solved well. Do not drag OpenCode's runtime, catalog, or product vocabulary along for the ride.

Desktop starts the PiChamber backend **in-process** and runs a **Pi-native session daemon**. There is no sidecar OpenCode binary and no separately installed Pi CLI required for the app to work. Sessions, models, providers, skills, prompt templates, and `AGENTS.md` are Pi's. Pairing, auth, Git, files, terminal, and the shell around them are PiChamber's.

### What comes next

A later release will add an **extensions GUI** that follows Pi's own extension model, instead of inventing a second plugin system. Native extensions stay off in this build until that security and UI contract exists.

### The UI was rebuilt

The first Pi cutover unmounted the OpenChamber workspace and briefly shipped a stripped prototype. This release puts a **full workspace back on Pi**: session sidebar, composer, settings, files, Git, terminal, and the context rail, all talking to `/api/pi/*` instead of OpenCode.

That was not a reskin. Session truth moved to a Pi session store and a live session catalog. The sidebar, streaming chat, loaders, deep links, and default theme were redone around that catalog. Git and Changes sit on one rail. Streaming no longer stutters duplicate characters or paints the wrong transcript on switch. The default look is a new PiChamber theme; startup uses a shimmer loader instead of a dead chrome flash.

### What was removed

These OpenCode-era product surfaces are gone on purpose. They depended on a runtime Pi does not have, or they fought Pi's own resource model:

- OpenCode as a managed process, bundled CLI, generic API proxy, SDK in the browser, and all `/api/opencode/*` upgrade/health routes
- VS Code extension host (`packages/vscode`)
- Goal Mode, Plan Mode, pinned/reinjected context, session assist, auto-review, and multi-run/fusion
- Managed worktrees as an OpenCode-owned feature
- Scheduled tasks and `.agents/loops` scheduling (UI, server, CLI, and Electron shutdown checks)
- Agent/session-control CLI commands (`session`, `schedule`, and other OpenCode control paths)
- OpenCode skill-catalog installer and Git/ZIP skill copy-into-project flow
- OpenCode prompt optimizer and response-style settings
- Voice, dictation, and TTS (local and cloud)
- Quota / usage dashboard tied to the old runtime
- MCP, agents, commands, and plugins settings pages (hidden and unwired; not a Pi surface yet)
- Separate OpenCode in-app upgrade toasts, routes, and binary upgrade capability
- Event realtime-proxy path, and unused tunnel/relay host orchestration that was never wired into the Pi daemon server
- Floating work-status sidebar and "recent activity" sidebar section
- Split Git/Changes toggle and the unused PR surface in the context rail
- Non-English UI locales (de, fr, ja, ko, pl, pt-BR, uk, es, zh-CN, zh-TW) and the language picker; the app is English-only for this cut
- Localized docs that would have described the old OpenCode product incorrectly

OpenChamber settings, sessions, and `~/.config/openchamber` are **not migrated**. Pi owns `~/.pi/agent/`. PiChamber-owned files live under `~/.config/pichamber`.

### How it was optimized

The port was used to make the app smaller and the live path cheaper, not only to swap the agent:

- About **50k lines** of dead code, unused exports, and orphan modules removed after the runtime cutover
- Production UI no longer ships an OpenCode SDK chunk
- i18n collapsed to a single English locale instead of shipping eleven locale bundles
- Live **session catalog** owns sidebar membership and status per directory, with bounded in-flight refreshes, so project/worktree switches do not reload from cold global state
- Topic-isolated session notifiers so chat, sidebar, and other subscribers do not share one coarse store ping
- Streaming markdown chunking and turn-timing without overlapping delta stutter
- Daemon recovery from a dead assistant stream without sticking the session; directory event streams no longer rewind on reconnect
- React Compiler babel pass is opt-in (it was costing a large share of production UI build time)
- Workspace builds run in parallel with a cached UI type-check
- Attachments are temp-path files for Pi tools instead of inline base64 that bloated context
- URL-token auth narrowed to the Pi event stream; other routes stay on the bearer boundary
- Headless `pichamber update` installs before restart and refuses unsafe in-container replacement; Electron still owns its own updater; there is no third OpenCode-upgrade channel

### This desktop cut

Identifiers are PiChamber (`PICHAMBER_*`, `pichamber-ui://`, `/api/pichamber/*`, `/api/pi/*`) with no OpenChamber aliases. MIT attribution to OpenChamber stays. Historical changelog entries below `1.18.1` are the inherited OpenChamber record, not claims about this Pi build.

## [1.18.1] - 2026-08-04

- **Providers:** signing in to an OAuth-only provider now actually completes — the browser login is stored and the provider list updates instead of remaining signed out. OAuth-only providers show a Connect flow instead of an API key form, and their models stay hidden until you are signed in.
- **Sessions:** archived sessions can now be restored to the active list — from the sidebar context menu, the archived-sessions page, or the bulk-selection bar — instead of only offering permanent deletion (thanks to @makeittech).
- Walkthrough: models without a working provider login no longer appear in the walkthrough picker, and Generate stays disabled until a usable model is selected instead of failing with a raw provider error.
- Providers: sign-ins that need extra details (such as GitHub Copilot Enterprise) now ask for them before opening the browser, and device codes come with a working copy button.
- Walkthrough: connecting to a server older than the app now says the server needs updating instead of showing a raw HTML parsing error, and the "Critical" tag is now "Key change" with a tooltip so it no longer reads as a problem found in your code.
- Chat: Ctrl/Cmd+L now adds the selected text to the chat input, or focuses it when nothing is selected; the toggle-sidebar shortcut moved to Ctrl/Cmd+Alt+L.
- Chat: a manually chosen model now stays selected after a delegated subtask finishes, instead of reverting to the agent's default model.
- Agents/CLI: sending a prompt that never reaches its session is now reported as failed, and an unavailable model, agent, or variant is rejected with a clear error before anything is created.
- Desktop/Linux: "Open in Terminal" no longer launches a non-terminal app that is set as the terminal launcher (thanks to @kydorn).

## [1.18.0] - 2026-08-04

- **Walkthrough:** a new guided walkthrough reorders a diff into a sequence of stops — the model groups related changes, explains what each one does, and orders them so each builds on the last. Start one from the Changes and pull-request views for uncommitted work, a branch against its base, or a pull request; nothing runs on its own. Walkthroughs are written in your interface language by default, and the panel can generate one in any other supported language.
- **Mobile/Tablet:** reworked the tablet and foldable layout around the phone's navigation — a persistent resizable sessions sidebar on the left, the workspace (Changes, Files, Terminal, Notes, MCP) as a resizable right sidebar, and app pages like settings and instances shown as centered dialogs. An open diff, edited file, or attached terminal now survives rotation.
- **Providers:** custom OpenAI-compatible providers can now be added and edited from Settings, including their endpoint, models, credentials, headers, and configuration scope (thanks to @makeittech).
- Performance: fixed Bun dependency chunking so the web app no longer downloads a single 18.5 MB vendor bundle at startup; heavy syntax highlighting, screenshot, diagram, editor, and image-conversion libraries now load only when needed (thanks to @makeittech).
- Performance: expanding projects with many worktrees no longer repeatedly reloads their session data.
- UI/Localization: added German interface translations and German documentation (thanks to @SGD-DEV).
- Mobile/Android: pairing QR codes can now be scanned on devices without Google Play Services; the camera closes as soon as a code is recognized, followed by a connection-in-progress screen.
- Mobile/Android: left and right drawer swipes can now start farther from the screen edge, outside Android's system Back gesture area.
- Sessions: launching OpenChamber from a directory other than your project (for example your home folder) no longer produces repeated "not a git repository" errors that could stop sessions and projects from loading (thanks to @makeittech).
- Sidebar: a worktree shared by more than one project no longer appears twice (thanks to @makeittech).
- Sidebar: session titles no longer clip at the ends of their rows.
- Git/Diff: opening a changed file now jumps its header directly to the top, and live updates refresh only files that actually changed while preserving the current review position. Saves from the built-in file editor update the diff too.
- Terminal: opening a terminal no longer waits for the terminal view to finish loading, and startup output is retained if it arrives before the view appears (thanks to @makeittech).
- Chat/Tools: Bash output now applies terminal control characters and strips ANSI formatting, preventing progress output and rewritten lines from appearing as raw escape sequences (thanks to @catan271).
- Chat: queued messages now retry after a temporary send failure or an interrupted turn instead of remaining stuck until another session update.
- Chat: prompts sent through the private relay no longer produce duplicate replies when the connection drops after OpenCode accepted the message, and a queued message already being sent is no longer included in another send.
- Settings/Skills: repository-local `.agents/skills` now appear for the active project (thanks to @makeittech).
- Settings/Skills: renaming a skill now preserves its instructions and supporting files; only skills in locations OpenChamber can safely rename show the action (thanks to @makeittech).
- Sessions: sessions in a newly created worktree now appear without restarting or refreshing the app.
- Agents/CLI: creating a session in a new worktree no longer reports a timeout while the worktree continues to be created in the background.
- Sessions: archiving and unarchiving now stays scoped to the current instance and workspace (thanks to @alexandrereyes).
- Usage: added DeepSeek quota tracking (thanks to @airtaxi).
- Usage: Kimi for Coding now calculates usage correctly when the provider reports either used or remaining quota (thanks to @makeittech).
- Desktop/Linux: terminals and OpenCode now start with the correct shell arguments in AppImage installs, fixing broken zsh startup (thanks to @makeittech).
- Files: browser clients now label file exports as downloads and no longer show the desktop-only reveal action (thanks to @makeittech).
- Chat: assistant messages no longer render active HTML.

## [1.17.2] - 2026-08-01

- **Mobile:** rebuilt the app navigation around two swipe drawers — a sessions drawer (left) with a cross-project tree, swipe actions to rename, archive, or delete sessions, and a workspace drawer (right) with Changes, Files, Terminal, Notes, and MCP tabs. Tapping the session title in the header switches recents from a compact overlay with live status indicators. Cold launches reopen the last active session and land on an explicit connect screen on failure instead of flashing an empty draft.
- **Desktop/Windows:** added Windows ARM64 support (thanks to @airtaxi).
- UI: a new OpenChamber theme (dark and light) is now the default, replacing the previous default theme.
- Desktop: the active session header now has a menu with rename, share, export, archive, delete, and copy-ID actions; share links copy to the clipboard automatically when created.
- Performance: opening the first session after startup is faster — background startup requests no longer queue ahead of the initial message load (thanks to @yulia-ivashko).
- Sessions: a root session can now be moved with all its sub-sessions into a new worktree directly from the header menu.
- Git/Diff: symlinks now appear as link entries in the diff view instead of showing their file content.
- Desktop/Linux: added a Window Controls Style setting to switch between classic rectangular buttons and macOS-style traffic lights (thanks to @kydorn).
- Files: added a global Auto-save setting under Settings → General; binary, PDF, and Office files are excluded from auto-save (thanks to @makeittech).
- Terminal: switching terminal tabs no longer rebuilds the connection from scratch on each open or switch (thanks to @makeittech).
- Sidebar: sessions with active agents now show a live activity indicator even when the sidebar is collapsed (thanks to @pascalandr).
- Usage: all Z.ai usage windows now appear in the usage view.
- Chat: tool descriptions now show the glob pattern when a tool's input uses one.
- Desktop: sticky session headers in the sidebar no longer blink or shift position during page transitions (thanks to @ChangeHow).
- Chat: clicking in the padding area of the composer now correctly places the cursor (thanks to @IbrahimKhan12).
- Chat: the `/` command menu no longer lists a skill twice when a command shares its name (thanks to @IbrahimKhan12).

## [1.17.1] - 2026-07-29

- **Chat tools:** Bash tool cards now show output before a command finishes, keep it in a fixed-height pane, and follow new lines until you scroll away. Long-running commands no longer remain at a 300-second duration, and their timers continue until they finish.
- System prompt optimization: added an optional Behavior setting that reduces OpenCode's built-in system prompt by about 40% for the build and plan agents; it applies after restarting OpenCode and is unsuitable for custom build or plan definitions.
- OpenCode: chats now recover when OpenCode stops responding during a response, and managed OpenCode no longer restarts repeatedly during a temporary connectivity failure.
- Desktop: bundled OpenCode no longer offers a separate update; it updates with OpenChamber (thanks to @yulia-ivashko).
- Chat: fully loaded histories no longer show "Load older" again after a refresh.
- Chat: messages removed by reverting no longer reappear after you send another message.
- Chat: slash-command starters now include text already entered in the draft as command arguments.
- Session goals: goals started from slash commands, including scheduled tasks, now use the command's expanded instructions.
- Usage: OpenAI business-account Codex usage now shows the configured spend limit (thanks to @jrandiny).
- Desktop/Linux: AppImage tray menus now include Show, Hide, and Close, and "Open in" shows system application icons (thanks to @makeittech).
- Settings: subpanels keep a visible vertical scrollbar and no longer show a horizontal scrollbar (thanks to @sergiofspedro).
- Mobile: image previews load when connected through the private relay.

## [1.17.0] - 2026-07-28

- **Context panel:** a new surface rail brings Changes, pull requests, files, terminal, notes, plans, previews, and side chats into one resizable panel. The pull-request surface now shows live checks and comments, and can attach failed checks or comments to a chat draft.
- **Desktop/Linux:** official AppImage releases for x64 and arm64, with in-app updates, frameless window controls, system tray minimize, launch at login, multi-window support, and “Open in” for discovered installed apps. Missing update manifests are treated as “no update” instead of a hard failure, and updater errors surface in About/sidebar (thanks to @BestSithInEU, @jibanez-staticduo, @makeittech).
- **Sidebar:** sessions are organized into Recent and project zones with worktree-grouped or flat views. Scheduled tasks, archived sessions, multi-run, and worktree management now open as full-page views from the sidebar.
- **Agents/CLI:** agents on managed local instances can now create, send to, fork, inspect, and wait for sessions; create isolated worktrees; and manage scheduled tasks through the OpenChamber tool. The CLI adds matching `session`, `schedule`, `projects`, and `models` commands, and a new Schedule a Task starter guides task setup from chat.
- Chat composer: prompts now render Markdown emphasis, attention lines, file and agent mentions, slash commands, snippets, attachment citations, and `~path` references directly while you type. File mentions can be edited in place, and the mobile composer grows with its content instead of using a separate fullscreen gesture.
- Desktop/Linux: fixed an intermittent freeze or crash while chats were streaming with the system tray enabled (thanks to @kydorn).
- Small Model: GitHub Copilot models now use their supported API, fixing summaries, goal audits, commit messages, and other Small Model actions for models that do not support Chat Completions (thanks to @jakoss).
- Chat: selecting text from Markdown code blocks now preserves the code fences, language, and surrounding block structure when adding it to the composer or starting a new session (thanks to @ChangeHow).
- Chat: code blocks no longer shift line layout or merge adjacent text while rendering, and copied code keeps its original text (thanks to @ChangeHow).
- Chat/Permissions: sending a message while a permission prompt is open now denies pending requests in the session and its subagents, then queues the message for the next turn (thanks to @tomzx).
- Chat/Subagents: subagent chats can be prompted when direct subagent prompting is enabled, even if the parent session has not loaded.
- Chat: jumping to messages in long conversations now lands on the intended message when earlier rows have not been rendered yet.
- Settings: added an option to hide starter suggestions on the new-session screen.
- Mobile/Android: terminal taps now open the keyboard, text and backspace input work with Android keyboards, and closing a focused terminal no longer leaves the app unresponsive.
- Shortcuts: fixed a regression where double-Escape could be primed when the current session was not active.
- Mobile/iOS: push notifications now use Apple’s production service by default (thanks to @natheihei).
- Mobile/iOS: notifications now work for development builds installed from Xcode — the app detects its Apple push environment and the server delivers each device to the matching endpoint, so dev (sandbox) and TestFlight/App Store (production) installs both receive pushes.
- Usage: added Crof and NeuralWatt quota tracking with subscription kWh, independent key-allowance windows, and credits-balance fallback across the web server and VS Code extension (thanks to @kydorn).

## [1.16.3] - 2026-07-22

- **Chat attachments:** added Office and OpenDocument files (`.docx`, `.pptx`, `.xlsx`, `.odt`, `.odp`, and `.ods`), with readable text and supported embedded images extracted before sending. Attachments also support more source-code formats, notebooks, HAR files with credentials and cookies removed, SVG and Draw.io files, and HEIC/HEIF images; the composer warns when the selected model may ignore an attachment type.
- **Performance:** opening and switching sessions now prioritizes the selected and visible chats in large workspaces. Failed refreshes keep the existing session list, parent sessions no longer disappear when their sub-sessions load first, and session data no longer crosses between instances, projects, or worktrees.
- **Sessions/Worktrees**: idle root sessions can now be moved with their sub-sessions and uncommitted changes into a new worktree. Worktree creation also recovers when an earlier Git operation left the repository locked.
- Desktop: the app can now start directly with a saved remote instance, URL, or pairing link without requiring a local OpenCode installation or local server.
- Scheduled Tasks: tasks can now start with permission auto-accept enabled, and the permission and Run as goal controls use the same compact toggles as the chat composer.
- Chat: assistant turns now show model, agent, thinking level, duration, and time together in the footer, and replies separated by hidden system or subagent prompts display as one continuous turn. The working indicator shows the model actually producing the active response, streaming at the bottom no longer jitters, and new user messages finish their entry animation instead of snapping into place.
- Chat/Tools: attachments returned by plugin and custom tools remain visible after streaming and refreshes, with the same image previews and file chips as chat attachments (thanks to @FrostiDrinks).
- Sidebar: projects now default to manual ordering instead of recent-activity order; explicit sorting choices remain unchanged.
- Desktop/macOS: added a setting to hide the menu bar item.
- Desktop/Windows: SSH remote instances now connect through native Windows OpenSSH without relying on unsupported connection sharing. Password authentication and port forwarding work through hidden background processes, and connection failures now show the underlying SSH error instead of a generic message.
- Mobile/Terminal: opening the terminal in a mobile browser or PWA now focuses its input and opens the keyboard without an extra tap (thanks to @bashrusakh).
- Context Panel: delayed file-open requests no longer switch the panel back to a file after you select another tab.

## [1.16.2] - 2026-07-18

- **Terminal:** rebuilt terminal sessions across the Web, Desktop, and Mobile apps with faster rendering, retained scrollback after reconnecting, shell and login-shell selection, restart and selected-output attachment actions, live theme changes, and more accurate Unicode and full-screen app rendering. Mobile now includes a full-screen terminal workspace with touch scrolling and selection, quick keys, and Ctrl/Alt input.
- **Pinned messages:** pin important user or assistant messages to restore their text to the agent after conversation compaction.
- **Settings:** pages now use a consistent responsive layout, navigation is grouped into OpenChamber, Workspace, OpenCode, and Library sections, and save failures are shown in the page header. Agent tool permissions now distinguish inherited and explicit rules and show session-granted rules separately (thanks to @makeittech).
- Session goals: audits now wait while direct subagents are still active, and goal details show the model used for the latest successful evaluation.
- Chat: if creating a session fails, the new-session draft stays open and restores the submitted prompt instead of discarding it.
- Sessions: new drafts and sessions now stay with the project selected in the sidebar, including workspaces with nested or sibling projects (thanks to @bashrusakh).
- Small Model: provider API keys referenced through environment variables or files now work for summaries, goal audits, and other Small Model features; Gemini 3 Flash models now use their supported thinking setting.
- Mobile/Android: update downloads now select an APK when a release also includes an Android App Bundle.

## [1.16.1] - 2026-07-14

- **Performance:** large session sidebars stay responsive while chats stream, including setups with many projects, worktrees, and sessions. Opening a long chat after an empty or aborted agent turn also no longer repeatedly loads larger portions of its history.
- Chat: an optional Prompt Navigator adds a marker rail beside desktop chats; hover to preview prompts, click to jump between them, or assign a shortcut in Keyboard Shortcuts settings (thanks to @makeittech).
- Chat: shell-mode command cards now update their status and output while the command runs, with syntax highlighting for the command and output.
- Chat/Subagents: task cards now track the correct subagent when several run at once, preventing one subagent's activity or "Open subtask" action from pointing to another session.
- Chat/Subagents: "Open subtask" now works for nested subagents inside the side-panel chat, with a Parent action to return to the previous subagent (thanks to @ameshkov).
- Sessions: temporary project lookup failures no longer remove worktree groups from the sidebar.
- Small Model: custom OpenAI-compatible providers now use the base URL and API key from OpenCode configuration (thanks to @ameshkov).

## [1.16.0] - 2026-07-13

- **Session goals:** arm the new target button in the composer and your next prompt becomes a [goal](https://docs.openchamber.dev/session-goals/) — the session keeps working toward it on its own, with an independent small-model audit checking each finished turn, until the objective is verifiably complete, blocked, or over its optional token budget. The loop runs on the server, so it continues with the app closed and survives restarts. A goal strip above the composer shows progress with pause/resume; goals can also start from the plan-implement dialog, from scheduled tasks ("Run as goal"), or with the new "Craft a Goal" starter and `/craft-goal` command. While a goal runs, per-turn "ready" notifications are replaced by a single notification when it settles.
- **Usage:** OpenCode Go usage tracking is here, and Codex quota windows now show the correct reset times.
- **Remote access:** connecting over the relay got much faster — the app no longer waits for a stale local address to time out before trying the relay (previously up to ~20 seconds on a phone away from home). When your computer gets a new local IP, paired devices now learn the new address over the relay and quietly move back to the local network on their own — no re-pairing. The phone's launch screen shows which device it is connecting to.
- Remote access: running several OpenChamber instances on the same machine no longer makes paired devices land on a random one of them — only one process per machine serves the relay now. This was behind intermittent "Unable to reach server" errors on paired phones.
- Permissions: per-session auto-accept now lives on the server — sessions keep auto-accepting tool calls while the app is closed and after a server restart, subagent sessions inherit the setting, and it can be enabled on a draft before the first message (thanks to @bashrusakh for the draft fix).
- Chat: subagent sessions can now be prompted directly — open a subagent from the context panel and send it follow-up messages (off by default, available in settings).
- Chat: queued messages now send when the session is already idle instead of waiting forever in some cases, pending agent questions stay answerable after a server restart, and session renames no longer flicker back to the old title (thanks to @bashrusakh).
- Files: the file viewer has a markdown preview toggle (thanks to @greghaynes).
- Sidebar: projects can be sorted by different modes with a direction toggle, pinned sessions survive refreshes, and the file tree stays expanded while it refreshes (thanks to @bashrusakh).
- Command palette: projects are included in the fuzzy search alongside sessions and files (thanks to @bashrusakh).
- Settings: chat visual settings are grouped into labeled sections, and a new editor font size setting for the code editor (thanks to @bashrusakh).
- GitHub: PR and issue context now resolves against the source repository in fork workflows (thanks to @bashrusakh).
- Agents: saving agent settings from the UI no longer drops custom YAML frontmatter fields (thanks to @bashrusakh).
- Notifications: session errors and subagent completions now notify reliably across desktop, web, and mobile.
- Editor: "Open in" now recognizes VS Code Insiders.
- Windows: paths no longer mismatch on drive letter casing, which could split one project into duplicates (thanks to @bashrusakh).
- Mobile: the sessions sidebar opens instantly instead of taking many seconds on some devices (thanks to @tomzx).
- Mobile: renaming a saved instance no longer breaks its connection — the stored access token was getting lost on edit.
- Mobile: on Android 15 the app no longer draws under the status bar.
- Security: requests that spoof local host headers to look like same-machine traffic are rejected.

## [1.15.0] - 2026-07-10

- **Remote access:** a new [private relay](https://docs.openchamber.dev/private-relay/) lets you reach your instance from anywhere — no open ports and no third-party tunnel, over an end-to-end-encrypted tunnel. It turns on by itself when you pair a device over it and turns off once no paired device uses it (thanks to @yulia-ivashko).
- **Mobile:** the native iOS and Android apps open for testing — join the [iOS public beta on TestFlight](https://testflight.apple.com/join/5ek6GU1E) or grab the Android APK from the [latest release](https://github.com/openchamber/openchamber/releases/latest). Connect by scanning a QR code from "Add a device" on your server; the app then moves between your local network and the private relay on its own — leaving home carries the open session onto the relay and coming back returns it to Wi-Fi, no re-pairing. Saved instances show a live Connected status with the active transport, iPad gets a split layout with a persistent sessions sidebar and a resizable Changes/Files sidebar, and the app checks for OpenChamber updates itself (Android shows a download toast).
- **Pairing:** a redesigned ["Add a device"](https://docs.openchamber.dev/connect-devices/) dialog asks where you'll use the device — Anywhere (relay with local network preferred at home), Home network only, or This computer only — then shows a large scannable QR code with a copyable link, and closes itself once the device connects. Links are single-use expiring codes redeemed on connect instead of embedding a long-lived token in the QR (thanks to @yulia-ivashko).
- Devices: the "Connect to this server" list now shows each paired device with a live status — Connected · Local network or Relay — and a platform badge (iOS, Android, macOS, Windows, Linux). Re-pairing or re-entering the password on the same device updates its existing entry instead of adding a duplicate.
- Devices: a paired phone or desktop names the connection after the server's hostname; the name typed when creating the link labels the device in the server's list.
- Desktop: saved servers keep every transport their pairing link carried — the app connects directly on your network and falls back to the relay away from it, including when opening a server in a new window and when restoring the connection after a restart.
- Desktop: the header dropdown (instance / usage / MCP) was restyled with cards — usage grouped per provider, hosts showing a colored status line with ping and the active host highlighted, and MCP servers in one card. Host statuses persist between openings instead of flashing "Unknown", and switching to an already-checked host is immediate.
- Desktop: the servers list in Settings shows live per-server reachability, and importing a pairing link is the primary way to add a server.
- Desktop: Windows builds can launch at login and minimize to the system tray (thanks to @achcyano).
- Chat/Tools: every tool call now expands to show its input, result, and errors, including MCP, plugin, and custom tools; Read and Skill stay compact links to their files. JSON results open in a new navigable summary view with linked URLs and expandable nested data, alongside tree and raw JSON views.
- Chat/Tools: expanded file-edit and patch results now include per-file buttons to open the diff or jump to the first changed line in the file editor.
- Chat/Thinking: reasoning parts stay separate and in chronological order instead of merging into one block, and collapsed previews no longer show empty trailing HTML comments.
- Projects: each project can now set its own default model (thanks to @makeittech).
- Diff/Chat: added a Last turn mode to the Diff view, and latest-turn changed-file chips in chat now open that snapshot while older turn chips stay read-only.
- Chat: Mermaid diagrams now have zoom controls (thanks to @c-w-xiaohei).
- Chat: code blocks can show line numbers that stay aligned while streaming, and a new Wrap Code Block Lines setting (Settings → Chat) controls long-line wrapping.
- Chat: with Sticky User Header enabled, user messages no longer float over earlier messages in long conversations.
- Chat: if sending a message times out or loses the connection after OpenCode accepted it, the app now keeps the sent message instead of rolling it back as failed.
- Mobile: selecting local files from the composer now attaches the picked files even if the composer switches between compact and expanded layouts while the file picker is open.
- Browser: links clicked inside an embedded browser tab now keep the tab on the navigated page instead of remounting the frame.
- Context Panel: raw message rows now keep token and time columns aligned without showing shortened message IDs.
- UI: closing the right sidebar after resizing no longer leaves stale width constraints behind.
- Server: remote clients with non-ASCII project paths connect again (thanks to @FanFan4204).

## [1.14.1] - 2026-07-07

- Chat: finished agent replies can now show a short recap and a suggested next message, with separate settings for each and a Small Model setting for choosing the utility model used for those helpers.
- Notes/Todos: adding selected chat text to notes now uses the Small Model to summarize it automatically.
- Voice: read-aloud can now use the Small Model to summarize long text before speaking it.
- Git/GitHub: commit message and pull-request generation now use the Small Model from setting instead of sending message to chat.
- Chat: the timeline dialog can now load older messages when the current session history has not all been fetched yet.
- Chat: file references with line ranges like `src/file.ts:10-20` are now clickable in messages (thanks to @Catan).
- Git/Diff: opening a changed file now jumps to the first changed line instead of the start of the diff hunk.
- Mobile: the composer stays focused more reliably when the keyboard opens, and the dictation transcript grows the composer like typed text.
- Mobile: iOS PWA safe areas, keyboard overlays, and app-resume connection checks were tightened up.
- Desktop: password-protected instances opened from desktop or a browser no longer take the mobile-only unlock path.

## [1.14.0] - 2026-07-05

- Voice: voice input was rebuilt around live streaming transcription — the composer mic shows a live transcript with a volume meter and timer while you speak, and a recording can be cancelled, inserted, or inserted and sent; failed transcriptions keep their audio so you can retry or accept the partial text.
- Voice: local speech-to-text works out of the box — models (Parakeet for English and 25 European languages, Whisper for a lighter multilingual option) download on demand from a new picker in Settings → Voice, or any OpenAI-compatible Whisper endpoint can be used instead; a configurable shortcut (mod+alt+v by default) toggles dictation.
- Voice: read-aloud can now use a local Kokoro voice (11 English voices), and long replies start speaking after roughly a sentence instead of waiting for the whole message.
- Voice: the Voice settings page was simplified — a single read-aloud toggle owns the playback options, and a new "Enable voice input" toggle hides the composer mic entirely.
- Mobile: the composer collapses into a compact input bar while the keyboard is closed, with a round new-session button beside it (hidden on the new-session screen); tapping the bar expands it and opens the keyboard, and the mic starts voice input straight from the compact bar.
- Mobile: the model and agent selectors moved into a row above the message text, the attachment menu and the new-session project/branch pickers open as bottom sheets with search, and a drag handle above the composer swipes it into a fullscreen editor — swiping down shrinks it back or dismisses the keyboard.
- Mobile: long conversations now load older history with a button at the top of the chat, which disappears once everything is loaded; loading older messages keeps your scroll position steady on all platforms.
- Mobile: the branch/worktree picker on the new-session screen lists all worktrees right after a cold start, and the GitHub connection status is recognized without re-running the connect flow.
- Mobile: opening the web app in a phone browser against a password-protected instance shows the password unlock page again (regressed in 1.13.9).
- Mobile: returning to the app no longer briefly flickers the session list.
- Mobile: continued polish ahead of the native app release — the chat and composer ride the keyboard in one smooth motion (including in long conversations), bottom sheets enter cleanly while the keyboard dismisses, the text cursor stays in place when the keyboard opens, starter suggestions on the new-session screen step aside while the keyboard is up, and switching instances no longer leaves the previous instance's sessions in the sessions list.
- UI: lists across the app were moved to one virtualization engine, so long lists scroll more consistently.
- Mobile: the slash-command, file/agent, skill, and snippet autocompletes were tuned for touch — they can grow up to the top of the chat area, the keyboard-hint footer and description lines are gone, row icons line up, list scrolling no longer bounces the page behind, and picking a command keeps the keyboard open.
- Mobile: in phone browsers the composer now keeps itself above the keyboard on the new-session screen and in the fullscreen editor, and opening the app shows the logo while it connects instead of flashing an unreachable-server error.
- Chat: the stop button now aborts sessions running in a different project or worktree than the currently open one — previously those aborts silently did nothing.
- Desktop: a local instance with a UI password and LAN access no longer gets stuck on "Auth required" and an unreachable-server screen (the app's client tokens are now reliably recognized as local, including for 0.0.0.0-bound servers).
- Desktop: the app prefers your own OpenCode install again — the bundled CLI is used only when no OpenCode is installed anywhere on the machine.
- Windows: OpenCode installed via npm now launches from paths with spaces (such as C:\Program Files\nodejs), binary paths pasted with surrounding quotes work, and discovery also checks the system-wide npm prefix and Scoop's shims — in the web/desktop app and the VS Code extension.

## [1.13.9] - 2026-07-02

- Mobile: added the native iOS and Android app projects ahead of the mobile app release, with continued polish for saved connections, password unlock, QR-code connection scanning, push notifications, iOS widgets, app resume, and native layout details.
- Desktop: the app can now use a bundled OpenCode CLI, or you can choose your own CLI path in settings.
- Desktop: added a Keep awake setting for the upcoming desktop app release to prevent the computer from sleeping while the app is running.
- Desktop: you can now specify optional custom headers when adding a remote OpenChamber instance to the desktop app, including for Cloudflare Access-style setups; settings and environment variables can still override them, and the bundled CLI can be replaced by setting a direct OpenCode CLI path.
- Desktop: SSH remote instances with a saved UI password now open directly after the tunnel connects instead of showing the unlock screen again.
- Chat: fixed edge cases where late-loading tool content, subagent content, or streaming Thinking blocks could pull the conversation away from the latest message or fight manual scrolling.
- Chat: embedded JSON examples in messages no longer render as generated-result cards.
- Sync: chat state now recovers after idle reconnects instead of leaving sessions stuck in a stale busy state.

## [1.13.8] - 2026-06-29

- Startup: launching the app no longer hangs for around 20 seconds before you can open a session, load a diff, or send a message — GitHub pull request status checks no longer tie up the connection to the server during startup.
- OpenCode: when a separate OpenCode is already running (the TUI, `opencode serve`, or a daemon on the default port 4096), the app now starts its own server instead of attaching to it. This fixes the "OpenChamber could not finish initialization" error and stops the app from opening or closing your separate OpenCode when it starts and quits. Connecting to an external OpenCode now requires setting `OPENCODE_HOST`, `OPENCODE_PORT`, or `OPENCODE_SKIP_START`.
- Chat: a new Follow-up behavior setting (Settings → Chat) controls what happens when you press Enter on a message while the agent is still responding — Steer inserts it into the agent's current turn, or Queue holds it until the turn finishes. Replaces the previous queue-mode toggle (thanks to @bashrusakh).
- Sessions: deleting a worktree group from the sidebar, or permanently deleting an archived session that has subagent sessions, now removes those subagent sessions too instead of leaving them behind (thanks to @bashrusakh).
- Sessions: clicking a session inside a worktree group no longer briefly jumps the selection to the project's first session while the sidebar data catches up (thanks to @bashrusakh).
- Sync: a connected but quiet session (for example an agent running a long tool call) no longer triggers repeated background refreshes every ~15 seconds (thanks to @tomzx).

## [1.13.7] - 2026-06-28

- Chat: with tool calls (such as Bash and Edit) shown expanded by default, scrolling no longer twitches, and slow scrolling no longer jumps past several messages.
- Mobile: in long conversations, older messages now load before you reach the very top, and fast scrolling no longer leaves blank gaps where messages briefly disappear until you scroll back.
- Mobile: the model and agent buttons in the composer are now borderless and cleaner, show the provider logo next to the model name, and shorten long names with an ellipsis; in the model picker the thinking-variant control is plain text with a chevron and each row's controls line up.
- Mobile: interface labels (the model and agent selectors and other small labels) are back to their previous size after 1.13.6 shrank them too much.
- Providers: the Add provider form stays open while provider data refreshes or a model is picked in the background, instead of snapping back to an existing provider.
- CLI: `openchamber update` works again after a missing helper broke the command.

## [1.13.6] - 2026-06-28

- Chat: scrolling in conversations now stays steady while sending, queueing, streaming, switching sessions, and loading older messages.
- Chat: selecting a user-installed skill from the slash command menu now invokes the skill and injects its content, instead of inserting the skill name as plain text.
- Context Panel: chat tabs now use the session title and mark the open chat as seen while you are viewing it.
- Desktop/macOS: the Dock icon can now show a badge count for chats with unseen activity, with a new Appearance setting to turn it off.
- Context Panel: Browser and Preview tabs no longer accumulate duplicate auth tokens in their URLs after reloads or navigation.

## [1.13.5] - 2026-06-27

- CLI: global web installs no longer crash on startup when tunnel commands load ngrok capabilities.
- CLI: `openchamber update` works again, and tunnel start paths no longer fail when using managed-local config prompts, multi-instance port selection, or auto-started servers.
- GitHub/Usage: fork upstream detection and Google quota checks no longer fail because of missing server helpers.

## [1.13.4] - 2026-06-27

- UI/Localization: added Japanese interface translations and Japanese documentation (thanks to @yuchi0531).
- Chat: queued messages can now be reordered by dragging them in the queue (thanks to @makeittech).
- Chat: sending a message now closes an open question prompt instead of leaving stale question UI in the composer (thanks to @tomzx).
- Chat: conversations pinned to the bottom no longer jiggle or double-scroll after sending, and revisiting older sessions snaps to the latest message without a smooth-scroll delay.
- Reviews: the Review changes dialog can now run an automatic review loop, with a chat banner for opening or stopping the linked review sessions.
- Models: the model picker now remembers provider group expansion and custom ordering, and Shift+Delete removes a recent model from recents (thanks to @makeittech).
- Shortcuts: the model-selector shortcut can now be customized (thanks to @makeittech).
- Agents: agent edits against an external OpenCode server no longer show a saved-state update when the save did not succeed (thanks to @makeittech).
- Providers: the add-provider form no longer loses the selected provider during background provider refreshes (thanks to @IbrahimKhan12).
- Worktrees: messages sent to new worktree sessions now wait until the worktree session is ready instead of racing ahead (thanks to @bashrusakh).
- Git: commit and pull-request generation from a draft session now starts from the created chat session instead of a temporary draft (thanks to @bashrusakh).
- CLI: startup and status commands now check the live server port before treating an existing process as the active OpenChamber server.

## [1.13.3] - 2026-06-24

- Chat: selecting a user-installed skill from the slash command menu now invokes the skill instead of inserting the skill name as plain text (thanks to @IbrahimKhan12).
- Chat: pasted text containing `@` no longer opens file mention autocomplete unexpectedly (thanks to @charpeni).
- Chat: code blocks in user messages now preserve characters like `<` and `->` instead of escaping them inside the code block (thanks to @bashrusakh).
- Chat: switching sessions and loading older messages no longer causes the conversation to jump backward or oscillate around the current scroll position (thanks to @herjarsa).
- Chat: Arrow Up opens prompt history again when the cursor is at the start of the composer.
- Sessions: new sessions now stay attached to the selected project or current workspace directory instead of sometimes appearing under a stale project (thanks to @bashrusakh).
- Sessions: pinned sessions and folder rows no longer disappear from the sidebar after an empty session-list refresh (thanks to @bashrusakh).
- Agents: agent settings now include thinking variant, temperature, and top-p controls, and clearing temperature or top-p now removes the override (thanks to @bashrusakh).
- Settings/Models: per-model visibility and sibling model selections now stay saved after changes (thanks to @attilaszasz).
- Settings/Skills: the skills catalog refreshes after catalog settings change (thanks to @gokulkgm).
- Providers: disconnecting a provider from settings now works for the selected provider (thanks to @bashrusakh).
- Git: Git identities can now enable SSH commit signing.
- Git: pushing from the Git view now syncs first, reducing rejected pushes when the branch needs to update.
- Usage: MiniMax M3 and Token Plan usage now handle the provider's latest API response format (thanks to @baruchvitorino).
- Startup: managed OpenCode server processes left behind by a previous crash are cleaned up on the next start.
- CLI: stale server PID files are checked more carefully so unrelated processes are not mistaken for an OpenChamber server.
- Files: downloads and file names with non-Latin characters now handle those characters correctly in headers (thanks to @FanFan4204).
- Mobile: subagent chevrons no longer overlap long session titles, and session grouping now matches the exact workspace directory (thanks to @weixiang1862, @lilyzhaun).

## [1.13.2] - 2026-06-18

- Chat/Performance: long conversations and large session lists now stay smooth and responsive while a response is streaming (thanks to @bashrusakh).
- Chat: the end of a streamed response is no longer occasionally cut off — messages now always settle on their complete text (thanks to @IbrahimKhan12).
- Chat: paragraphs in assistant messages now have proper spacing instead of collapsing into a single block (thanks to @foundryseven).
- Files: HTML, image, and PDF previews no longer cycle to "authentication required" every ~50 seconds (thanks to @bashrusakh).
- Startup: the app starts faster by no longer waiting on default OpenCode config, while your manual and per-directory model selections are preserved.

## [1.13.1] - 2026-06-17

- Chat: inline math delimiters no longer incorrectly treat currency amounts like `$50` as LaTeX math expressions — only `$$...$$` display math and `\(...\)` inline math are recognized.
- Chat: pinned welcome starters now appear immediately when a new draft session opens, without needing to open the add dialog.
- Chat: clicking a Mermaid diagram in a chat message now opens a fullscreen pan/zoom preview.
- Chat: code-block highlighting now runs off the main thread, preventing UI freezes when rendering code-heavy responses.
- Chat: the context usage indicator now shows as a circular progress ring with the same color thresholds, visible in all workspace headers.
- Chat/UI: embedded chat views and context panel previews now consistently match the current theme.
- Chat/Mobile: the session status button now responds more reliably to taps on Android.
- Scheduled Tasks: the task editor dialog now supports Cron expressions with inline validation, quick-example chips, and a preview of the next four upcoming runs (thanks to @tomzx).
- Files: syntax highlighting in the file editor, Plan View, and Skills page now uses Shiki for broader language support.
- Agents: deleting a built-in agent no longer creates a disable override — the agent stays as-is and shows a clear explanation instead of silently disappearing.
- Agents: deleting an agent now shows an error toast when the definition is missing, instead of failing silently.
- Startup: providers and agents now load faster by avoiding the full provider catalog on initial load.
- Right Sidebar: switching between sidebar tabs is less likely to re-render unrelated content (thanks to @bashrusakh).
- Sessions: the app no longer crashes on startup when there are many sessions in folders.
- Notifications: desktop notifications no longer show duplicate alerts, and reasoning text is excluded from notification bodies.
- Security: self-hosted instances now include noindex headers and a robots.txt to block search engine crawlers.
- CLI/Installer: the installer now requires Node.js 22 and handles version detection failures with clearer guidance.
- Reliability: session list loading handles Windows paths and concurrent requests more steadily, and duplicate health-check URLs are removed from diagnostics.

## [1.13.0] - 2026-06-15

- Security: LAN and remote browser access now require a UI password before the server will start.
- Desktop: if LAN access was enabled without a password, the app now starts locally and asks for a password before turning LAN access back on.
- Chat: file paths inside fenced code blocks are now clickable, including line and column targets (thanks to @robertoberto).
- Chat: context breakdowns now show message previews and cache hit rates (thanks to @robertoberto, @raz123).
- Chat/Performance: long conversations now use virtualized rendering to keep large histories responsive.
- Chat: custom-answer question textareas resize more steadily while typing (thanks to @bigcoder84).
- Chat/Input: tab-completing a mention no longer changes the selected agent (thanks to @Quat3rnion).
- Chat/Input: Arrow Up moves the cursor inside multi-line drafts again instead of always opening prompt history.
- Chat/Mobile: collapsed tool cards now keep their tool icon visible, and reasoning/tool text no longer clips descenders.
- Files: added dedicated PDF files previews mode.
- Files: added an optional docked files editor toolbar (thanks to @robertoberto).
- Files: file operations now use the active workspace directory more consistently (thanks to @tomzx).
- Sessions: session menus now include a delete action (thanks to @ShogunPanda).
- Sessions: deleting a parent session no longer brings deleted child sessions back into the sidebar (thanks to @panzeyu2013).
- Sessions: switching sessions no longer leaves the chat area blank in some cases (thanks to @panzeyu2013).
- Sessions: selected rows now highlight across the full sidebar gutter.
- Comments: inline file/diff comment drafts now stay in place when focus changes.
- Git/Diff: redesigned the Changes diff view with faster multi-file rendering, expandable hunk separators, a full-file loading toggle, compact responsive controls, and a unified changed/staged context panel workflow.
- Git/Diff: individual diff hunks can now be staged, unstaged, or discarded directly from the Changes view via `git apply`.
- Git/Diff: added a review flow for starting a review from current changes.
- GitHub: GitHub settings can now use credentials from the `gh` CLI when available (thanks to @tomzx).
- Settings/MCP: importing MCP snippets from OpenCode config works again (thanks to @youzini).
- Notifications: notification streams now stay connected more reliably behind proxies (thanks to @kostazol).
- Mobile: the empty Changes view keeps a close control visible (thanks to @lilyzhaun).
- Security: file previews and downloads now reject paths outside the allowed workspace unless access has been granted.
- Sessions: fixed a bug where a running session would briefly flicker as idle (in the sidebar, the send/stop button, and the status row) when the app is protected by a password.
- Desktop: you can now open developer tools from the Help menu.
- Sessions: new draft sessions now start from the default model and agent instead of inheriting the previous session's selection, and fall back to OpenCode's own `default_agent` (and its model) when no OpenChamber default is set.
- Startup: cached settings and session state now appear earlier while the live API finishes connecting.
- Startup: the model and agent now appear faster on the initial draft — config loads under the project key up front (no reload when the draft opens) and the agent list is fetched once instead of per consumer.

## [1.12.4] - 2026-06-11

- Chat: added `/handoff-review` to open a linked review session for the current workspace changes, with actions to send review feedback and implementation replies between the sessions.
- Chat/UI: added a setting to collapse long user messages.
- Chat: `@agent` mentions in rendered messages now use the primary accent color.
- Chat: table copy actions now include a Markdown format option (thanks to @kjhq).
- Chat: Mermaid diagrams can now be opened in a dedicated diagram editor (thanks to @nerdosaurus).
- Models: hidden models now stay hidden in multi-model selection controls (thanks to @kjhq).
- Worktrees: creating a single new worktree session now opens the session immediately while worktree setup continues in the background.
- Multi-Run: creating isolated runs now opens sessions immediately while worktree setup continues in the background.
- Sessions: chat folder assignments now stay in place after reloads.
- Sessions: session, folder, project, and worktree rows now have right-click menus for their available actions.
- Settings: added search across settings pages.
- Settings/Agents: agent prompt and permission edits now stay saved after changes.
- Files: added an editor Vim mode setting (thanks to @Champii).
- Files: writes are now safer when saving through temporary files (thanks to @nerdosaurus).
- Git: changed-file folders now have a revert action (thanks to @kostazol).
- GitHub: issue and pull-request pickers now use server-side search for larger repositories (thanks to @tomzx).
- Preview: inline module scripts are now rewritten in proxied HTML responses, fixing more Vite preview pages (thanks to @mdbetancourt).
- Voice: Plan and file preview markdown now include text-to-speech buttons, with a setting for reading selected text or the full document (thanks to @yangyaofei).
- Desktop/macOS: added a menu bar tray with live session status, Mini Chat access, and a provider usage submenu.
- Desktop/macOS: added an optional vibrancy effect for the left sidebar.
- Desktop/macOS: startup no longer opens unnecessary folder prompts.
- Mobile: refreshed session controls, worktree deletion flow, MCP controls, update flow, and usage tracking for new layout.
- Terminal/Mobile: touch scrolling in the terminal no longer conflicts with terminal input as often (thanks to @kostazol).
- Usage: added Cursor quota tracking.
- UI/Localization: added French interface translations and French documentation (thanks to @pascalandr).

## [1.12.3] - 2026-06-05

- Windows/Startup: WSL OpenCode installs are no longer detected or launched; install OpenCode natively on Windows and configure `opencode.cmd` or `opencode.exe` instead.
- Startup: OpenCode health checks now work with OpenCode 1.15.x.
- Files: file trees now show directory loading errors with a retry action instead of leaving the folder empty, and slow Git ignore checks no longer block directory listings indefinitely.

## [1.12.2] - 2026-06-05

- **Desktop/Windows: the Windows app is now available publicly, with full functionality parity across the app.**
- Tunnels: switching between Cloudflare and ngrok quick tunnels now replaces the active quick tunnel instead of reusing the previous provider.
- Tunnels: ngrok startup failures now show the ngrok or authtoken error returned during startup.
- Projects: the Add Project directory picker now starts with hidden files off each time it opens.
- Chat: prompts sent while creating or switching target sessions now stay attached to the intended project directory.

## [1.12.1] - 2026-06-03

- Chat: completed turns can now show changed-file chips with per-file additions and deletions, controlled by a new Chat setting.
- Chat: LSP tool calls now show the operation, file, and cursor position more clearly, and JSON tool output can be toggled between formatted and raw views or copied.
- Chat: streaming messages now appear correctly after startup, and activity/status rows show for the active session.
- Chat: completed responses no longer lose late-arriving summaries, token counts, errors, structured output, or changed-file details.
- Chat: question cards now show an error or no-longer-pending message when submit or dismiss fails instead of silently doing nothing.
- Chat: the first prompt in a new session no longer gets stuck before sending.
- Chat/UI: sticky user-message headers are now off by default.
- Sessions: session titles update from live session events, and the app now consistently loads all existing OpenCode sessions.
- Sessions: recent sessions now stay visible inside project groups, and new or worktree sessions stay in the correct project/worktree group on desktop, mobile, and VS Code.
- Settings/OpenCode: OpenCode CLI path, update-notification preference, keyboard shortcuts, and protected-session settings now stay saved after changes.
- UI/Time: the 12-hour/24-hour time preference now applies to chat timestamps, usage reset times, scheduled tasks, tunnels, passkeys, Git history, and pull-request dates.
- Settings/Files: the default file preview setting now lives with the Chat appearance settings and applies immediately to open file tabs.
- Preview: embedded previews now rewrite inline module imports, fixing Vite React preview pages that load root-relative modules.
- Desktop: Desktop tunnels now serve the full app UI instead of the headless page.
- Desktop: quitting the Desktop app now stops managed OpenCode processes more reliably, reducing leftover OpenCode processes after exit.
- Desktop: removed the legacy Tauri desktop path; Electron is now the only desktop runtime.

## [1.12.0] - 2026-06-03

- Mobile: added a new mobile UI as the default, with an option in Settings to switch back to the previous layout; this is the foundation for the upcoming mobile app and is available to try now.
- Chat: added customizable draft welcome starters from commands and skills, including guided commands for planning, catch-up, debugging, and exploration.
- Chat: assistant answers now have a dialog for starting a new session from that answer.
- Chat/Input: queued messages no longer auto-send before the active session is ready, and thinking-variant choices are preserved for generated messages.
- Chat/UI: markdown-rendered user messages now preserve line breaks.
- Web/Browser: added a Browser feature for opening websites in the web app and sharing annotations with screenshots to agents.
- Web/Remote Instances: added a headless web app mode, and remote instance switching now changes the OpenChamber API endpoint without loading the full remote UI.
- UI/Themes: added JetBrains Light and JetBrains Dark themes, and VS Code chat colors now map more closely to the active editor theme.

## [1.11.7] - 2026-05-27

- Git: commit history now includes a branch graph and commit-row actions in the history modal (thanks to @ermanhavuc).
- Desktop: added a launch-at-startup setting, and collapsed browser windows now keep their webview state.
- UI/Localization: added Traditional Chinese interface translations (thanks to @Jia35).
- Chat/Input: selecting an agent now switches to that agent's configured model, and malformed tool diffs no longer break chat rendering (thanks to @Adrian-Eckardt).
- Sessions: inline session renaming no longer exits immediately after focus changes (thanks to @youfch).
- Notes/Todos: completed todos stay at the end of the list, and the send-to-session dialog has a cleaner model picker (thanks to @kostazol, @rghamilton3).
- Usage: added a setting to hide prediction rows on usage cards (thanks to @ermanhavuc).

## [1.11.6] - 2026-05-25

- Settings/Plugins: added a Plugins page for managing opencode plugins, with npm update checks and user/project scopes (thanks to @Quat3rnion).
- Tunnels: added Ngrok as a quick tunnel provider in the CLI and Desktop tunnel settings, with readiness checks (requires Ngrok cli and auth).
- Desktop: added optional password setting in OpenChamber sessions settings for the local Desktop server.
- Multi-Run: new multi-run sessions now appear in the session list immediately, and slash-command prompts are sent to the created run sessions correctly.
- Mobile: restored the new-session action in the session sidebar header.

## [1.11.5] - 2026-05-25

- Chat/Input: pending image attachments now show previews, sent image attachments can be cited from assistant messages, and markdown source mode highlights formatting while you type.
- Chat: queued messages now send to the session they were queued from, even if you switch sessions before they are sent.
- Chat/UI: chats keep following the latest response after final task summaries, activity reasoning no longer flashes before settling, and assistant timestamps stay visible on narrow layouts.
- Sessions: session titles can now be renamed inline with a double-click (thanks to @robertoberto).
- Git: changed files are split into staged and unstaged sections, and Git operations work correctly from repository subdirectories (thanks to @ShogunPanda, @kostazol).
- Files: file search now shows the number of matches in the editor panel, and directory rows include a quick-add button (thanks to @attackonryan, @tomzx).
- Settings/Skills: installed skills are discovered more accurately, skill files opened from tool messages now load correctly, and snippet names keep their canonical casing (thanks to @jkker, @isanchez404).
- Mobile/PWA: long-press tooltips work on touch screens, fullscreen panels keep the right header state, deleted or long-named files behave better in file lists, and Android PWA dialogs stay visible (thanks to @kostazol, @lilyzhaun).
- Voice: OpenAI-compatible custom speech providers can now use API keys (thanks to @yangyaofei).

## [1.11.4] - 2026-05-22

- Desktop: Electron is now the desktop release target, with updated macOS menu actions for the right sidebar and terminal dock.
- Chat: added reusable snippets with `#` autocomplete in the composer and a Snippets settings page for global and project snippets with [opencode-snippets](https://github.com/JosXa/opencode-snippets) plugin compatibility.
- Multi-Run: runs can now be split into separate prompt/model groups, and Multi-Run prompts support command, file, agent, and snippet autocomplete (thanks to @tomzx).
- UI: refreshed the desktop workspace shell with a full-width header, framed chat area, and smooth left/right sidebar open and close states.
- Chat: completed reasoning blocks stay collapsed without replaying the collapse animation when you reopen a session.
- Files: file search and mention results avoid mixing entries from similar query/cache keys (thanks to @isanchez404).
- Voice: preview audio now stops and cleans up correctly when you stop playback or leave Voice settings (thanks to @isanchez404).
- UI/Localization: refreshed Simplified Chinese terminology across the interface (thanks to @luojiyin).

## [1.11.3] - 2026-05-19

- Chat: question cards now include copy buttons for Markdown and JSON (thanks to @robertoberto).
- Chat: slash command autocomplete now includes skills and clearer command/type badges.
- Chat: slash, file, skill, and agent autocomplete selection now stays steadier when using the keyboard or mouse.
- Chat: external links in messages now show favicons with better contrast, and skill links render correctly in user message rendered as markdown.
- Chat: multi-file tool diffs now render safely, including files with mixed line endings.
- Sessions: archived session lists handle large archives better, and sub-session expansion is kept separate between Recent and project sections (thanks to @vhqtvn).
- Sessions: deleting or archiving a parent session now shows a descendant count that matches what will actually be removed (thanks to @vhqtvn).
- Git: reverting a chat message now refreshes the Git changes view afterward.
- Updates/PWA: OpenCode update and PWA install prompts can now be dismissed without reappearing repeatedly (thanks to @robertoberto).
- Notifications: browser and VS Code notifications work without duplicate alerts.
- Terminal/Mobile: the terminal viewport now stays above the mobile keyboard more consistently (thanks to @Dav1dch).
- Usage: added Wafer.ai quota tracking and removed the duplicate Zhipu usage provider entry (thanks to @bowber).

## [1.11.2] - 2026-05-18

- Chat: thinking blocks can now be collapsed, and expanding tool details feels smooth (thanks to @ermanhavuc).
- Chat: reverting or forking messages now keeps file attachments in place, with clearer undo/redo controls (thanks to @youfch, @ermanhavuc).
- Notes/Todos: context panel sizes are remembered, and todos can be reordered with drag and drop (thanks to @ermanhavuc).
- Git: commit history can now show file diffs inline (thanks to @ermanhavuc).
- Git: branch history works better for local-only branches, and branch search fields accept typing again (thanks to @ermanhavuc).
- Sessions: root project sessions now show up correctly in the session switcher (thanks to @isanchez404).
- Skills: installed skills now match OpenCode's own skill list more closely.

## [1.11.1] - 2026-05-15

- Multi-Run: added fusion for multi-run sessions.
- Multi-Run: added optional isolation and support for non-Git projects.
- Chat/Sessions: added a header session switcher with project, branch, diff, active, unread, and sub-session context.
- Chat/Subagents: opened subagent sessions read-only in the context panel and made subagent chats read-only.
- Chat/Shortcuts: made the agent-switching shortcut configurable and usable from the chat input/model picker.
- Desktop/Mini Chat: added session switching and the new-session shortcut to Mini Chat, while preserving user-selected sessions during startup.
- Preview: improved embedded preview proxying for absolute same-origin requests and WebSocket URLs, and avoided launching unrelated project actions when no dev-server action is detected.
- Updates/Usage: added a setting to disable OpenCode update notifications, and quota reset times now display in your local timezone.
- Chat/UI: sorted-mode tool paths animate consistently, and tooltip rendering is guarded defensively.
- Git: large change lists now display reliably, and branch selection stays hidden for non-Git draft sessions.
- Settings/Skills: the skills catalog now keeps the selected source label visible when switching sources (thanks to @kjhq).

## [1.11.0] - 2026-05-14

- Updates/OpenCode: added in-app OpenCode update checks and upgrade actions.
- Voice: added local Whisper speech-to-text.
- Voice: synced speech recognition settings across devices and let server transcription finish processing audio when voice input stops (thanks to @kostazol).
- Chat/Permissions: restored `@agent` mentions in sent messages and parent-session auto-accept for child-session permissions.
- Chat/Input: queued messages now auto-send one at a time in FIFO order, and model/agent selections persist across reloads (thanks to @lyxxx708, @chutastic).
- Chat/Performance: virtualized more timeline content, deferred heavy tool output, and improved scroll-to-bottom behavior.
- Git: generalized repository provider handling beyond GitHub and made commit/PR generation more tolerant of JSON wrapped in assistant text.
- Terminal: rejected file paths as terminal working directories, preserved UTF-8 replay chunks, and cleaned up WebSocket/SSE listeners reliably during shutdown and reconnects (thanks to @isanchez404).
- Usage/Reliability: guarded quota percentages and reset timestamps defensively.
- UI/Reliability: added smaller fixes for chunk-load recovery, locale retry behavior, stale attachment reads, scheduled tasks, session folders, and accessible Git/session controls (thanks to @isanchez404).

## [1.10.4] - 2026-05-09

- Desktop/Mini Chat: improved Mini Chat session controls with current context usage in the compact header and a single header action that opens either the active session or current draft in Mini Chat.
- Chat/Input: model, variant, and agent labels collapse better on narrow widths.
- Git/Worktrees: pull-request worktrees can now reuse an existing local branch when it matches the PR head.
- Git: deduplicated lightweight and full status refreshes separately, preventing stale or mismatched Git updates during background polling (thanks to @isanchez404).
- Files: ignored stale file loads, guarded pending navigation, and stopped switching files when save fails.
- Terminal: cleaned up idle WebSocket connections and scoped SSE connection-open handling per retry attempt.
- Settings/UI: improved keyboard and screen-reader support for resizable Settings navigation and collapsible sidebar groups (thanks to @isanchez404).
- Reliability/Sync: preserved message part update ordering (thanks to @isanchez404).

## [1.10.3] - 2026-05-08

- Desktop/Electron: added Mini Chat windows for focused conversations without the full workspace shell, including session/draft handoff back to the main window, always-on-top pinning, and quick access from the header, session list, command palette, and keyboard shortcuts.
- Desktop/Startup: show the splash window earlier while the local runtime starts.
- Chat/Scrolling: rebuilt auto-follow behavior for active responses.
- Chat/Scrolling: saved scroll positions restore consistently after session switches, hydration, and draft-to-session transitions.
- Chat/UI: tightened scroll-to-bottom behavior and code-block scrolling handoff.
- Chat/Input: fixed attachment-only queued sends, stale attachment restores, stale file-search results, autocomplete tab handling, and focusable removal controls (thanks to @isanchez404).
- Reliability/Sync: reduced stale and duplicate live-state updates across request arrays, retry metadata, streaming indicators, and session status events, cutting unnecessary rerenders and stuck activity states during long-running chats (thanks to @isanchez404).
- Files/Skills: ignored stale directory refreshes and outdated skills catalog/repo scans.
- Git/Terminal/Desktop: fixed sandbox database loading in ESM, forwarded lightweight Git status mode across runtimes, preserved Electron SSH desktop hosts when saving instances, and made terminal UTF-8 locale fallbacks platform-aware (thanks to @isanchez404, @liyiopener).
- UI/Reliability: added smaller polish fixes for mobile Settings Escape handling, Multirun model limits, text-selection cleanup, and upstream event-stream cancellation (thanks to @isanchez404).

## [1.10.2] - 2026-05-07

- Projects: added repository cloning to the Add Project flow.
- Chat/Reliability: stabilized live turn rendering and session sync caches.
- Terminal: improved Android tablet keyboard handling, including control-key shortcuts, and kept app shortcuts from stealing focus while typing in the terminal (thanks to @Dav1dch).
- Terminal: set a UTF-8 locale for terminal sessions (thanks to @liyiopener).
- Usage: OpenRouter credit balances now avoid misleading percentage displays and use clearer labels across usage views (thanks to @zerone0x).
- Preview: improved embedded preview proxying with cleaner URL rewriting, fewer false-positive dev-server errors, steady navigation, and theme-aware preview frames.
- Notifications: suppressed inherited subagent completion notifications.

## [1.10.1] - 2026-05-06

- Git: added one-click Sync and stash management, including stash access from a clean worktree.
- Git: improved sync safety and feedback with latest remote refs, clearer progress banners, less flicker during refresh, cleaner header controls, and better unavailable pull-request states.
- UI/Localization: added Polish interface translations, expanding language support for Polish-speaking users (thanks to @levy52).
- Sessions: added a quick archive action directly on session rows (thanks to @zoubenr).
- Files: added a manual save mode to the file editor.
- Chat/Timeline: added full-text timeline search across user, assistant, and tool messages in a session.
- Chat/Reliability: pending questions now survive session switches and directory eviction.
- Mobile/Terminal: added an opt-in keyboard resize mode and steady touch terminal input.
- Terminal: restored focus back to terminal input after Ghostty element blur events.
- Startup/Reliability: configured OpenCode CLI paths are now validated before managed startup, with clearer errors for missing, non-executable, or app-bundle paths.
- Performance/Reliability: reduced duplicate app initialization, deferred heavier views, lowered local server status overhead, optimized markdown file-link detection, reduced sync recovery payloads, and suppressed expected missing-directory noise.

## [1.10.0] - 2026-05-05

- Preview: added an embedded dev-server Preview pane for loopback apps, with authenticated proxying, Vite/HMR support, same-origin API request handling, and safer local dev-server shutdown (thanks to @wpbiggs).
- Preview: added preview console capture, DOM element inspection, annotation context, and Electron screenshot attachments.
- Projects/Terminal: added Auto-discover for local dev servers, background terminal startup, action-linked Preview reopen controls, and cleaner terminal tab styling (thanks to @wpbiggs).
- Settings/Behavior: added a dedicated Behavior page with global `AGENTS.md` configuration and response style presets.
- Chat/UI: added a wide layout option, steady scroll position across sessions and generated prompts, less flicker during streaming, and safer rendering for malformed message parts (thanks to @jwcrystal, @pasta-paul).
- UI/Settings: improved settings scrolling, empty states, and button/overlay polish (thanks to @Yabuku-xD).
- GitHub/Git: improved fork-aware issue and pull-request listing, PR status handling, startup loading feedback, remote MCP headers, and long model ID handling (thanks to @corrm, @ricautomation, @yart).
- Reliability/Streaming: reconnects now recover immediately after OS wake-from-sleep, long agent sessions avoid streaming hangs, concurrent sessions sharing the same provider are throttled more safely, and model metadata refreshes after OpenCode restarts (thanks to @jwcrystal, @pasta-paul, @Yabuku-xD).
- Onboarding/Updates/Mobile: added OpenCode CLI auto-detection during onboarding, cross-checks update prompts against npm, and improved iPad/tablet controls for fewer false update notices and smooth touch use (thanks to @IslamNofl).

## [1.9.10] - 2026-04-28

- UI/Localization: added Korean interface translations and default new installs back to English when no language has been chosen (thanks to @An-jinu).
- Chat/Models: unified the model picker across desktop and mobile with a cleaner selection flow (thanks to @daveotero).
- Projects: improved the project directory picker with expandable pinned folders and better file/path handling.
- Chat/UI: improved split-response action placement, error-message alignment, tab close affordances, and overscroll behavior.
- Sessions/Sidebar: fixed stale session, folder, project, and worktree state after mutations, and polished pinned-session indicators (thanks to @corrm, @Yabuku-xD).
- Reliability/Startup: hardened managed OpenCode startup, preserved shell PATH reliably, ignored stale downgrade update prompts, and improved stream/proxy recovery with heartbeat support.

## [1.9.9] - 2026-04-26

- UI/Localization: added a localization foundation with translated interface strings for Spanish, Brazilian Portuguese, Ukrainian, and Simplified Chinese.
- Settings/Appearance: added selectable interface and code fonts with 10 choices each.
- Chat/Workflow: added keyboard turn navigation, widened chat content, and introduced local workspace review and summarize slash commands.
- Chat/Mobile: improved mention and autocomplete behavior with complete results, clearer active-tab scoping, and less context-switching while drafting prompts.
- Chat/Tasks: todo list progress now updates live as task status changes, and task/model status hints are steady during active runs (thanks to @Yabuku-xD).
- Files/Editor: added an "Open files in preview mode" setting and improved multi-file edit/diff safety (thanks to @daveotero).
- Reliability/Performance: improved cold start and streaming responsiveness with lazy-loaded heavy components, chunk-load recovery, lower re-render churn, and safer reconnect/local-stream recovery (thanks to @Yabuku-xD, @jwcrystal, @vhqtvn).
- Desktop/Web/Mobile: improved Electron update restart behavior, PWA service-worker notifications, mobile keyboard handling, and the Add Project panel flow (thanks to @Jovines, @vhqtvn).

## [1.9.8] - 2026-04-22

- Sessions/Reliability: fixed parent-child session sync during reconnects and navigation (thanks to @jwcrystal).
- Settings/Sync: settings updates now sync reliably across clients, and sidebar session pagination is steady in larger workspaces.
- Sessions/Folders: folder changes now persist through server-backed endpoints.
- Notifications: permission notifications are now suppressed when auto-accept is enabled.
- Chat/Files: improved changed-files handling in chat and restored quick file-open flows from pending changes (thanks to @jwcrystal).
- UI: improved the bottom scroll shadow and hid the tasks row when there is no active work.
- Reliability/Desktop: improved live event-stream recovery after transient stalls, wait briefly before failing chat actions during reconnects, and persist Electron server logs for easier disconnect debugging.
- Desktop/macOS: System color mode now tracks OS theme changes, traffic-light controls stay visible after dock restore, and update restart/changelog handling is more reliable.
- Chat/Commands: added `/summary` slash command for a non-destructive session summary - optional topic hint after the command focuses the output, and the prompt is customizable under Settings: Magic Prompts.

## [1.9.7] - 2026-04-22

- Desktop: added an Electron desktop runtime in parallel with the current Tauri app, with Electron planned to become the default path in an upcoming release.
- Plans/Notes/Todos: added editable project plans from assistant messages, external plan upload, configurable planning magic prompts, and quicker note/todo handoff into new sessions or worktrees.
- Chat/Files: you can now drag files and folders from the file tree into chat, with improved `@folder` autocomplete (thanks to @youfch).
- Sessions/UI: added bulk session selection in the sidebar and fixed pinned sessions (thanks to @yart).
- Files/Git: added a file-change summary bar and auto-refresh for open files changed outside the app.
- Git/Worktrees: improved branch/worktree reliability by allowing checkout with uncommitted changes, tightening worktree cache invalidation, and reducing incorrect remote prefetches (thanks to @jwcrystal, @jasonalsing).
- Settings/MCP: improved MCP auth flow with better remote-config support and clearer diagnostics, and aligned config resolution with OpenCode behavior (thanks to @daveotero, @cyan).
- Reliability/Chat: hardened bootstrap and stream-connection recovery, preserved session/connect state, and reduced streaming UI churn.
- Web/PWA: added install orientation controls and fixed loopback-origin handling for web push notifications in local setups (thanks to @vhqtvn, @yart).

## [1.9.6] - 2026-04-17

- Reliability/Streaming: switched live message events to a WebSocket-first transport with SSE fallback, added response compression, and hardened proxy/compression handling (thanks to @geekifan, @jwcrystal).
- Sessions/Scheduled Tasks: added scheduled task creation and management with locale-aware scheduling.
- Sessions/Worktrees: enforced session worktree isolation and tightened session-switch safety.
- Files: added a full Go to Line workflow (toolbar + shortcut + dialog) and a new Copy Relative Path action (thanks to @coldbrow).
- Files: file trees now auto-refresh when files change outside the app (thanks to @jwcrystal).
- Chat/Export: added export session as Markdown and improved empty-state/export behavior (thanks to @coldbrow).
- Chat/Requests: restored blocking request visibility in sub-sessions, scoped auto-approve to the active session tree, and reduced noisy auto-approved notifications during multi-session work.
- Desktop: added quick open and a LAN access toggle, plus safer quit behavior around scheduled tasks (thanks to @An-jinu).
- Chat/Markdown: added LaTeX rendering support for clearer math and technical notation in messages (thanks to @ricautomation).
- Settings/Skills: skills are now sorted within groups (thanks to @tomzx).

## [1.9.5] - 2026-04-14

- Security/Auth: added passkey sign-in for protected instances and new 1-week/30-day session expiration options (thanks to @daveotero, @pm0u).
- Voice: added OpenAI-compatible custom server support for both text-to-speech and speech-to-text, including configurable TTS model/pitch/volume and stricter custom URL validation for safer setup (thanks to @ablepharus).
- Chat/Tool Output: added an interactive tree viewer for structured outputs and fixed JSON quote rendering (thanks to @yaozhenghangma).
- Chat/Reliability: fixed question-tool content disappearing after refresh and hardened subagent/session recovery paths.
- Sync/Performance: optimized multi-session streaming with per-directory queues, event coalescing, and parts-gap recovery to keep live updates smooth under heavy activity (thanks to @jwcrystal).
- Sessions/UI: kept active sessions visible in Recent, auto-expanded parent groups when opening subagent sessions, and hid empty archived/folder sections (thanks to @jwcrystal).
- Git/UI: restored Git changes panel visibility and sidebar sync (thanks to @jwcrystal).
- Desktop/Startup: delivered a more guided first-launch and smart recovery flow, plus startup and remote-window interaction fixes to reduce early-session friction (thanks to @jwcrystal).
- Usage: added Zhipu AI Coding Plan tracking and restored model-variant compatibility with older OpenCode runtimes (thanks to @cainiao1992, @Chi-square-test).

## [1.9.4] - 2026-04-07

- Settings/Magic Prompts: added a dedicated Magic Prompts page with editable templates for commit/PR generation, PR and issue reviews, failed-check/comment analysis, and merge/cherry-pick conflict resolution.
- Chat/Performance: reduced streaming render churn across the app.
- Chat/Scrolling: fixed jumpy follow behavior and restored stable bottom-resume/live-compaction updates.
- Reliability/Streaming: improved reconnect, retry, and directory-aware event routing to reduce stuck session/subagent states after transient disconnects (thanks to @jwcrystal, @daveotero).
- Chat/Tool Output: LSP diagnostics now render directly in tool output (thanks to @yulia-ivashko).
- Models: added defensive handling for missing model pricing/capability metadata (thanks to @Chi-square-test).
- Desktop/Performance: removed costly window translucency and reduced duplicate notification triggers for a cooler, less noisy desktop experience.
- Startup/Remote: restored remote provider startup behavior and tightened host/port detection to reduce false startup failures.
- Usage: refreshed MiniMax CN coding-plan quota data (thanks to @nzlov).

## [1.9.3] - 2026-03-01

- Security/Chat: user messages now escape raw HTML by default (thanks to @kalac2232).
- Desktop/Performance: reduced Tauri shell CPU/GPU overhead during longer sessions.
- Sessions/Drafts: draft chat config now stays synced with the selected draft target directory.
- Chat/Models: added arrow-key navigation for thinking-mode selection in model controls (thanks to @daveotero).
- Files: added HTML preview support in the file viewer (thanks to @nguyenngothuong).
- Chat: improved error message readability with clearer styling and safer word-wrapping (thanks to @nguyenngothuong).
- Chat/JSON: added an interactive JSON tree viewer with collapse/expand controls and richer color cues for easier inspection of large structured outputs (thanks to @nguyenngothuong).
- Mobile/Settings: fixed lingering settings drawers and removed extra top spacing for a cleaner, less obstructed mobile layout (thanks to @Jovines).
- Git/Worktrees: fixed worktree detection and reset stale integration state when switching contexts.
- Desktop/Settings: window vibrancy now correctly controls macOS window transparency, and settings copy now clarifies when full transparency changes take effect.
- Reliability/Proxy: hardened OpenCode proxy header handling (including identity-encoding normalization, compression-header cleanup, hop-by-hop response-header stripping) and suppressed expected SSE close noise.
- Reliability/Proxy: restored proxied chat event streaming.
- Terminal/Reliability: switched terminal transport to a pure WebSocket path with fallback handling.
- Usage/Providers: added ZhipuAI quota tracking and fixed MiniMax coding-plan and GitHub Copilot overusage calculations (thanks to @kalac2232, @baruchvitorino, @ebrainte).

## [1.9.2] - 2026-03-31

- Chat/Performance: rebuilt live session sync and streaming updates to cut render churn, reduce CPU spikes, and keep long-running chats smooth and more stable across runtimes.
- Worktrees/Multi-Run: added instant draft-first worktree creation and redesigned the multi-run launcher with a cleaner, faster flow for parallel runs.
- Models/Providers: improved custom provider model metadata loading and caching (thanks to @ZeppLu).
- CLI/Server: added `--foreground` for process-manager deployments, made managed server hostname configurable, and added an explicit `--host` option with safer localhost defaults (thanks to @colinmollenhour, @rapidrabbit76, @yulia-ivashko).
- Docker/Deployments: improved container defaults, including UID 1000 user behavior, non-fatal SSH key generation, and better localhost detection in container networking (thanks to @yulia-ivashko).
- Web/PWA: fixed manifest behavior behind Cloudflare Access (thanks to @arthurfiorette).

## [1.9.1] - 2026-03-20

- Sessions/UI: restored Project Notes access in the sidebar, polished notes/todo editing, and fixed project action overlap.
- Chat/GitHub: linked issues and pull requests now appear as user-message attachments and open reliably across runtimes.
- Settings/MCP: adding MCP servers now consistently respects user vs project scope, preventing user-scope entries from being written into project config files.
- Sessions: sidebar lists now keep sessions visible in both Recent and Project sections for easier discovery (thanks to @nguyenngothuong).
- Files: file trees now refresh incrementally after create/rename/delete actions (thanks to @nguyenngothuong).
- Sessions/Worktrees: draft sessions now resolve the correct project when opened from worktree paths (thanks to @yulia-ivashko).
- Desktop: improved stale server-process cleanup on startup and fixed external link opening behavior (thanks to @jwcrystal).
- Usage: added MiniMax Weekly quota provider support (thanks to @nzlov).

## [1.9.0] - 2026-03-20

- UI/Navigation: delivered a major sidebar redesign with clearer hierarchy, unified action patterns, and improved session organization (thanks to @yulia-ivashko).
- Chat: reduced streaming CPU usage and background churn with steady turn rendering, debounced updates, and less storage thrash during long runs.
- Chat: fixed scroll-to-latest and timeline tracking behavior.
- Chat/Permissions: added a session-based permission auto-accept toggle and polished permission-shield visuals for quicker, clearer approval workflows.
- Git: refreshed history visuals and added clearer branch-boundary markers.
- Git: added remote removal from sync workflows and stabilized polling to reduce noisy background refreshes (thanks to @yulia-ivashko).
- Settings/UI: fixed settings scrolling on mobile, made outside-click closing immediate, and reduced settings load churn/CPU spikes.
- Panels/UI: softened panel resize affordances and tightened service dropdown/layout spacing for a cleaner, less distracting workspace.
- Files: added debounced editor auto-save (thanks to @nguyenngothuong).
- Files: reworked search UI for searching in files.
- Reliability/Platform: improved Windows path/process behavior and restored macOS PTY/microphone compatibility.
- Desktop/macOS: lowered the minimum supported macOS version to Ventura (13.0), expanding compatibility on older systems (thanks to @craigharman).
- Updates/Reliability: unified update-check behavior across runtimes.

## [1.8.7] - 2026-03-13

- CLI: fixed a startup regression in global npm/bun installs where wrapper or symlinked `openchamber` entrypoints could exit without output on commands like `--version` or `status`.
- CLI: hardened entrypoint detection across direct, symlinked, and shim-based launches to keep startup behavior consistent across package managers (thanks to @shekohex).
- Windows/Web: daemon startup and Git operations no longer flash extra console windows (thanks to @SergioChan).
- Deployment/Docker: improved `docker run` startup behavior and entrypoint handling (thanks to @nzlov).

## [1.8.6] - 2026-03-13

- Tunnel/CLI: rebuilt tunnel workflows around clearer managed modes and provider-aware lifecycle commands, with safer startup checks, improved diagnostics, and cleaner CLI output for everyday remote access (thanks to @yulia-ivashko).
- Chat: completed a turn-based rendering pipeline that keeps streaming, activity rows, and tool progress more stable in long runs, with smooth auto-follow and fewer jumpy updates.
- Chat/Settings: added richer chat render controls, including sorted/live behavior, compact live Activity previews, and options to keep Bash/Edit outputs open by default.
- Sessions/GitHub: overhauled sidebar session loading and GitHub PR tracking, and added a new minimal sidebar sessions mode on Desktop/Web.
- Sessions: worktrees with active sessions now surface earlier in the sidebar (thanks to @GhostFlying).
- Chat: fixed narrow-layout send behavior for modified Enter shortcuts (thanks to @eengad).
- Chat: fixed queue-button behavior and focus-mode composer sizing.
- Projects/Desktop: project action inputs now submit with Enter, and Desktop settings now include a spell-check toggle for writing comfort (thanks to @DocterZed).
- Mobile/PWA: install metadata now honors orientation lock consistently.

## [1.8.5] - 2026-03-04

- Desktop: startup now opens the app shell much earlier while background services continue loading.
- Desktop/macOS: fixed early title updates that could shift traffic-light window controls on startup.
- Chat: fixed focus-mode composer layout.
- UI/Theming: unified loading logos and startup screens across runtimes, with visuals that better match your active theme.
- Projects/UI: project icons now follow active theme foreground colors consistently.
- Reliability: improved early startup recovery.
- Tunnel/CLI: fixed one-time Cloudflare tunnel connect links in CLI output for `--try-cf-tunnel` (thanks to @plfavreau).
- Mobile/PWA: respected OS rotation lock by removing forced orientation behavior in the web app shell (thanks to @theluckystrike).

## [1.8.4] - 2026-03-04

- Chat: added clickable file-path links in assistant messages (including line targeting) (thanks to @yulia-ivashko).
- Chat: added a new `Changes` tool-output mode that expands edits/patches by default while keeping activity readable (thanks to @iamhenry).
- Chat: in-progress tools now appear immediately and stay live in collapsed activity view (thanks to @nelsonPires5).
- Chat: improved long user-message behavior in sticky mode with bounded height, internal scrolling, and cleaner action hit targets.
- Chat/Files: improved `@` file discovery and mention behavior with project-scoped search and more consistent matching.
- Chat/GitHub: added Attach menu actions to link GitHub issues and PRs directly in any session.
- Chat/Files: restored user image previews/fullscreen navigation and improved text-selection action placement on narrow layouts.
- Shortcuts/Models: added favorite-model cycling shortcuts (thanks to @iamhenry).
- Sessions: added active-project session search in the sidebar, with clearer match behavior and easier clearing during filtering (thanks to @KJdotIO).
- Worktrees/GitHub: streamlined worktree creation with a unified flow for branches, issues, and PR-linked sessions, including cleaner validation and faster branch loading.
- Worktrees/Git: fixed branch/PR source resolution (including slash-named branches and fork PR heads).
- Git: fixed a PR panel refresh loop that could trigger repeated updates and unstable behavior in the PR section (thanks to @yulia-ivashko).
- Files/Desktop: improved `Open In` actions from file views/editors, including app selection behavior and tighter integration for opening focused files (thanks to @yulia-ivashko).
- Mobile/Projects: added long-press project editing with a bottom-sheet panel and drag-to-reorder support (thanks to @Jovines).
- Web/PWA/Android: added improved install UX with pre-install naming and manifest shortcut updates (thanks to @shekohex).
- UI: interactive controls now consistently show pointer cursors.
- Security/Reliability: hardened terminal auth, tightened skill-file path protections, and reduced sensitive request logging exposure for safer day-to-day usage (thanks to @yulia-ivashko).

## [1.8.3] - 2026-03-02

- Chat: added user-message display controls for plain-text rendering and sticky headers.
- Chat/UI: overhauled the context panel with reusable tabs and embedded session chat (_beta_).
- Chat: improved code block presentation with cleaner action alignment, restored horizontal scrolling, and polished themed highlighting across chat messages and tool output (thanks to @nelsonPires5).
- Diff: added quick open-in-editor actions from diff views that jump to the first changed line.
- Git: refined Git sidebar tab behavior and spacing, plus bulk-revert with confirmations for easier cleanup.
- Git: fixed commit staging edge cases by filtering stale deleted paths before staging.
- Git/Worktrees: restored branch rename/edit controls in draft sessions when working in a worktree directory.
- Chat: model picker now supports collapsible provider groups and remembers expanded state between sessions.
- Settings: reorganized chat display settings into a more compact two-column layout.
- Mobile/UI: fixed session-title overflow in compact headers (thanks to @iamhenry).

## [1.8.2] - 2026-03-01

- Updates: hardened the self-update flow with safer release handling and fallback behavior.
- Chat: added a new "Share as image" action (thanks to @Jovines).
- Chat: improved message readability with cleaner tool/reasoning rendering and less noisy activity timing in busy conversations (thanks to @nelsonPires5).
- Desktop/Chat: permission toasts now include session context and a clearer permission preview (thanks to @nelsonPires5).
- Reliability: improved event-stream/session visibility handling when the app is hidden or restored.
- Windows: fixed CLI/runtime path and spawn edge cases to reduce startup and command failures on Windows (thanks to @plfavreau).
- Notifications/Voice: consolidated TTS and summarization service wiring for steady text-to-speech and summary flows (thanks to @nelsonPires5).
- Deployment: fixed Docker build/runtime issues (thanks to @nzlov).

## [1.8.1] - 2026-02-28

- Web/Auth: fixed an issue where non-tunnel browser sessions could incorrectly show a tunnel-only lock screen; normal auth flow now appears unless a tunnel is actually active.

## [1.8.0] - 2026-02-28

- Desktop: added SSH remote instance support with dedicated lifecycle and UX flows (thanks to @shekohex).
- Projects: added project icon customization with upload/remove and automatic favicon discovery from your repository (thanks to @shekohex).
- Projects: added header project actions on Web and Mobile.
- Projects/Desktop: project actions can also open SSH-forwarded URLs.
- Desktop: added dynamic window titles that reflect active project and remote context (thanks to @shekohex).
- Remote Tunnel: added tunnel settings with quick/named modes, secure one-time connect links (with QR), and saved named-tunnel presets/tokens (thanks to @yulia-ivashko).
- UI: expanded sprite-based file and folder icons across Files, Diff, and Git views (thanks to @shekohex).
- UI: added an expandable project rail with project names, a settings toggle, and saved expansion state for easier navigation in multi-project setups (thanks to @nguyenngothuong).
- UI/Files: added file-type icons across file lists, tabs, and diffs (thanks to @shekohex).
- Files: added a read-only highlighted view with a quick toggle back to edit mode (thanks to @shekohex).
- Files: markdown preview now handles frontmatter more cleanly.
- Chat: improved long-session performance with virtualized message rendering, smooth scrolling, and more stable behavior in large histories (thanks to @shekohex).
- Chat: enabled markdown rendering in user messages for clearer formatted prompts and notes (thanks to @haofeng0705).
- Chat: edit tools now use the same diff style as the dedicated Diff view (thanks to @shekohex).
- Chat: pasted absolute paths are now treated as normal messages.
- Chat: fixed queued sends for inactive sessions.
- Chat: upgraded Mermaid rendering with a cleaner diagram view plus quick copy/download actions (thanks to @shekohex).
- Notifications: improved child-session notification detection to reduce missed or misclassified subtask updates (thanks to @Jovines).
- Deployment: added Docker deployment support with safer container defaults and terminal shell fallback (thanks to @nzlov).
- Reliability: improved Windows compatibility across git status checks, OpenCode startup, path normalization, and session merge behavior (thanks to @mmereu).
- Usage: added MiniMax coding-plan quota provider support (thanks to @nzlov).
- Usage: added Ollama Cloud quota provider support (thanks to @iamhenry).

## [1.7.5] - 2026-02-25

- UI: moved projects into a dedicated sidebar rail and tightened the layout.
- Chat: fixed an issue where messages could occasionally duplicate or disappear during active conversations.
- Sessions: reduced session-switching overhead to make chat context changes feel more immediate.
- Reliability/Auth: migrated session auth storage to signed JWTs with a persistent secret.
- Mobile: pending permission prompts now recover after reconnect/resume instead of getting lost mid-run (thanks to @nelsonPires5).
- Mobile/Chat: refined message spacing and removed the top scroll shadow for a cleaner small-screen reading experience (thanks to @Jovines).
- Web: added `OPENCODE_HOST` support (thanks to @colinmollenhour).
- Web/Mobile: fixed in-app update flow in containerized setups.

## [1.7.4] - 2026-02-24

- Settings: redesigned the settings workspace with flatter, more consistent page layouts.
- Settings: improved agents and skills navigation by grouping entries by subfolder for easier management at scale (thanks to @nguyenngothuong).
- Chat: improved streaming smoothness and stability with buffered updates and runtime fixes.
- Chat: added fullscreen Mermaid preview, persisted default thinking variant selection, and hardened file-preview safety checks for a safer, more predictable message experience (thanks to @yulia-ivashko).
- Chat: draft text now persists per session, and the input supports an expanded focus mode for longer prompts (thanks to @nguyenngothuong).
- Sessions: expanded folder management with subfolders, cleaner organization actions, and clearer delete confirmations (thanks to @nguyenngothuong).
- Settings: added an MCP config manager UI to simplify editing and validating MCP server configuration (thanks to @nguyenngothuong).
- Git/PR: moved commit-message and PR-description generation to active-session structured output.
- Chat Activity: improved Structured Output tool rendering with dedicated title/icon, clearer result descriptions, and more reliable detailed expansion defaults.
- Notifications/Voice: moved utility model controls into AI Summarization as a Zen-only Summarization Model setting.
- Mobile: refreshed drawer and session-status layouts (thanks to @Jovines).
- Desktop: improved remote instance URL handling (thanks to @shekohex).
- Files: added C, C++, and Go language support for syntax-aware rendering in code-heavy workflows (thanks to @fomenks).

## [1.7.3] - 2026-02-21

- Settings: added customizable keyboard shortcuts for chat actions, panel toggles, and services (thanks to @nelsonPires5).
- Sessions: added custom folders to group chat sessions, with move/rename/delete flows and persisted collapse state per project (thanks to @nguyenngothuong).
- Notifications: improved agent progress notifications and permission handling to reduce noisy prompts during active runs (thanks to @nguyenngothuong).
- Diff/Plans/Files: restored GitHub-style inline comments (thanks to @nelsonPires5).
- Terminal: restored terminal text copy behavior (thanks to @shekohex).
- UI: unified clipboard copy behavior across Desktop app, Web app, and VS Code extension.
- Reliability: improved startup environment detection by capturing login-shell environment snapshots.
- Reliability: refactored OpenCode config/auth integration into domain modules for steady provider auth and command loading flows (thanks to @nelsonPires5).

## [1.7.2] - 2026-02-20

- Chat: question prompts now guide you to unanswered items before submit.
- Chat: fixed auto-send queue to wait for the active session to be idle before sending.
- Chat: improved streaming activity rendering and session attention indicators.
- UI: added Plan view in the context sidebar panel for quicker access to plan content while you work (thanks to @nelsonPires5).
- Settings: model variant options now refresh correctly in draft/new-session flows, avoiding stale selections.
- Reliability: provider auth failures now show clearer re-auth guidance when tokens expire (thanks to @yulia-ivashko).

## [1.7.1] - 2026-02-18

- Chat: slash commands now follow server command semantics (including multiline arguments).
- Chat: added a shell mode triggered by leading `!`, with inline output visibility/copy.
- Chat: improved delegated-task clarity with richer subtask bubbles, better task-detail rendering, and parent-chat surfacing for child permission/question requests.
- Chat: improved `@` mention autocomplete by prioritizing agents and cleaning up ordering.
- Skills: discovery now uses OpenCode API as the source of truth with safer fallback scanning.
- Skills: upgraded editing/install UX with better code editing, syntax-aware related files, and clearer location targeting across user/project .opencode and .agents scopes.
- Mobile: fixed accidental abort right after tapping Send on touch devices.
- Maintenance: removed deprecated GitHub Actions cloud runtime assets and docs to reduce setup confusion (thanks to @yulia-ivashko).

## [1.7.0] - 2026-02-17

- Chat: improved live streaming with part-delta updates and smarter auto-follow scrolling.
- Chat: Mermaid diagrams now render inline in assistant messages, with quick copy/download actions for easier sharing.
- UI: added a context overview panel with token usage, cost breakdown, and raw message inspection to make session debugging easier.
- Sessions: project icon and color customizations now persist reliably across restarts.
  **- Reliability: managed local OpenCode runtimes now use rotated secure auth and tighter lifecycle control across runtimes.**
- Git/GitHub: improved backend reliability for repository and auth operations (thanks to @nelsonPires5).

## [1.6.9] - 2026-02-16

- **UI: redesigned the workspace shell with a context panel, tabbed sidebars, and quicker navigation across chat, files, and reviews.**
- UI: compact model info in selection (price + capabilities) (thanks to @nelsonPires5).
- Chat: fixed file attachment issues and added exceeded-quota information.
- Diff: improved large diff rendering and interaction performance for smooth reviews on heavy changesets.
- Worktrees: shipped an upstream-first flow across supported runtimes (thanks to @yulia-ivashko).
- Git: improved pull request branch normalization and base/remote resolution to reduce PR setup mismatches (thanks to @gsxdsm).
- Sessions: added a persistent project notes and todos panel (thanks to @gsxdsm).
- Sessions: introduced the ability to pin sessions within your groups for easy access.
- Settings: added a configurable Zen model for commit messages generation and summarization of notifications (thanks to @gsxdsm).
- Usage: added NanoGPT quota support and hardened provider handling (thanks to @nelsonPires5).
- Reliability: startup now auto-detects and safely connects to an existing OpenCode server.
- Desktop: restored desktop window geometry and position (thanks to @yulia-ivashko).
- Mobile: fixes for small-screen editor, terminal, and layout overlap issues (thanks to @gsxdsm, @nelsonPires5).

## [1.6.8] - 2026-02-12

- Chat: added drag-and-drop attachments with inline image previews.
- Sessions: fixed a sidebar issue where draft input could carry over when switching projects.
- Chat: improved quick navigation from the sessions list by adding double-click to jump into chat and auto-focus the draft input; also fixed mobile session return behavior (thanks to @gsxdsm).
- Chat: improved agent/model picking with fuzzy search across names and descriptions.
- Usage: corrected Gemini and Antigravity quota source mapping and labels (thanks to @gsxdsm).
- Usage: when using remaining-quota mode, usage markers now invert direction to better match how remaining capacity is interpreted (thanks to @gsxdsm).
- Desktop: fixed project selection in opened remote instances.
- Desktop: fixed opened remote instances that use HTTP (helpful for instances under tunneling).

## [1.6.7] - 2026-02-10

- Voice: added built-in voice input and read-aloud responses with multiple providers (thanks to @gsxdsm).
- Git: added multi-remote push selection and smarter fork-aware pull request creation to reduce manual branch/remote setup (thanks to @gsxdsm).
- Usage: added usage pace and prediction indicators in the header and settings (thanks to @gsxdsm).
- Diff/Plans: fixed comment draft collisions and improved multi-line comment editing in plan and file workflows (thanks to @nelsonPires5).
- Notifications: stopped firing completion notifications for comment draft edits to reduce noisy alerts during review-heavy sessions (thanks to @nelsonPires5).
- Settings: added confirmation dialogs for destructive delete/reset actions to prevent accidental data loss.
- UI: refreshed header and settings layout, improved host switching, and upgraded the editor for smooth day-to-day navigation and editing.
- Desktop: added multi-window support with a dedicated "New Window" action for parallel work across projects (thanks to @yulia-ivashko).
- Reliability: fixed message loading edge cases, stabilized voice-mode persistence across restarts, and improved update flow behavior across platforms.

## [1.6.6] - 2026-02-9

- Desktop: redesigned the main workspace with a dedicated Git sidebar and bottom terminal dock.
- Desktop: added an `Open In` button to open the current workspace in Finder, Terminal, and supported editors with remembered app preference (thanks to @yulia-ivashko).
- Header: combined Instance, Usage, and MCP into one services menu.
- Git: added push/pull with remote selection, plus in-app rebase/merge flows with improved remote inference and clearer conflict handling (thanks to @gsxdsm).
- Git: reorganized the Git workspace with improved in-app PR workflows.
- Files: improved editing with breadcrumbs, better draft handling, smooth editor interactions, and more reliable directory navigation from file context (thanks to @nelsonPires5).
- Sessions: improved status behavior, faster mobile session switching with running/unread indicators, and clearer worktree labels when branch name differs (thanks to @Jovines, @gsxdsm).
- Notifications: added smarter templates with concise summaries (thanks to @gsxdsm).
- Usage: added per-model quota breakdowns with collapsible groups, and fixed provider dropdown scrolling (thanks to @nelsonPires5, @gsxdsm).
- Terminal: improved input responsiveness with a persistent low-latency transport for steady typing (thanks to @shekohex).
- Mobile: fixed chat input layout issues on small screens (thanks to @nelsonPires5).
- Reliability: fixed OpenCode auth pass-through and proxy env handling to reduce intermittent connection/auth issues (thanks to @gsxdsm).

## [1.6.5] - 2026-02-6

- Settings: added an OpenCode CLI path override.
- Chat: added arrow-key prompt history and an optional setting to persist input drafts between restarts (thanks to @gsxdsm).
- Chat: thinking/reasoning blocks now render consistently, and justification visibility settings now apply reliably (thanks to @gsxdsm).
- Diff/Plans: added inline comment drafts (thanks to @nelsonPires5).
- Sessions: you can now rename projects directly from the sidebar, and issue/PR pickers are easier to scan when starting from GitHub context (thanks to @shekohex, @gsxdsm).
- Worktrees: improved worktree flow reliability, including cleaner handling when a worktree was already removed outside the app (thanks to @gsxdsm).
- Terminal: improved Android keyboard behavior and removed distracting native caret blink in terminal inputs (thanks to @shekohex).
- UI: added Vitesse Dark and Vitesse Light theme presets.
- Reliability: improved OpenCode binary resolution and HOME-path handling across runtimes for steady local startup.

## [1.6.4] - 2026-02-5

- Desktop: switch between local and remote OpenChamber instances, plus a thinner runtime.
- Mobile: split Agent/Model controls and a quick commands button with autocomplete (Commands/Agents/Files) for easier input (thanks to @Jovines, @gsxdsm).
- Chat: select text in messages to quickly add it to your prompt or start a new session (thanks to @gsxdsm).
- Diff/Plans: add inline comment drafts (thanks to @nelsonPires5).
- Terminal/Syntax: font size controls and Phoenix file extension support (thanks to @shekohex).
- Usage: expanded quota tracking with more providers (including GitHub Copilot) and a provider selector dropdown (thanks to @gsxdsm, @nelsonPires5).
- Git: improved macOS SSH agent support for smooth private-repo auth (thanks to @shekohex).
- Web: fixed missing icon when installing the Android PWA (thanks to @nelsonPires5).
- GitHub: PR description generation supports optional extra context (thanks to @nelsonPires5).

## [1.6.3] - 2026-02-2

- Web: improved server readiness check to use the `/global/health` endpoint.
- Web: added login rate limit protection to prevent brute-force attempts on the authentication endpoint (thanks to @Jovines).
- Settings: dialog no longer persists open/closed state across app restarts.

## [1.6.2] - 2026-02-1

- Usage: new multi-provider quota dashboard to monitor API usage across OpenAI, Google, and z.ai (thanks to @nelsonPires5).
- Settings: now opens in a windowed dialog on desktop with backdrop blur.
- Terminal: added tabbed interface to manage multiple terminal sessions per directory.
- Files: added multi-file tabs on desktop and dropdown selector on mobile (thanks to @nelsonPires5).
- UI: introduced a token-based theming system, 18 themes with light/dark variants, and custom user themes from `~/.config/pichamber/themes`.
- Diff: optimized stacked view with worker-pool processing and lazy DOM rendering for smooth scrolling.
- Worktrees: workspace path now resolves correctly when using git worktrees (thanks to @nelsonPires5).
- Projects: fixed directory creation outside workspace in the Add Project modal (thanks to @nelsonPires5).

## [1.6.1] - 2026-01-30

- Chat: added Stop button to cancel generation mid-response.
- Mobile: revamped chat controls on small screens with a unified controls drawer (thanks to @nelsonPires5).
- UI: update dialog now includes the changelog.
- Terminal: added optional on-screen key bar (Esc/Ctrl/arrows/Enter) for easier terminal navigation.
- Notifications: added "Notify for subtasks" toggle to silence child-session notifications during multi-run (thanks to @Jovines).
- Reliability: improved event-stream reconnection when the app becomes visible again.
- Worktrees: starting new worktree sessions now defaults to HEAD when no start point is provided.
- Git: commit message generation now includes untracked files and handles `git diff --no-index` comparisons reliably (thanks to @MrLYC).
- Desktop: improved macOS window chrome and header spacing, including steady traffic lights on older macOS versions (thanks to @yulia-ivashko).

## [1.6.0] - 2026-01-29

- Chat: added message stall detection with automatic soft resync.
- Chat: fixed "Load older" button behavior in chat with proper pagination implementation.
- Git: PR picker now validates local branch existence and includes a refresh action.
- Git: worktree integration now syncs clean target directories before merging.
- Diff: fixed memory leak when viewing many modified files; large changesets now lazy-load for smooth performance.
- Web: session activity tracking now works consistently across browser tabs.
- Reliability: plans directory no longer errors when missing.

## [1.5.9] - 2026-01-28

- Worktrees: migrated to the OpenCode SDK worktree implementation; sessions in worktrees are now completely isolated.
- Git: integrate worktree commits back to a target branch with commit previews and guided conflict handling.
- Files: toggle markdown preview when viewing files (thanks to @Jovines).
- Files: open the file viewer in fullscreen for focused review and editing (thanks to @TaylorBeeston).
- Plans: switch between markdown preview and edit mode in the Plan view.
- UI: Files, Diff, Git, and Terminal now follow the active session/worktree directory, including new-session drafts.
- Web: plan lists no longer error when the plans directory is missing.

## [1.5.8] - 2026-01-26

- Plans: new Plan/Build mode switching support with dedicated Plan content view with per-session context.
- GitHub: sign in with multiple accounts and smooth auth flow.
- Chat/UI: linkable mentions, better wrapping, and markdown/scroll polish in messages.
- Skills: ClawdHub catalog now pages results and retries transient failures.
- Diff: fixed Chrome scrolling in All Files layout.
- Mobile: improved layout for attachments, git, and permissions on small screens (thanks to @nelsonPires5).
- Web: iOS safe-area support for the PWA header.
- Activity: added a text-justification setting for activity summaries (thanks to @iyangdianfeng).
- Reliability: file lists and message sends handle missing directories and transient errors better.

## [1.5.7] - 2026-01-24

- GitHub: PR panel supports fork PR detection by branch name.
- GitHub: Git tab PR panel can send failed checks/comments to chat with hidden context; added check details dialog with Actions step breakdown.
- Web: GitHub auth flow fixes.

## [1.5.6] - 2026-01-24

- GitHub: connect your account in Settings with device-flow auth to enable GitHub tools.
- Sessions: start new sessions from GitHub issues with seeded context (title, body, labels, comments).
- Sessions: start new sessions from GitHub pull requests with PR context baked in (including diffs).
- Git: manage pull requests in the Git view with AI-generated descriptions, status checks, ready-for-review, and merge actions.
- Mobile: fixed CommandAutocomplete dropdown scrolling (thanks to @nelsonPires5).

## [1.5.5] - 2026-01-23

- Navigation: URLs now sync the active session, tab, settings, and diff state for shareable links and reliable back/forward (thanks to @TaylorBeeston).
- Settings: agent and command overrides now prefer plural directories while still honoring legacy singular folders.
- Skills: installs now target plural directories while still recognizing legacy singular folders.
- Web: push notifications no longer fire when a window is visible, avoiding duplicate alerts.
- Web: improved push subscription handling across multiple windows.

## [1.5.4] - 2026-01-22

- Chat: new Apply Patch tool UI with diff preview for patch-based edits.
- Files: refreshed attachment cards and related file views for clearer context.
- Settings: manage provider configuration files directly from the UI.
- UI: updated header and sidebar layout for a cleaner, tighter workspace fit (thanks to @TheRealAshik).
- Diff: large diffs now lazy-load to avoid freezes (thanks to @Jovines).
- Web: added Background notifications for PWA.
- Reliability: connect to external OpenCode servers without auto-start and fixed subagent crashes (thanks to @TaylorBeeston).

## [1.5.3] - 2026-01-20

- Files: edit files inline with syntax highlighting, draft protection, and save/discard flow.
- Files: toggles to show hidden/dotfiles and gitignored entries in file browsers and pickers (thanks to @syntext).
- Settings: new memory limits controls for session message history.
- Chat: smooth session switching with more stable scroll anchoring.
- Chat: new Activity view in collapsed state, now shows latest 6 tools by default.
- Chat: fixed message copy on Firefox for macOS (thanks to @syntext).
- Appearance: new corner radius control and restored input bar offset setting (thanks to @TheRealAshik).
- Git: generated commit messages now auto-pick a gitmoji when enabled (thanks to @TheRealAshik).
- Performance: faster filesystem/search operations and general stability improvements (thanks to @TheRealAshik).

## [1.5.2] - 2026-01-17

- Sessions: added branch picker dialog to start new worktree sessions from local branches (thanks to @nilskroe).
- Sessions: added project header worktree button, active-session loader, and right-click context menu in the sessions sidebar (thanks to @nilskroe).
- Sessions: improved worktree delete dialog with linked session details, dirty-change warnings, and optional remote branch removal.
- Git: added gitmoji picker in commit message composer with cached emoji list (thanks to @TaylorBeeston).
- Chat: optimized message loading for opening sessions.
- UI: added one-click diagnostics copy in the About dialog.
- Reliability: improved OpenCode process cleanup to reduce orphaned servers.

## [1.5.1] - 2026-01-16

- Desktop: fixed orphaned OpenCode processes not being cleaned up on restart or exit.
- OpenCode: fixed a crash when reloading configuration.

## [1.5.0] - 2026-01-16

- UI: added a new Files tab to browse workspace files directly from the interface.
- Diff: enhanced the diff viewer with mobile support and the ability to ask the agent for comments on changes.
- Git Identities: added "default identity" setting with one-click set/unset and automatic local identity detection.
- Web: fixed orphaned OpenCode processes not being cleaned up on restart or exit.
- Web: the server now automatically resolves and uses an available port if the default is occupied.
- Stability: fixed heartbeat race condition causing session stalls during long tasks (thanks to @tybradle).
- Desktop: fixed commands for worktree setup access to PATH.

## [1.4.9] - 2026-01-14

- Diff: added stacked/inline diff mode toggle in settings with sidebar file navigation (thanks to @nelsonPires5).
- Mobile: fixed iOS keyboard safe area padding for home indicator bar (thanks to @Jovines).
- Upload: increased attachment size limit to 50MB with automatic image compression to 2048px for large files.

## [1.4.8] - 2026-01-14

- Git Identities: added token-based authentication support with ~/.git-credentials discovery and import.
- Settings: consolidated Git settings and added opencode zen model selection for commit generation (thanks to @nelsonPires5).
- Web Notifications: added configurable native web notifications for assistant completion (thanks to @vio1ator).
- Chat: sidebar sessions are now automatically sorted by last updated date (thanks to @vio1ator).
- Chat: fixed edit tool output and added turn duration.
- UI: todo lists and status indicators now hide automatically when all tasks are completed (thanks to @vio1ator).
- Reliability: improved project state preservation on validation failures (thanks to @vio1ator) and refined server health monitoring.
- Stability: added graceful shutdown handling for the server process (thanks to @vio1ator).

## [1.4.7] - 2026-01-10

- Skills: added ClawdHub integration as built-in market for skills.
- Web: fixed issues in terminal.

## [1.4.6] - 2026-01-09

- Input: removed auto-complete and auto-correction.
- Shortcuts: switched the agent cycling shortcut from Shift+Tab back to Tab.
- Chat: added question tool support with a rich UI for interaction.

## [1.4.5] - 2026-01-08

- Chat: added support for model variants (thinking effort).
- Shortcuts: switched the agent cycling shortcut from Tab to Shift+Tab.
- Skills: added autocomplete for skills on "/" when it is not the first character in input.
- Autocomplete: added scope badges for commands/agents/skills.
- Compact: changed `/summarize` to `/compact` and moved compaction to the SDK.
- MCP: added the ability to dynamically enable or disable configured MCP servers.
- Web: refactored the Add Project UI with autocomplete.

## [1.4.4] - 2026-01-08

- Agent Manager / Multi Run: select agent per worktree session (thanks to @wienans).
- Agent Manager / Multi Run: worktree actions to delete group or individual worktrees, or keep only selected one (thanks to @wienans).
- Agent Manager: added "Copy Worktree Path" action in the more menu (thanks to @wienans).
- Worktrees: added session creation flow with loading screen, auto-create worktree setting, and setup commands management.
- Session sidebar: refactored the unified view for sessions in worktrees.
- Settings: added the ability to create new sessions in worktrees by default.
- Git view: added branch rename for worktree.
- Chat: fixed IME composition for CJK input to prevent accidental send (thanks to @madebyjun).
- Projects: added multi-project support with per-project settings for agents/commands/skills.
- Event stream: improved SSE with heartbeat management, permission bootstrap on connect, and reconnection logic.
- Tunnel: added QR code and password URL for Cloudflare tunnel (thanks to @martindonadieu).
- Model selector: fixed dropdowns not responding to viewport size.

## [1.4.3] - 2026-01-04

- VS Code extension: added Agent Manager panel to run the same prompt across up to 5 models in parallel (thanks to @wienans).
- Added permission prompt UI for tools configured with "ask" in opencode.json, showing requested patterns and "Always Allow" options (thanks to @aptdnfapt).
- Added "Open subAgent session" button on task tool outputs to quickly navigate to child sessions (thanks to @aptdnfapt).
- VS Code extension: improved activation reliability and error handling.

## [1.4.2] - 2026-01-02

- Added timeline dialog (`/timeline` command or Cmd/Ctrl+T) for navigating, reverting, and forking from any point in the conversation (thanks to @aptdnfapt).
- Added `/undo` and `/redo` commands for reverting and restoring messages in a session (thanks to @aptdnfapt).
- Added fork button on user messages to create a new session from any point (thanks to @aptdnfapt).
- Desktop app: keyboard shortcuts now use Cmd on macOS and Ctrl on web/other platforms (thanks to @sakhnyuk).
- Migrated to OpenCode SDK v2 with improved API types and streaming.

## [1.4.1] - 2026-01-02

- Added the ability to select the same model multiple times in multi-agent runs for response comparison.
- Model selector now includes search and keyboard navigation.
- Added revert button to all user messages (including first one).
- Added HEIC image support for file attachments with automatic MIME type normalization for text format files.
- VS Code extension: added Git backend integration for UI access (thanks to @wienans).
- VS Code extension: only shows the main Worktree in the Chat Sidebar (thanks to @wienans).
- Web app: terminal backend now supports a faster Bun-based PTY when Bun is available, with automatic fallback for existing Node-only setups.
- Terminal: improved terminal performance and stability by switching to the Ghostty-based terminal renderer, while keeping the existing terminal UX and per-directory sessions.
- Terminal: fixed several issues with terminal session restore and rendering under heavy output, including switching directories and long-running TUI apps.

## [1.4.0] - 2026-01-01

- Added the ability to run multiple agents from a single prompt, with each agent working in an isolated worktree.
- Git view: improved branch publishing by detecting unpublished commits and automatically setting the upstream on first push.
- Worktrees: new branch creation can start from a chosen base; remote branches are only created when you push.
- VS Code extension: default location is now the right secondary sidebar in VS Code, and the left activity bar in Cursor/Windsurf; navigation moved into the title bar (thanks to @wienans).
- Web app: added Cloudflare Quick Tunnel support for simpler remote access (thanks to @wojons and @aptdnfapt).
- Mobile: improved keyboard/input bar behavior (including Android fixes and better keyboard avoidance) and added an offset setting for curved-screen devices (thanks to @auroraflux).
- Chat: now shows clearer error messages when agent messages fail.
- Sidebar: improved readability for sticky headers with a dynamic background.

## [1.3.9] - 2025-12-30

- Added skills management to settings with the ability to create, edit, and delete skills (make sure you have the latest OpenCode version for skills support).
- Added Skills catalog functionality for discovering and installing skills from external sources.
- VS Code extension: added right-click context menu with "Add to Context," "Explain," and "Improve Code" actions (thanks to @wienans).

## [1.3.8] - 2025-12-29

- Added Intel Mac (x86_64) support for the desktop application (thanks to @rothnic).
- Build workflow now generates separate builds for Apple Silicon (arm64) and Intel (x86_64) Macs (thanks to @rothnic).
- Improved dev server HMR by reusing a healthy OpenCode process to avoid zombie instances.
- Added queued message mode with chips, batching, and idle auto‑send (including attachments).
- Added queue mode toggle to OpenChamber settings (chat section) with persistence across runtimes.
- Fixed scroll position persistence for active conversation turns across session switches.
- Refactored Agents/Commands management with ability to configure project/user scopes.

## [1.3.7] - 2025-12-28

- Redesigned Settings as a full-screen view with tabbed navigation.
- Added mobile-friendly drill-down navigation for settings.
- ESC key now closes settings; double-ESC abort only works on chat tab without overlays.
- Added responsive tab labels in settings header (icons only at narrow widths).
- Improved session activity status handling and message step completion logic.

## [1.3.6] - 2025-12-27

- Added the ability to manage (connect/disconnect) providers in settings.
- Adjusted auto-summarization visuals in chat.

## [1.3.5] - 2025-12-26

- Added Nushell support for OpenCode CLI operations.
- Improved file search with fuzzy matching capabilities.
- Enhanced mobile responsiveness in chat controls.
- Fixed workspace switching performance and API health checks.
- Improved provider loading reliability during workspace switching.
- Fixed session handling for non-existent worktree directories.
- Added Discord links in the about section.
- Added settings for choosing the default model/agent to start with in a new session.

## [1.3.4] - 2025-12-25

- Diff view now loads reliably even with large files and slow networks.
- Fixed getting diffs for worktree files.
- VS Code extension: improved type checking and editor integration.

## [1.3.3] - 2025-12-25

- Updated OpenCode SDK to 1.0.185 across all app versions.
- VS Code extension: fixed startup, more reliable OpenCode CLI/API management, and stabilized API proxying/streaming.
- VS Code extension: added an animated loading screen and introduced command for status/debug output.
- Fixed session activity tracking.
- Fixed directory path handling (including `~` expansion) to prevent invalid paths and related Git/worktree errors.
- Chat UI: improved turn grouping/activity rendering and fixed message metadata/agent selection propagation.
- Chat UI: improved agent activity status behavior and reduced image thumbnail sizes.

## [1.3.2] - 2025-12-22

- Fixed new bug session when switching directories.
- Updated OpenCode SDK to the latest version.

## [1.3.1] - 2025-12-22

- New chats no longer create a session until you send your first message.
- The app opens to a new chat by default.
- Fixed mobile sessions handling.
- Updated app identity with new logo and icons across all platforms.

## [1.3.0] - 2025-12-21

- Added revert functionality in chat for user messages.
- Polished mobile controls in chat view.
- Updated user message layout/styling.
- Improved header tab responsiveness.
- Polished file autocomplete experience.

## [1.2.9] - 2025-12-20

- Added session auto-cleanup with configurable retention across app versions.
- Added web package updates from the mobile/PWA settings view.
- Added several optimizations for long sessions.

## [1.2.8] - 2025-12-19

- Added a web update flow that does not require CLI interaction.
- Added a web install script with package manager detection.
- Web server update/restart now reuses previously set parameters like port or password.

## [1.2.7] - 2025-12-19

- Comprehensive macOS native menu bar entries.
- Redesigned directory selection view for web/mobile with improved layout.
- Improved theme consistency across dropdown menus, selects, and command palette.
- Introduced keyboard shortcuts help menu and quick actions menu.

## [1.2.6] - 2025-12-19

- Added write/create tool preview in permission cards with syntax highlighting.
- More descriptive assistant status messages with tool-specific and varied idle phrases.
- Polished Git view layout.

## [1.2.5] - 2025-12-19

- Polished the chat experience for longer sessions.
- Fixed file links from Git view to Diff.
- Improved inactive-state handling in the Desktop app.
- Redesigned Git tab layout with improved organization.
- Fixed untracked files in new directories not showing individually.
- Smoother session rename experience.

## [1.2.4] - 2025-12-18

- Added macOS app menu entries for Check for Update and bug/request reports in Help.
- Mobile: added settings, improved terminal scrolling, and fixed app layout positioning.

## [1.2.3] - 2025-12-17

- Added image preview support in Diff tab (shows original/modified images instead of base64 code).
- Improved diff view visuals and aligned styling across widgets.
- Optimized Git polling and background diff/syntax pre-warming for faster Diff tab opening.
- Optimized reloading unaffected diffs.

## [1.2.2] - 2025-12-17

- Agent Task tool now renders progressively with live duration and completed sub-tools summary.
- Unified markdown rendering between assistant messages and tool outputs.
- Reduced markdown header sizes.

## [1.2.1] - 2025-12-16

- Todo task tracking: collapsible status row showing AI's current task and progress.
- Switched "Detailed" tool output mode to only open the 'task', 'edit', 'multiedit', 'write', 'bash' tools.

## [1.2.0] - 2025-12-15

- Favorite & recent models for quick access in model selection.
- Tool call expansion settings: collapsed, activity, or detailed modes.
- Font size & spacing controls (50-200% scaling) in Appearance Settings.
  Thanks to @theblazehen for contributing these features!

## [1.1.6] - 2025-12-15

- Optimized diff view layout with smaller fonts and compact hunk separators.
- Improved mobile experience: simplified header, better diff file selector.
- Redesigned password-protected session unlock screen.

## [1.1.5] - 2025-12-15

- Improved file attachment performance.
- Added fuzzy search for file mentions with `@` in chat.
- Optimized input area layout.

## [1.1.4] - 2025-12-15

- Flexoki themes for Shiki syntax highlighting for consistency with the app color schema.
- Fixed mobile view model/agent selection.

## [1.1.3] - 2025-12-14

- Replaced Monaco diff editor with Pierre/diffs.
- Added line wrap toggle in diff view with dynamic layout switching (auto-inline when narrow).

## [1.1.2] - 2025-12-13

- Moved VS Code extension to activity bar (left sidebar).
- Added feedback messages for "Restart API Connection" command.
- Removed redundant VS Code commands.
- Enhanced UserTextPart styling.

## [1.1.1] - 2025-12-13

- Adjusted model/agent selection alignment.
- Fixed user message rendering issues.

## [1.1.0] - 2025-12-13

- Added assistant answer fork flow.
- Added OpenChamber VS Code extension with editor integration: file picker, click-to-open in tool parts.
- Improved scroll performance with force flag and RAF placeholder.
- Added git polling backoff optimization.

## [1.0.9] - 2025-12-08

- Added directory picker on first launch to reduce macOS permission prompts.
- Show changelog in update dialog from current to new version.
- Improved update dialog UI with inline version display.
- Added macOS folder access usage descriptions.

## [1.0.8] - 2025-12-08

- Added fallback detection for OpenCode CLI in `~/.opencode/bin`.
- Added window focus after app restart/update.
- Adapted traffic lights position and corner radius for older macOS versions.

## [1.0.7] - 2025-12-08

- Optimized OpenCode binary detection.
- Adjusted app update experience.

## [1.0.6] - 2025-12-08

- Enhanced shell environment detection.

## [1.0.5] - 2025-12-07

- Fixed "Load older messages" incorrectly scrolling to bottom.
- Fixed page refresh getting stuck on splash screen.
- Disabled devtools and page refresh in production builds.

## [1.0.4] - 2025-12-07

- Optimized desktop app start time.

## [1.0.3] - 2025-12-07

- Updated onboarding UI.
- Updated sidebar styles.

## [1.0.2] - 2025-12-07

- Updated macOS window design.

## [1.0.1] - 2025-12-07

- Initial public release of OpenChamber web and desktop packages in a unified monorepo.
- Added GitHub Actions release pipeline with macOS signing/notarization, npm publish, and release asset uploads.
- Introduced OpenCode agent chat experience with section-based navigation, theming, and session persistence.
