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

test('customizable renderer shortcuts register as hint-only so menu accelerators never shadow overrides', () => {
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

  for (const isMac of [false, true]) {
    const { items, dispatched } = makeMenu(isMac);
    for (const [label, accelerator] of customizableHints) {
      const item = items.find((entry) => entry.label === label);
      assert.ok(item, `expected menu item "${label}" (isMac=${isMac})`);
      assert.equal(item.accelerator, accelerator, `expected hint "${accelerator}" on "${label}"`);
      assert.equal(item.registerAccelerator, false, `expected registerAccelerator=false on "${label}" (isMac=${isMac})`);
      item.click();
    }
    assert.equal(dispatched.length, customizableHints.size);
  }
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
