// Every page: where it opens, what it waits for, and what it presses.
//
//   path          the route to open
//   readyText     text that only shows once real content has rendered
//   viewports     only these (default: desktop and mobile)
//   click         a control to press as soon as it exists
//   expand        controls to press once the text shows
//   act           real input after that: (driver) => Promise
//   settled       an in-page check that must hold before the shot (see in-page.mjs)
//   idleRequests  also wait until no request with this path prefix is in flight
//   hover         an in-page check returning the point to rest the pointer on
//   compose       pieces of text to type into the composer; `send` submits them
//   dismiss       a control to press after the page's last viewport
//   settings      UI settings other than the defaults in capture.mjs
//   needs         demo servers the page reads: 'site', 'npm'
//   locked        the server has a UI password; only captured when named
//   freshStorage  start without local storage; pages that type always do
//   focusEvents   moving focus fires focus events, which a headless page otherwise skips
//   height        viewport height
import {
  CHOICES, CHOICES_PROMPT, IDLE_NOTICE, IDLE_PROMPT, IDLE_REPLY, INSIDE_LINK, NOTICES_PROMPT, OUTSIDE_LINK, RELEASE_CHECKS,
  SESSIONS, SHELF,
} from './demo-data.mjs';
import { DEMO_SITE, DEMO_SITE_TITLE } from './demo-servers.mjs';
import {
  ADD_DEVICE_SHOWN, CHOICES_DRAWN, DICTATION_DOWNLOAD_FAILED, ICONS_LOADED, OPEN_DICTATION_ON_PHONE, SEARCH_MARKETPLACE,
  SECOND_CHOICE_SHOWN, VISUAL_FITTED, addFolder, all, archiveSession, atSetting, atSettingSection, choicesWaiting, clickReplyLink,
  exists, inPage, openPackage, shelvesOpen, shows, unarchiveSession,
} from './in-page.mjs';

const desktop = (page) => ({ ...page, viewports: ['desktop'] });
const mobile = (page) => ({ ...page, viewports: ['mobile'] });

const sessionPage = (session, page = {}) => ({ path: session.path, readyText: [session.reply], ...page });
/** A phone-size web page does not open settings from the URL. */
const settingsPage = (section, readyText, page = {}) => desktop({ path: `/?settings=${section}`, readyText, ...page });
const homePage = (page) => desktop({ path: '/', readyText: ['Add folder'], ...page });

const STOP = 'button[aria-label="Stop generating"]';
const DISMISS_DIALOG = '[role="dialog"] button[aria-label="Dismiss extension dialog"]';
const COMPOSER_SHEET = 'button[aria-label^="Composer controls"]';

const projectList = {
  path: '/',
  // The branch by its start: the row shortens it in the middle.
  readyText: ['Acme Web', 'Chamber Mono', 'Dotfiles', 'Night Shift', 'feature/session-sidebar'],
  settled: ICONS_LOADED,
  idleRequests: '/api/fs/project-icon',
};

const SHELVES_OPEN = shelvesOpen(SHELF.open.title, SHELF.snoozed.title);
const sidebarPage = (sidebarViewMode, page) => desktop({
  path: SHELF.open.path,
  settings: { sidebarViewMode },
  readyText: [SHELF.open.title, SHELF.sandboxed.title],
  settled: SHELVES_OPEN,
  ...page,
});

/** The Files panel beside the demo session; `step` runs once it is open. */
const filesPage = (step, page = {}) => desktop(sessionPage(SESSIONS.demo, {
  settled: all(inPage(({ openPanel }) => openPanel('Files')), step),
  ...page,
}));

/** The demo extension asks for permission when a `!cmd` it guards is sent. */
const permissionPage = (command, settled, page = {}) => sessionPage(SESSIONS.demo, { compose: ['!', command], send: true, settled, ...page });
const promptPage = (settled, page = {}) => permissionPage(
  'git push --force-with-lease origin feature/session-sidebar',
  all(inPage(({ $ }) => Boolean($('[data-extension-surface]')?.innerText.includes('Permission required'))), settled),
  { focusEvents: true, ...page },
);
const overlayPage = (settled, page = {}) => mobile(permissionPage('git rebase origin/main', settled, { focusEvents: true, ...page }));
const PRESS_ESC = 'button[aria-label^="Press Esc in"]';

