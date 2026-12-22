import path from 'node:path';

import { expect, it } from 'vitest';

import { createTerminalShellResolver } from './shells.js';

// What the terminal routes cannot show on this machine; runtime.test.js has the rest.
it('finds shells on Windows, where PowerShell has no login mode', async () => {
  const installed = ['C:\\Tools\\bash.exe', 'C:\\Tools\\pwsh.exe', 'C:\\Windows\\System32\\cmd.exe'];
  const resolver = createTerminalShellResolver({
    path: path.win32,
    platform: 'win32',
    env: { ComSpec: installed[2] },
    buildAugmentedPath: () => 'C:\\Tools',
    searchPathFor: (name, folder) => installed.find((file) => [`${folder}\\${name}`, `${folder}\\${name}.exe`].includes(file)) ?? null,
    isExecutable: (file) => installed.includes(file),
  });
  expect(await resolver.list()).toEqual([
    { id: 'auto', name: 'Auto', executable: installed[2], supportsLogin: false },
    { id: 'cmd', name: 'Command Prompt', executable: installed[2], supportsLogin: false },
    { id: 'pwsh', name: 'PowerShell', executable: installed[1], supportsLogin: false },
    { id: 'bash', name: 'bash', executable: installed[0], supportsLogin: true },
  ]);
  expect(await resolver.resolve('auto')).toEqual({ id: 'auto', executables: [installed[2], installed[1]] });
});
