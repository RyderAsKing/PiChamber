import assert from 'node:assert/strict';
import test from 'node:test';

import { buildApplicationMenuTemplate } from './app-menu-template.mjs';

const collectItems = (menus) => menus.flatMap((menu) => (menu.submenu ?? []));

const makeMenu = (isMac) => {
  const dispatched = [];
  const template = buildApplicationMenuTemplate({
    isMac,
    appName: 'PiChamber',
    dispatch: (name) => dispatched.push(name),
    copy: () => dispatched.push('copy-handler'),
    clearCache: async () => {},
    relaunch: () => {},
    openDefaultWindow: () => {},
    toggleDevTools: () => {},
    checkForUpdates: () => {},
    openMiniChat: () => dispatched.push('mini-chat'),
    reloadWebview: () => {},
    openExternal: () => {},
  });
  return { items: collectItems(template), dispatched };
};

test('customizable renderer shortcuts use hint-only on Windows/Linux and omit accelerators on macOS so Cocoa cannot shadow overrides', () => {
  const customizableHints = new Map([
    ['Settings', 'CmdOrCtrl+,'],
    ['Command Palette', 'CmdOrCtrl+P'],
    ['New Session', 'CmdOrCtrl+N'],
    ['Add Selection to Chat', 'CmdOrCtrl+L'],
    ['Open Right Sidebar', 'CmdOrCtrl+B'],
    ['Toggle Terminal Dock', 'CmdOrCtrl+J'],
    ['Toggle Session Sidebar', 'CmdOrCtrl+Alt+L'],
    ['Keyboard Shortcuts', 'CmdOrCtrl+.'],
  ]);

  const winLinux = makeMenu(false);
  for (const [label, accelerator] of customizableHints) {
    const item = winLinux.items.find((entry) => entry.label === label);
    assert.ok(item, `expected menu item "${label}" (isMac=false)`);
    assert.equal(item.accelerator, accelerator, `expected hint "${accelerator}" on "${label}"`);
    assert.equal(item.registerAccelerator, false, `expected registerAccelerator=false on "${label}" (isMac=false)`);
    item.click();
  }
  assert.equal(winLinux.dispatched.length, customizableHints.size);

  // On macOS, Electron ignores `registerAccelerator: false`, so customizable
  // items must omit `accelerator` altogether while preserving their click actions.
  const mac = makeMenu(true);
  for (const label of [...customizableHints.keys(), 'New Mini Chat']) {
    const item = mac.items.find((entry) => entry.label === label);
    assert.ok(item, `expected menu item "${label}" (isMac=true)`);
    assert.equal(item.accelerator, undefined, `expected no macOS accelerator on "${label}"`);
    assert.equal(item.registerAccelerator, undefined, `expected no registerAccelerator on "${label}" (isMac=true)`);
    item.click();
  }
  assert.equal(mac.dispatched.length, customizableHints.size + 1);
  assert.equal(mac.dispatched.at(-1), 'mini-chat');
});

test('non-customizable native accelerators stay active and Go Back/Forward do not steal Ctrl+[/]', () => {
  const { items, dispatched } = makeMenu(false);

  for (const [label, accelerator] of [
    ['New Window', 'CmdOrCtrl+Shift+Alt+N'],
    ['Toggle Developer Tools', 'CmdOrCtrl+Alt+I'],
    ['Previous Session', 'Alt+Up'],
    ['Next Session', 'Alt+Down'],
    ['Previous Project', 'Ctrl+Alt+Up'],
    ['Next Project', 'Ctrl+Alt+Down'],
    ['Show Diagnostics', 'CmdOrCtrl+Shift+L'],
  ]) {
    const item = items.find((entry) => entry.label === label);
    assert.ok(item, `expected menu item "${label}"`);
    assert.equal(item.accelerator, accelerator);
    assert.notEqual(item.registerAccelerator, false);
  }

  for (const [label, expectedAction] of [['Back', 'go-back'], ['Forward', 'go-forward']]) {
    const item = items.find((entry) => entry.label === label);
    assert.ok(item, `expected Go menu item "${label}"`);
    assert.equal(item.accelerator, undefined, `Go -> ${label} must not register Ctrl+[/]`);
    item.click();
    assert.equal(dispatched.at(-1), expectedAction);
  }
});
