<p align="center">
  <img src="docs/references/badges/pichamber-logo.svg" width="32" height="32" alt="PiChamber" />
</p>

<h1 align="center">PiChamber</h1>

<p align="center">
  <a href="https://github.com/RyderAsKing/PiChamber/releases/latest"><img src="https://img.shields.io/github/v/release/RyderAsKing/PiChamber?style=flat" alt="Latest release" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat" alt="License: MIT" /></a>
  <a href="https://discord.gg/MQgt2YMtw6"><img src="https://img.shields.io/badge/Discord-join-5865F2?style=flat&logo=discord&logoColor=white" alt="Discord" /></a>
</p>

<p align="center">The same Pi session on desktop, browser, and phone. Extensions, skills, and credentials stay on your machine.</p>

<p align="center">
  <a href="https://pichamber.ryder.pro">Website</a> ·
  <a href="https://github.com/RyderAsKing/PiChamber/releases/latest">Download</a> ·
  <a href="https://pichamber.ryder.pro/media/pichamber-session.mp4">Demo video</a> ·
  <a href="https://pichamber.ryder.pro/docs">Docs</a> ·
  <a href="https://pichamber.ryder.pro/blogs/pichamber-1-1-the-plugin-release">What's new in 1.1</a> ·
  <a href="https://discord.gg/MQgt2YMtw6">Discord</a>
</p>

