// Checks and clicks that run inside the page. Each builder returns an
// expression as text; it is polled until it is true, so one that still has
// something to press presses it and returns false.

/** Runs in every page before the app: the helpers the checks use, as `window.__shots`. */
const installTools = () => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const used = new Set();

  const tools = {
    $,
    $$,
    hasText: (...texts) => texts.every((text) => document.body.innerText.includes(text)),
    button: (text, root) => $$('button', root).find((button) => button.textContent.trim() === text),
    /** The innermost element whose whole text is `text`. */
    leaf: (text, within = 'body *') => $$(within).find((node) => node.childElementCount === 0 && node.textContent.trim() === text),
    /** Presses a control once per page load, whatever it is drawn as next. */
    clickOnce: (name, element) => {
      if (!element || used.has(name)) return;
      used.add(name);
      element.click();
    },
    /** Turns a toggle on; true once it is. */
    press: (toggle) => {
      if (toggle?.getAttribute('aria-pressed') === 'true') return true;
      toggle?.click();
      return false;
    },
    // A panel can close again while the app finishes starting, so this presses until it stays open.
    openPanel: (label) => tools.press($(`nav[aria-label="Panel surfaces"] button[aria-label^="${label}"]`)),
    /** Types into a React input; true once it holds the value. */
    fill: (input, value) => {
      if (input.value === value) return true;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return false;
    },
    setting: (name) => $(`[data-settings-item="${name}"]`),
    scrollTo: (element, block = 'start') => {
      element?.scrollIntoView({ block });
      return Boolean(element);
    },
    /** A point on an element for the pointer: its middle, or `left` pixels in. */
    point: (element, left) => {
      const box = element?.getBoundingClientRect();
      return box && { x: box.x + (left ?? box.width / 2), y: box.y + box.height / 2 };
    },
    /** Syntax colors come from a worker after the text shows. */
    fileShown: (text) => tools.hasText(text) && Boolean($('.cm-content [style*="color"]')),
    openTreeFile: (name) => $(`span[title$="/${name}"]`)?.closest('button')?.click(),
    /** A narrow Files panel folds its tree while a file is open. */
    unfoldTree: () => {
      const toggle = $('button[aria-label="Toggle file tree"]');
      return !toggle || tools.press(toggle);
    },
    browseMarketplace: () => tools.clickOnce('browse', tools.setting('plugins.browse')),
    /** On a phone, plugin settings open from the composer's sheet. */
    openPluginSettings: () => {
      const link = tools.button('Plugin settings');
      if (link) tools.clickOnce('settings', link);
      else tools.clickOnce('sheet', $('button[aria-label^="Composer controls"]'));
    },
    lastChoices: () => $$('[data-plugin-artifact="visuals-choices"]').at(-1),
  };
  window.__shots = tools;
};

export const TOOLS_SOURCE = `(${installTools})()`;

/** Runs `check(tools, ...values)` in the page. It cannot use anything else from its file. */
export const inPage = (check, ...values) => `(${check})(${['window.__shots', ...values.map((value) => JSON.stringify(value))].join(', ')})`;

export const exists = (selector) => inPage(({ $ }, target) => Boolean($(target)), selector);
export const shows = (...texts) => inPage(({ hasText }, targets) => hasText(...targets), texts);
export const all = (...checks) => checks.join(' && ');

/** Scrolls a setting's section to the top. */
export const atSetting = (name) => inPage(({ setting, scrollTo }, item) => scrollTo(setting(item)), name);
export const atSettingSection = (name) => inPage(({ setting, scrollTo }, item) => scrollTo(setting(item)?.closest('section')), name);

/** Four seeded folders ship an icon; true once each has loaded. */
export const ICONS_LOADED = inPage(({ $, $$ }) => {
  if (!$('[data-project-icon]')) return false;
  const icons = $$('img[src^="blob:"]');
  return icons.length >= 4 && icons.every((icon) => icon.complete && icon.naturalWidth > 0);
});

/** Opens the Snoozed and Archived shelves, and waits for the open session beside the sidebar. */
export const shelvesOpen = (openTitle, snoozedTitle) => inPage(({ $, $$, hasText }, open, snoozed) => {
  const closed = $('[data-session-shelf] button[aria-expanded="false"]');
  if (closed) {
    closed.click();
    return false;
  }
  return $$('[data-message-id]').some((node) => node.innerText.includes(open)) && !hasText('Loading...') && hasText(snoozed);
}, openTitle, snoozedTitle);

/** Archives the open session from its row, and waits for the toast that names it. */
export const archiveSession = (sessionTitle) => inPage(({ $$, clickOnce }, title) => {
  if ($$('[data-sonner-toast]').some((toast) => toast.innerText.includes(title))) return true;
  if (!$$('[data-message-id]').some((node) => node.innerText.includes(title))) return false;
  const buttonsIn = (root) => $$('button[aria-label="Archive"]', root);
  clickOnce('archive', buttonsIn().find((button) => {
    // The row is the widest ancestor holding a single Archive button.
    let row = button;
    while (row.parentElement && buttonsIn(row.parentElement).length === 1) row = row.parentElement;
    return row.innerText.includes(title);
  }));
  return false;
}, sessionTitle);

/** Unarchives a session from its row menu, and gives the list time to regroup. */
export const unarchiveSession = (sessionTitle) => inPage(({ $$, leaf, point }, title) => {
  if (window.__unarchivedAt) return Date.now() - window.__unarchivedAt > 1500;
  const item = $$('[role="menuitem"]').find((node) => node.textContent.trim() === 'Unarchive');
  if (item) {
    item.click();
    window.__unarchivedAt = Date.now();
    return false;
  }
  const label = leaf(title);
  if (!label?.offsetWidth) return false;
  const { x, y } = point(label, 10);
  label.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y }));
  return false;
}, sessionTitle);