/** Acme Web's scripted model answers these without a provider. Each capture can add a turn to that session. */
const scriptedPage = (prompt, page) => sessionPage(SHELF.scripted, { compose: [prompt], send: true, ...page });
const noticesPage = scriptedPage(NOTICES_PROMPT, {
  // Two checks have passed and the last one runs.
  settled: all(shows(RELEASE_CHECKS[0].notice, RELEASE_CHECKS[1].notice), exists(STOP)),
  dismiss: STOP,
});

const marketplacePage = (settled) => settingsPage('plugins', ['Visuals'], { needs: ['npm'], settled });

const openNightShift = (shown) => settingsPage('projects', ['Night Shift'], {
  settled: inPage(({ $, setting, scrollTo }, text, scroll) => {
    const section = setting('projects.sandbox');
    if (!section) $('button[aria-label^="Night Shift project"]')?.click();
    if (!section?.innerText.includes(text)) return false;
    return !scroll || scrollTo(section);
  }, shown.text, Boolean(shown.scroll)),
});

const wallpaperPage = (draftWallpaper) => homePage({
  settings: { draftWallpaper },
  settled: exists(`[data-draft-wallpaper="${draftWallpaper}"]`),
});

const CONTROLS_SHOWN = exists('[data-extension-control="mode"]');

/** Types an address into the Browser panel, opening the panel first. */
const visit = async (driver, address) => {
  await driver.until(inPage(({ $, openPanel }) => {
    const input = $('[aria-label="Browser address"]');
    if (!input?.offsetParent) {
      openPanel('Browser');
      return false;
    }
    input.focus();
    input.select();
    return document.activeElement === input;
  }), 'address bar');
  await driver.type(address);
  await driver.key('Enter');
};
const browserPage = (page) => desktop({ path: '/', readyText: [], needs: ['site'], ...page });