**PiChamber is an open-source workspace for [Pi Coding Agent](https://pi.dev). Run Pi from a desktop app or browser, then connect trusted devices to the same server.**

**Try it:** download the desktop app for macOS, Windows, or Linux from [GitHub Releases](https://github.com/RyderAsKing/PiChamber/releases/latest), or run the server with Bun and follow the prompts:

```bash
bun add -g @pi-chamber/web
pichamber serve
```

Other package managers, Docker, and runtime requirements are in [Quick start](#quick-start).

[![A PiChamber session: the agent reads the project, runs commands, and explains it](docs/references/readme/workspace.webp)](https://pichamber.ryder.pro/media/pichamber-session.mp4)

<p align="center"><a href="https://pichamber.ryder.pro/media/pichamber-session.mp4">Watch the 15-second demo (MP4)</a></p>

![The same PiChamber sessions open on desktop and on a phone](docs/references/readme/multi-device.webp)

## New in 1.1

PiChamber 1.1 is the plugin release. The [announcement](https://pichamber.ryder.pro/blogs/pichamber-1-1-the-plugin-release) has the full story, and the [changelog](CHANGELOG.md) has every change.

**Pi extensions can build UI.** A few lines of PiChamber code give an extension a card in the chat, a panel on the rail, a control in the composer, or a form to answer. Here Pi's own `todo.ts` example gets a checklist card, a rail panel, and a composer switch.

![Pi's todo extension in PiChamber: a checklist card in the chat, a panel on the rail, and a switch in the composer](docs/references/readme/extension-ui.webp)

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/references/readme/visuals.webp" alt="The Visuals plugin drawing a bar chart of test pass rates in the reply" />
      <p><b>Visuals.</b> The agent answers with a chart, a table, or a few options to pick from, drawn right in the reply.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/references/readme/sub-agents.webp" alt="The Sub-agents plugin: a scout and a reviewer run in a chain, with the scout's steps open in the Agents panel" />
      <p><b>Sub-agents.</b> The agent hands tasks to separate Pi runs, and an Agents panel on the rail follows each one.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/references/readme/packages.webp" alt="Browsing Pi packages in Settings, Extensions and Plugins, with a search for todo" />
      <p><b>Pi packages.</b> Browse and search Pi packages from npm, then install one for every project or only this one.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/references/readme/themes.webp" alt="PiChamber in the Ayu Light theme with the Git panel open" />
      <p><b>Themes and wallpapers.</b> Pick a theme from tiles, light or dark, and a slowly moving wallpaper for new sessions.</p>
    </td>
  </tr>
</table>

Visuals and Sub-agents are plain Pi extensions bundled with the app, and both stay off until you turn them on. Anything they do, your own extension can do too. 1.1 also adds sandboxed projects with [nono](https://nono.sh) and phone pairing behind a reverse proxy.

**Sidebar views.** Choose how sessions are listed in Settings → Appearance → Sidebar view: **Workspace** (one folder at a time), **By folder** (every folder, nested), or **Threads** (every session, by state).

![The three sidebar views side by side: Workspace, By folder, and Threads](docs/references/readme/sidebar-views.webp)

## Why PiChamber?

PiChamber started as a community fork of [OpenChamber](https://github.com/openchamber/openchamber), but the project has since been substantially rewritten around the Pi SDK. PiChamber owns the workspace, authentication, device connections, and native shells, while Pi owns sessions, providers, prompts, skills, and the session daemon.

PiChamber uses the Pi SDK as its agent runtime. It adds the workspace around Pi, including session navigation, live output, project files, authentication, trusted device connections, and native shells. Pi continues to own the agent itself, along with providers, prompts, skills, extensions, and themes.

An independent [Composio evaluation](https://x.com/composio/status/2086814488162972027) compared Pi with several other agent harnesses. Pi had the highest pass rate, lowest median cost, and lowest median completion time in the cited DeepSeek V4 Flash run.

![DeepSeek V4 Flash benchmark](docs/references/composio-v4-flash.jpg)

A second [DeepSeek V4 Pro evaluation](https://x.com/composio/status/2090069397050097864) reported the same ranking for the tested tasks. These are external results, not PiChamber benchmarks.

![DeepSeek V4 Pro benchmark](docs/references/composio-v4-pro.jpg)

PiChamber stays focused on the parts around the agent:

- Create, resume, fork, archive, and delete Pi sessions
- Watch reasoning, tools, and token usage as they arrive
- Use Pi providers, extensions, skills, prompts, `AGENTS.md`, and project trust
- Pair a desktop, browser, or mobile device with one PiChamber server
- Run the server on your own machine or a host you control

## Quick start

**Desktop:** Download the latest app from [GitHub Releases](https://github.com/RyderAsKing/PiChamber/releases/latest). Linux users can choose a `.deb`, `.rpm`, Arch `.pacman` package, or portable AppImage; Nix users can run `nix run github:RyderAsKing/PiChamber`. macOS downloads are unsigned development previews and require the manual Gatekeeper steps in the [install docs](packages/docs/content/docs/install.mdx). The desktop app starts the PiChamber server and Pi session daemon in-process, so it does not need a separate Pi CLI installation.

**Server:**

```bash
bun add -g @pi-chamber/web
pichamber serve
```

In an interactive terminal, `pichamber serve` walks through access, port,
authentication, content, and process mode, then shows a review before starting.
For scripts or non-interactive shells, pass the setup flags explicitly, such as
`pichamber serve --port 3000 --ui-password "choose-a-strong-password"`.

Not using Bun? See the [install docs](packages/docs/content/docs/install.mdx) for npm, pnpm, yarn, `bunx`/`npx`, and Docker.

Server needs Node.js 22.19 or newer (24 recommended) or Bun 1.4 or newer (1.4.2 recommended). Background `pichamber serve` picks Node first with Bun fallback. Foreground mode runs in the current runtime. The desktop app runs its bundled Node in-process, and mobile connects to an existing server.

From source:

```bash
bun install
bun run dev
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the development and release workflow.

## Build a PiChamber-aware extension

Any Pi extension runs in PiChamber unchanged: tools, commands, events, and `ctx.ui` dialogs work as they do in the Pi CLI. To go further, check for `globalThis.pichamber`. It exists only inside PiChamber, and its functions let an extension add cards to the chat, controls to the composer, panels to the rail, forms, and custom tool views. The same extension still loads as a plain Pi extension in the terminal.

To list a package under Enhanced for PiChamber in Browse, add the `pichamber` keyword and an API version to its `package.json`:

```json
{
  "keywords": ["pi-package", "pichamber"],
  "pichamber": { "apiVersion": 1 }
}
```

The [extension docs](https://pichamber.ryder.pro/docs/extensions) cover the full API ([source](packages/docs/content/docs/extensions.mdx)). Pi's own [extension guide](https://pi.dev/docs/latest/extensions/) covers the base extension format.

## Guides and community

[Quick start](packages/docs/content/docs/quickstart.mdx) · [Install](packages/docs/content/docs/install.mdx) · [Connect devices](packages/docs/content/docs/connect-devices.mdx) · [Security](packages/docs/content/docs/security.mdx) · [Contributing](CONTRIBUTING.md)

- [Discord community](https://discord.gg/MQgt2YMtw6) for questions and discussion
- [GitHub Issues](https://github.com/RyderAsKing/PiChamber/issues) for bugs and feature requests
- [Security policy](SECURITY.md)

## Acknowledgments

PiChamber retains the required MIT attribution for [OpenChamber](https://github.com/openchamber/openchamber) by Bohdan Triapitsyn. Thanks to Pi Coding Agent, Pierre, xterm.js, and every contributor who has shaped the project.

## License

MIT, [LICENSE](./LICENSE)