/**
 * Opens the Add folder dialog, picks `source`, then fills each `[label, value]`
 * step; every step but the last is followed by Continue. The dialog keeps one
 * field, whose label says which step is showing.
 */
export const addFolder = (doneTexts, source = null, steps = []) => inPage(({ $, $$, button, fill }, texts, from, fields) => {
  const dialog = $('[data-slot="dialog-content"]');
  if (!dialog) {
    button('Add folder')?.click();
    return false;
  }
  const input = $('input[role="combobox"]', dialog);
  if (!input) return false;
  const step = fields.findIndex(([label]) => label === input.getAttribute('aria-label'));
  if (from && step < 0) {
    $$('[role="option"]', dialog).find((row) => row.textContent.includes(from))?.click();
    return false;
  }
  if (step >= 0 && !fill(input, fields[step][1])) return false;
  if (step >= 0 && step < fields.length - 1) {
    $$('button', dialog).find((node) => /continue/i.test(node.textContent))?.click();
    return false;
  }
  return texts.every((text) => dialog.innerText.includes(text));
}, doneTexts, source, steps);

/** Presses Download on Parakeet v3, and waits for the demo host's refusal. */
export const DICTATION_DOWNLOAD_FAILED = inPage(({ $, setting, button, clickOnce, scrollTo }) => {
  const card = $('[data-stt-model="parakeet-tdt-0.6b-v3-int8"]');
  if (!card) return false;
  clickOnce('download', button('Download', card));
  const retry = button('Retry', card);
  return Boolean(retry) && !retry.disabled && scrollTo(setting('dictation.models'));
});

/** A phone has no settings link, so go through the main menu. */
export const OPEN_DICTATION_ON_PHONE = inPage(({ $$, setting, clickOnce }) => {
  if (setting('dictation.models')) return true;
  const steps = ['Dictation', 'Settings', 'Open menu'].map((label) => [label, $$('button, a, [role="menuitem"]')
    .find((node) => node.textContent.trim() === label || node.getAttribute('aria-label') === label)]);
  const next = steps.find(([, control]) => control);
  if (next) clickOnce(...next);
  return false;
});

/** Opens the Add a device dialog and waits for a code, or for why there is none. The code is blurred: it is a live secret. */
export const ADD_DEVICE_SHOWN = inPage(({ $, $$, button, clickOnce }) => {
  // Settings is a dialog too, so go by the title.
  const dialog = $$('[role="dialog"]').find((node) => $('[data-slot="dialog-title"]', node)?.textContent.trim() === 'Add a device');
  if (!dialog) {
    clickOnce('add device', button('Add a device'));
    return false;
  }
  if (dialog.innerText.includes('Creating secure code')) return false;
  const code = $('img[alt="PiChamber connection QR code"]', dialog);
  if (code && !$('[aria-label="Included routes"]', dialog)) return false;
  if (code) code.style.filter = 'blur(14px)';
  for (const node of $$('*', dialog)) {
    if (node.childElementCount === 0 && node.textContent.trim().startsWith('pichamber://')) node.style.filter = 'blur(5px)';
  }
  return true;
});

/** Searches the marketplace for `subagent`, once it is open. */
export const SEARCH_MARKETPLACE = inPage(({ $, setting, fill, hasText, browseMarketplace, openPluginSettings }) => {
  const input = $('input[aria-label="Search Pi packages"]');
  if (input) {
    if (fill(input, 'subagent')) return hasText('Built into PiChamber', 'pi-team-agents');
    input.blur();
  } else if (setting('plugins.browse')) browseMarketplace();
  else openPluginSettings();
  return false;
});

/** Opens a package's page from Browse. */
export const openPackage = (packageName) => inPage(({ $, hasText, clickOnce, browseMarketplace }, name) => {
  if (hasText('What it adds to Pi')) return true;
  const details = $(`button[aria-label="${name} details"]`);
  if (details) clickOnce('details', details);
  else browseMarketplace();
  return false;
}, packageName);

/** Clicks a link in the reply once. */
export const clickReplyLink = (linkLabel) => inPage(({ $$, clickOnce }, label) => {
  const link = $$('.markdown-content a').find((node) => node.textContent === label);
  clickOnce('link', link);
  return Boolean(link);
}, linkLabel);

/** The render_html page has drawn, and its frame has fitted to it. */
export const VISUAL_FITTED = inPage(({ $ }) => {
  const height = $('[data-plugin-artifact="visuals"] iframe')?.getBoundingClientRect().height ?? 0;
  return height > 0 && height !== 240;
});

/** Every variant's frame has fitted to its page. */
export const CHOICES_DRAWN = inPage(({ $, $$, lastChoices }) => {
  const pages = lastChoices() ? $$('[data-choice-page]', lastChoices()).filter((page) => $('iframe', page)) : [];
  return pages.length > 0 && pages.every((page) => page.dataset.choicePage === 'fitted');
});

/** The question waits. A phone can open above the newest turn, so this brings it into view. */
export const choicesWaiting = (questionTitle) => all(inPage(({ $, lastChoices, scrollTo }, title) => {
  const choices = lastChoices();
  if (!$(`[role="dialog"][aria-label="${title}"]`) || !/Choose [A-F]/.test(choices?.innerText)) return false;
  if (choices.getBoundingClientRect().bottom > window.innerHeight) scrollTo(choices, 'end');
  return true;
}, questionTitle), CHOICES_DRAWN);

export const SECOND_CHOICE_SHOWN = inPage(({ $, press, lastChoices }) => (
  press($('[data-choice-tab="b"]', lastChoices())) && lastChoices().innerText.includes('Choose B')
));