export const PAGES = {
  unlock: { path: '/', locked: true, freshStorage: true, readyText: ['Unlock PiChamber'] },
  'unlock-error': {
    path: '/',
    locked: true,
    freshStorage: true,
    readyText: ['Unlock PiChamber'],
    act: async (driver) => {
      await driver.until(inPage(() => {
        const input = document.getElementById('pichamber-ui-password');
        input?.focus();
        return Boolean(input);
      }), 'password field');
      await driver.type('not-the-password');
      await driver.key('Enter');
    },
    settled: shows('Incorrect password'),
  },
  'diff-all': desktop({
    path: '/',
    click: '[aria-label$="changed files"]',
    // Stacked entries start collapsed; the shot is tall enough for all three.
    expand: '[data-diff-virtual-content] > div > div > div[role="button"]',
    height: 1300,
    readyText: ['billing.ts', 'settings.ts', 'retry.ts'],
    // Loading has finished. Whether lines show is what the shot compares: an empty body was #205.
    settled: inPage(({ $, $$ }) => {
      const headers = $$('[data-diff-virtual-content] > div > div > div[role="button"]');
      const panel = $('[data-diff-virtual-content]');
      return headers.length === 3
        && headers.every((header) => header.parentElement.parentElement.children.length > 1)
        && !panel.innerText.includes('Loading diff')
        && !$('.h-40', panel);
    }),
    idleRequests: '/api/git/',
  }),
  // The transcript pins the latest turn to the top, so the shell rows follow the reply.
  'shell-transcript': sessionPage(SESSIONS.demo, { height: 1400 }),
  'sidebar-projects': desktop(projectList),
  'sidebar-threads': sidebarPage('threads'),
  'sidebar-threads-hover': sidebarPage('threads', {
    hover: inPage(({ leaf, point }, title) => point(leaf(title, 'aside *, nav *, [class*="sidebar"] *'), 20), SHELF.sandboxed.title),
  }),
  'sidebar-threads-archive': sidebarPage('threads', { settled: archiveSession(SHELF.open.title) }),
  'sidebar-timeline-unarchive': sidebarPage('timeline', {
    readyText: [SHELF.open.title, SHELF.oldArchived.title],
    settled: unarchiveSession(SHELF.oldArchived.title),
  }),
  'sidebar-timeline-unarchive-mobile': mobile({
    path: SHELF.open.path,
    settings: { sidebarViewMode: 'timeline' },
    click: '[aria-label="Open sessions and projects"]',
    readyText: [SHELF.oldArchived.title],
    settled: unarchiveSession(SHELF.oldArchived.title),
  }),
  'sidebar-search-archived': sidebarPage('threads', {
    settled: inPage(({ $, fill, hasText }, title) => {
      const input = $('input[placeholder="Search sessions..."]');
      if (!input) $('button[aria-label="Search sessions"]')?.click();
      return Boolean(input) && fill(input, 'checkout') && hasText(title);
    }, SHELF.archived.title),
  }),
  'sidebar-folder': sidebarPage('folder'),
  'sidebar-folder-actions': sidebarPage('folder', {
    hover: inPage(({ leaf, point }) => point(leaf('Night Shift', '[aria-expanded] span')?.closest('[data-sidebar-tree-row]'), 40)),
  }),
  'sidebar-projects-mobile': mobile({ ...projectList, click: '[aria-label="Open sessions and projects"]' }),
  // `!` enters shell mode and a second one keeps the command from the model; each piece is its own edit, like typing.
  'shell-composer': sessionPage(SESSIONS.demo, { compose: ['!', '!', 'git diff --stat'] }),
  'extension-dialog': permissionPage(
    'git log --oneline && echo hello && ls -la src | head -5',
    exists('[role="dialog"][aria-label^="Permission Required"]'),
    // The question waits in the daemon and comes back on reload, so answer it before other pages open the session.
    { dismiss: DISMISS_DIALOG },
  ),
  'extension-surface': promptPage(inPage(({ $, hasText }) => {
    $('[data-extension-surface]').focus({ preventScroll: true });
    // A phone shows the key bar in the footer's place.
    return hasText('Keys go to the extension.') || Boolean($('[role="toolbar"]'));
  })),
  'extension-surface-unfocused': desktop(promptPage(inPage(({ $$, hasText }) => {
    // Focus left on nothing returns to the prompt, so move it to another control, as a click would.
    $$('button').find((button) => button.offsetParent && !button.closest('[data-composer-bound]'))?.focus({ preventScroll: true });
    return hasText('Click here to type to the extension.');
  }))),
  'extension-surface-keys': desktop(promptPage(inPage(({ $, $$ }) => {
    const toggle = $$('button[aria-expanded]').find((button) => /key buttons$/.test(button.textContent.trim()));
    if (toggle?.getAttribute('aria-expanded') !== 'true') {
      toggle?.click();
      return false;
    }
    $('[data-extension-surface]').focus({ preventScroll: true });
    return Boolean($('[data-extension-keybar]'));
  }), { dismiss: PRESS_ESC })),
  'extension-overlay-hidden': overlayPage(inPage(({ $ }) => {
    $('button[aria-label="Hide Extension"]')?.click();
    return Boolean($('button[aria-label="Show Extension"]'));
  })),
  'extension-overlay-shown': overlayPage(inPage(({ $ }) => {
    $('button[aria-label="Show Extension"]')?.click();
    return Boolean($('[role="dialog"] [data-extension-surface]')?.innerText.includes('Permission required'))
      && Boolean($('button[aria-label="Hide Extension"]') && $('[role="toolbar"]'));
  }), { dismiss: PRESS_ESC }),
  'files-panel': filesPage(exists('input[aria-label="Search files"]')),
  'files-panel-file': filesPage(inPage(({ hasText, fileShown, openTreeFile }) => {
    if (!hasText('Intl.NumberFormat')) openTreeFile('billing.ts');
    return fileShown('Intl.NumberFormat');
  })),
  'files-panel-menu': filesPage(inPage(({ $, hasText, fileShown, openTreeFile }) => {
    if ($('[data-slot="dropdown-menu-content"]')) return hasText('Copy path');
    if (fileShown('Intl.NumberFormat')) $('button[aria-label="File actions"]')?.click();
    else openTreeFile('billing.ts');
    return false;
  })),
  'files-panel-crumb': filesPage(inPage(({ $, $$, fill }) => {
    const crumb = $('button[title="Show src in the tree"]');
    if (crumb) {
      // The folded tree stays mounted under aria-hidden, Back to file included.
      const treeShown = $$('button').some((node) => node.textContent.includes('Back to file') && !node.closest('[aria-hidden="true"]'));
      if (!treeShown) crumb.click();
      return treeShown && Boolean($('[data-tree-path$="/src/lib"]'));
    }
    const hit = $('button[title="src/lib/dates.ts"]');
    const input = $('input[aria-label="Search files"]');
    if (hit) hit.click();
    else if (input) fill(input, 'dates');
    return false;
  })),
  'files-panel-search': filesPage(inPage(({ $, unfoldTree, fill }) => {
    const input = $('input[aria-label="Search files"]');
    return unfoldTree() && Boolean(input) && fill(input, '.ts') && Boolean($('button[title="src/lib/dates.ts"]'));
  })),
  'files-panel-nested': filesPage(inPage(({ $, hasText, unfoldTree, fill, fileShown }) => {
    const input = $('input[aria-label="Search files"]');
    if (!input) return false;
    if (!hasText('isoDate')) {
      const hit = $('button[title="src/lib/dates.ts"]');
      if (hit) hit.click();
      else fill(input, 'dates');
      return false;
    }
    return unfoldTree() && fill(input, '') && Boolean($('[data-tree-path$="/src/lib/dates.ts"]')) && fileShown('isoDate');
  })),
  'files-panel-changes': filesPage(null, {
    settled: inPage(({ $, $$, openPanel, openTreeFile }) => {
      const diff = $('[data-diff-virtual-content]');
      if (diff) {
        const header = $$('div[role="button"]', diff).find((node) => node.textContent.includes('billing.ts'));
        return header?.parentElement.parentElement.children.length > 1 && !diff.innerText.includes('Loading diff') && !$('.h-40', diff);
      }
      if (!openPanel('Files')) return false;
      const changes = $('button[title="Show this file\'s changes"]');
      if (changes) changes.click();
      else openTreeFile('billing.ts');
      return false;
    }),
    idleRequests: '/api/git/',
  }),
  'add-folder': homePage({ settled: addFolder(['New project']) }),
  'add-folder-browse': homePage({ settled: addFolder(['design-notes'], 'Folder on this server', [['Folder path', '~/code/']]) }),
  'add-folder-clone': homePage({
    settled: addFolder(['design-notes', 'Clones into'], 'Clone a repository', [
      ['Repository URL', 'https://github.com/acme/billing-service.git'],
      ['Location', '~/code/'],
    ]),
  }),
  'add-folder-new': homePage({
    settled: addFolder(['design-notes', 'Creates'], 'New project', [['Project name', 'invoice-worker'], ['Location', '~/code/']]),
  }),
  'settings-appearance': settingsPage('appearance', ['Appearance']),
  'settings-dictation': settingsPage('dictation', ['Local models'], { needs: ['npm'], settled: DICTATION_DOWNLOAD_FAILED }),
  'settings-dictation-mobile': mobile({
    path: '/',
    readyText: [],
    needs: ['npm'],
    settled: all(OPEN_DICTATION_ON_PHONE, DICTATION_DOWNLOAD_FAILED),
  }),
  'settings-snippets': settingsPage('snippets', ['ask-questions']),
  'remote-access': settingsPage('remote-access', ['Ways to connect'], {
    settled: inPage(({ setting }) => {
      const ways = setting('remote-access.ways');
      return Boolean(ways) && !ways.innerText.includes('Checking');
    }),
  }),
  'add-device': settingsPage('remote-access', ['Ways to connect'], { settled: ADD_DEVICE_SHOWN }),
  'settings-about': settingsPage('about', ['Instance URLs'], {
    settled: inPage(({ $, leaf }) => Boolean($('button', leaf('Instance URLs', 'span')?.parentElement ?? undefined))),
  }),
  'settings-projects': settingsPage('projects', ['Acme Web', 'Night Shift'], {
    // The sidebar lists the same projects, so wait for the page's own grid.
    settled: all(inPage(({ setting }) => Boolean(setting('projects.browse')?.innerText.includes('Night Shift'))), ICONS_LOADED),
    idleRequests: '/api/fs/project-icon',
  }),
  'settings-sandboxing': settingsPage('projects', ['Acme Web', 'Night Shift'], {
    settled: inPage(({ setting, scrollTo }) => {
      const section = setting('projects.sandboxing');
      // The Night Shift card says Unavailable where nono cannot run.
      return Boolean(section?.innerText.includes('Check again') && /Sandbox|Unavailable/.test(setting('projects.browse')?.innerText))
        && scrollTo(section, 'end');
    }),
  }),
  'settings-project': openNightShift({ text: 'Default' }),
  'settings-project-sandbox': openNightShift({ text: 'Allowed hosts', scroll: true }),
  // The transcript is read from disk even when the sandbox cannot run, so wait for its message besides the titles.
  'session-sandboxed': sessionPage(SHELF.sandboxed, {
    settled: inPage(({ $ }, title) => Boolean($('[role="img"][aria-label="Sandboxed"]')) && document.body.textContent.split(title).length > 3, SHELF.sandboxed.title),
  }),
  'terminal-sandboxed': desktop(sessionPage(SHELF.sandboxed, {
    settled: inPage(({ openPanel, hasText }) => openPanel('Terminal') && hasText('runs outside the sandbox')),
  })),
  'settings-archive': settingsPage('sessions', ['Archive and delete'], { settled: atSettingSection('sessions.auto-archive') }),
  'settings-extension-interface': settingsPage('sessions', ['Extension interface'], {
    settled: inPage(({ setting, scrollTo }) => scrollTo(setting('sessions.extension-interface'), 'center')),
    // On its info icon, so the explanation shows.
    hover: inPage(({ $, point }) => point($('[data-settings-item="sessions.extension-interface"] svg'))),
  }),
  'settings-auto-titles': settingsPage('sessions', ['Generate session titles'], { settled: atSettingSection('sessions.auto-generate-titles') }),
  'settings-sidebar-view': settingsPage('appearance', ['Legacy views'], {
    settled: inPage(({ $, setting, scrollTo }) => {
      const group = setting('appearance.sidebar-view');
      const legacy = group && $('details', group);
      if (legacy) legacy.open = true;
      return Boolean(legacy) && scrollTo(group);
    }),
  }),
  'settings-plugins': settingsPage('plugins', ['Visuals', 'Sub-agents', 'Native']),
  'settings-marketplace': marketplacePage(inPage(({ hasText, browseMarketplace }) => {
    browseMarketplace();
    return hasText('Popular', 'Featured', 'pi-web-reader', 'pi-commit-coach');
  })),
  'settings-marketplace-search': marketplacePage(SEARCH_MARKETPLACE),
  'settings-marketplace-package': marketplacePage(all(openPackage('@acme/pi-review-gate'), shows('Maintainer', 'acme-tools', 'Source code'))),
  'settings-marketplace-mobile': mobile(sessionPage(SESSIONS.visuals, { needs: ['npm'], settled: SEARCH_MARKETPLACE })),
  'settings-marketplace-install': marketplacePage(all(openPackage('pi-web-reader'), inPage(({ button, clickOnce, hasText }) => {
    clickOnce('install', button('Install'));
    return hasText('Install pi-web-reader?');
  }))),
  'settings-extensions': settingsPage('plugins', ['Pi extensions', 'review-kit', 'Built into Pi'], { settled: atSetting('plugins.extensions') }),
  'settings-extensions-project': settingsPage('plugins', ['Pi extensions', 'review-kit', 'Built into Pi'], {
    // A named session: without one the page takes the project used last, which may be the sandboxed one.
    path: `${SESSIONS.demo.path}&settings=plugins`,
    expand: '[aria-label="Extension settings for"] button:nth-of-type(2)',
    settled: all(exists('[data-settings-item="plugins.extensions"] [aria-label$=" in this project"]'), atSetting('plugins.extensions')),
  }),
  'settings-extensions-mobile': mobile(sessionPage(SESSIONS.visuals, {
    settled: inPage(({ $, setting, press, scrollTo, openPluginSettings }) => {
      const section = setting('plugins.extensions');
      if (!section) {
        openPluginSettings();
        return false;
      }
      return press($('[aria-label="Extension settings for"] button:nth-of-type(2)', section))
        && Boolean($('[aria-label$=" in this project"]', section))
        && scrollTo(section);
    }),
  })),
  'settings-extensions-remove': settingsPage('plugins', ['Pi extensions', 'review-kit', 'Built into Pi'], {
    expand: '[data-settings-item="plugins.extensions"] button[aria-label^="Remove "]',
    settled: shows('Remove package?'),
  }),
  'settings-plugin-detail': settingsPage('plugins', ['Visuals', 'Sub-agents', 'Built in'], {
    expand: 'button[aria-label="Visuals settings"]',
    settled: shows('What it adds to the agent'),
  }),
  // Opening the session starts the folder's runtime, which is where the server learns of the replacement.
  'settings-plugin-replaced': desktop({
    path: `${SHELF.sandboxed.path}&settings=plugins`,
    readyText: ['Sub-agents', 'Built in', 'takes its place'],
    expand: 'button[aria-label="Sub-agents settings"]',
    settled: shows('Pi is not loading this plugin', 'What it adds to the agent'),
  }),
  'visuals-page': sessionPage(SESSIONS.visuals, { settled: VISUAL_FITTED }),
  'visuals-page-hover': desktop(sessionPage(SESSIONS.visuals, {
    settled: VISUAL_FITTED,
    hover: inPage(({ $, point }) => point($('[data-plugin-artifact="visuals"] [aria-label="Expand page"]'))),
  })),
  'visuals-choices': sessionPage(SESSIONS.choices, { readyText: [CHOICES.title, SESSIONS.choices.reply, 'You chose B'], settled: CHOICES_DRAWN }),
  'visuals-choices-pending': scriptedPage(CHOICES_PROMPT, { settled: choicesWaiting(CHOICES.title), dismiss: DISMISS_DIALOG }),
  'visuals-choices-switch': scriptedPage(CHOICES_PROMPT, {
    settled: all(choicesWaiting(CHOICES.title), SECOND_CHOICE_SHOWN),
    dismiss: '[data-plugin-artifact="visuals-choices"] figcaption button',
  }),
  // Notices are live-only: a reload drops them, so each viewport is its own page.
  'notices-mid-turn': desktop(noticesPage),
  'notices-idle': scriptedPage(IDLE_PROMPT, { settled: all(shows(IDLE_NOTICE, IDLE_REPLY), `!${exists(STOP)}`) }),
  'notices-mid-turn-mobile': mobile(noticesPage),
  'composer-plugin-sheet': mobile(sessionPage(SESSIONS.visuals, { expand: COMPOSER_SHEET, settled: shows('Plugin settings') })),
  'composer-controls': desktop(sessionPage(SESSIONS.demo, { settled: CONTROLS_SHOWN })),
  'composer-controls-draft': homePage({ settled: CONTROLS_SHOWN }),
  'draft-wallpaper-dither': wallpaperPage('dither'),
  'draft-wallpaper-ascii': wallpaperPage('ascii'),
  'draft-wallpaper-halftone': wallpaperPage('halftone'),
  'draft-wallpaper-strands': wallpaperPage('strands'),
  'draft-wallpaper-grain': wallpaperPage('grain'),
  'session-wallpaper': desktop(sessionPage(SESSIONS.demo, {
    settings: { draftWallpaper: 'halftone', draftWallpaperInSessions: true },
    settled: exists('[data-draft-wallpaper="halftone"] canvas'),
  })),
  'settings-themes-all': settingsPage('appearance', ['Show all'], {
    expand: '[data-settings-item="appearance.theme"] button[aria-expanded]',
    settled: shows('Show fewer'),
  }),
  'settings-wallpaper': settingsPage('appearance', ['Moving wallpaper'], {
    settings: { draftWallpaper: 'halftone' },
    settled: inPage(({ $$, setting, scrollTo }) => {
      const group = setting('appearance.wallpaper');
      return Boolean(group) && $$('img', group).length >= 5 && scrollTo(group);
    }),
  }),
  'composer-controls-sheet': mobile(sessionPage(SESSIONS.demo, { expand: COMPOSER_SHEET, settled: shows('From your Pi extensions') })),
  'visuals-expanded': desktop(sessionPage(SESSIONS.visuals, {
    click: '[data-plugin-artifact="visuals"] [aria-label="Expand page"]',
    settled: exists('[role="dialog"] iframe'),
  })),
  'subagents-turn': sessionPage(SESSIONS.agents, {
    readyText: [SESSIONS.agents.reply, 'Sub-agent chain'],
    settled: inPage(({ $$ }) => $$('[data-plugin-artifact="subagents"] button[aria-label*=": Done"]').length === 2),
  }),
  'session-line-separator': sessionPage(SESSIONS.separator),
  'session-unreadable': sessionPage(SESSIONS.damaged),
  // The panel previews the icon; a phone says in a toast that chat cannot open files there.
  'chat-file-link': sessionPage(SESSIONS.links, {
    settled: all(clickReplyLink(INSIDE_LINK), inPage(({ $, $$ }) => Boolean($('[data-sonner-toast]'))
      || $$('img').some((image) => image.complete && /favicon\.svg/.test(image.alt + image.src)))),
  }),
  'chat-file-link-outside': desktop(sessionPage(SESSIONS.links, { settled: all(clickReplyLink(OUTSIDE_LINK), exists('[data-sonner-toast]')) })),
  // The project's sandbox can read this file's folder, so the Files viewer opens it without editing.
  'extra-folder-file': sessionPage(SESSIONS.extraFolder, {
    settled: inPage(({ $, clickOnce, hasText }) => {
      const row = $('button[title*="/logo.md"]');
      clickOnce(row ? 'file' : 'activity', row ?? $('[data-turn-activity-toggle]'));
      // The code view draws in a shadow root.
      return hasText('Read only') && Boolean($('diffs-container')?.shadowRoot?.textContent.includes('Never stretch the mark.'));
    }),
  }),
  'chat-math': sessionPage(SESSIONS.math, { settled: inPage(({ $$ }) => $$('.katex').length >= 5) }),
  'turn-activity': sessionPage(SESSIONS.tools, { settled: exists('[data-turn-activity-summary]') }),
  'turn-activity-open': sessionPage(SESSIONS.tools, {
    expand: '[data-turn-activity-toggle]',
    settled: exists('[data-turn-activity-toggle][aria-expanded="true"]'),
  }),
  'subagents-run': sessionPage(SESSIONS.agents, {
    readyText: [SESSIONS.agents.reply, 'Sub-agent chain'],
    expand: '[data-plugin-artifact="subagents"] button[aria-label^="reviewer"]',
    settled: shows('Answer', 'Task'),
  }),
  'subagents-panel': desktop(sessionPage(SESSIONS.agents, {
    readyText: [SESSIONS.agents.reply, 'Sub-agent chain'],
    expand: '[data-plugin-artifact="subagents"] header button',
    settled: exists('[data-testid="agents-surface"]'),
  })),
  'extension-tool-view': sessionPage(SESSIONS.crew, { settled: exists('[data-extension-tool-view="crew"] [aria-label^="tester"]') }),
  'extension-panel': desktop(sessionPage(SESSIONS.crew, {
    click: 'nav[aria-label="Panel surfaces"] button[aria-label^="Crew"]',
    settled: exists('[data-extension-panel="crew"]'),
  })),
  'extension-panel-item': sessionPage(SESSIONS.crew, {
    click: '[data-extension-tool-view="crew"] button[aria-label^="tester"]',
    settled: all(exists('[data-extension-panel="crew"]'), shows('Run again')),
  }),
  // Earlier captures leave panel tabs open in the same folder, so both start fresh.
  'extension-page': sessionPage(SESSIONS.board, {
    freshStorage: true,
    // The frame starts at a placeholder height and fits the page once it draws.
    settled: inPage(({ $ }) => $('[data-extension-tool-view="release_board"] iframe')?.offsetHeight > 160),
  }),
  'extension-page-panel': desktop(sessionPage(SESSIONS.board, {
    freshStorage: true,
    click: '[data-extension-tool-view="release_board"] header button',
    settled: exists('[data-extension-panel="board"] iframe'),
  })),
  'command-palette': desktop(sessionPage(SESSIONS.demo, {
    act: (driver) => driver.key('p', { ctrl: true }),
    settled: exists('input[placeholder^="Search files, sessions"]'),
  })),
  // Desktop asks; a phone has no PiChamber browser and only informs.
  'open-request': sessionPage(SESSIONS.demo, {
    act: (driver) => driver.openRequest(`${DEMO_SITE}/`, SESSIONS.demo.id),
    settled: inPage(({ hasText }) => hasText('Open this page?') || hasText('A page is ready to view')),
  }),
  'browser-page': browserPage({
    act: (driver) => visit(driver, `${DEMO_SITE}/`),
    // The Server route draws the page on a canvas named after its title; the This device route shows an iframe.
    settled: inPage(({ $ }, title, site) => Boolean($(`[aria-label="Web page: ${title}"], iframe[src^="${site}"]`)), DEMO_SITE_TITLE, DEMO_SITE),
  }),
  'browser-downloads': browserPage({
    act: async (driver) => {
      await visit(driver, `${DEMO_SITE}/exports`);
      await driver.until(shows('acme-report.pdf'), 'the first download');
      // Typed, since Chrome blocks a page's second automatic download.
      await visit(driver, `${DEMO_SITE}/files/acme-dataset.zip`);
    },
    settled: inPage(({ $ }) => {
      const list = $('section[aria-label="Downloads"]')?.innerText ?? '';
      return ['acme-dataset.zip', '42 MB of 180 MB', 'Save to server'].every((text) => list.includes(text));
    }),
  }),
};
