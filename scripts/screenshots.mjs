#!/usr/bin/env node
// Captures desktop and mobile screenshots of named PiChamber UI states with
// Chrome. See "Screenshots" in CLAUDE.md for setup; the pages are in
// screenshots/pages.mjs and the demo data in screenshots/seed.mjs.
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';

import { openBrowser } from './perf/cdp.mjs';
import { VIEWPORTS, createCamera } from './screenshots/capture.mjs';
import { startDemoServers } from './screenshots/demo-servers.mjs';
import { PAGES } from './screenshots/pages.mjs';
import { seed } from './screenshots/seed.mjs';

const HELP = `Usage: BASE_URL=http://127.0.0.1:5180 bun run screenshots [label] [page...]
       bun run screenshots --seed <dir>

  label   Output subfolder, e.g. before or after (default: current)
  page    One or more page names (default: all but unlock and unlock-error,
          which need a dev server with PICHAMBER_UI_PASSWORD)
  --seed  Recreate <dir>/repo (a git repo on a long branch with staged-only,
          staged-then-edited, and staged new files), <dir>/folders (more
          projects: one with a favicon, a monorepo, one without an icon),
          <dir>/data (a PICHAMBER_DATA_DIR that opens them all), and <dir>/home
          (a HOME whose Pi agent dir holds one demo session), with the
          bundled Visuals and Sub-agents plugins turned on

Environment:
  BASE_URL   PiChamber UI origin (default: http://127.0.0.1:5180)
  CHROME     Chrome/Chromium executable (default: system Chrome, then the Playwright cache)
  OUT_DIR    Output root (default: .screenshots)
  OPEN_URL_SOCKET  The server's Open request intake (open-request page), e.g.
             $XDG_RUNTIME_DIR/pichamber/pi-daemons/web-dev-p<api port>/open-url.sock
  THEME      light or dark (default: light)
  DEMO_SITE_PORT  Port of the demo site the browser-page and browser-downloads pages load (default: 4777);
             if it cannot start, that page fails and the others still capture
  DEMO_NPM_PORT   Port of the demo npm registry the marketplace pages read (default: 4778); start the
             dev server with PICHAMBER_NPM_REGISTRY_URL and PICHAMBER_NPM_DOWNLOADS_URL set to
             http://127.0.0.1:<port> and PICHAMBER_FEATURED_URL=off; the settings-dictation pages
             also need PICHAMBER_SPEECH_MODELS_URL=http://127.0.0.1:<port>, which refuses model files

Pages: ${Object.keys(PAGES).join(', ')}`;

const CHROME_ARGS = [
  '--no-sandbox',
  '--hide-scrollbars',
  // Headless Chrome reports no pointer, so hover styles never apply; report a
  // mouse (mobile pages switch to touch through touch emulation).
  '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
];

const captureAll = async (label, names) => {
  const outDir = resolve(process.env.OUT_DIR || '.screenshots', label);
  await mkdir(outDir, { recursive: true });
  const servers = await startDemoServers(new Set(names.flatMap((name) => PAGES[name].needs ?? [])));
  const browser = await openBrowser({ extraArgs: CHROME_ARGS }).catch((error) => {
    servers.close();
    throw error;
  });
  const failed = [];
  try {
    const camera = await createCamera(browser.client, {
      baseUrl: process.env.BASE_URL || 'http://127.0.0.1:5180',
      theme: process.env.THEME === 'dark' ? 'dark' : 'light',
      outDir,
    });
    for (const name of names) {
      const page = PAGES[name];
      const missing = page.needs?.map((server) => servers.errors[server]).find(Boolean);
      if (missing) {
        console.error(`${name}: ${missing}`);
        failed.push(name);
        continue;
      }
      for (const viewport of VIEWPORTS) {
        if (page.viewports && !page.viewports.includes(viewport.name)) continue;
        console.log(await camera.capture(name, page, viewport));
      }
      if (page.dismiss) await camera.dismiss(name, page);
    }
  } finally {
    servers.close();
    await browser.close();
  }
  if (failed.length > 0) throw new Error(`Not captured: ${failed.join(', ')}`);
};

const main = async () => {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return;
  }
  if (args[0] === '--seed') {
    if (!args[1]) throw new Error('Usage: --seed <dir>');
    await seed(args[1]);
    return;
  }
  const [label = 'current', ...requested] = args;
  const unknown = requested.find((name) => !PAGES[name]);
  if (unknown) throw new Error(`Unknown page "${unknown}". Pages: ${Object.keys(PAGES).join(', ')}`);
  // Locked pages need a server with a UI password; name them to capture them.
  await captureAll(label, requested.length > 0 ? requested : Object.keys(PAGES).filter((name) => !PAGES[name].locked));
};

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
