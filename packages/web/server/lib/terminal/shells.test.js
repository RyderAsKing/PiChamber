import path from 'node:path';

import { expect, it } from 'vitest';

import { createTerminalShellResolver, getPromptMarkSetup } from './shells.js';

// What the terminal routes cannot show on this machine; runtime.test.js has the rest.
it('finds shells on Windows, where PowerShell has no login mode', async () => {
  const installed = ['C:\\Tools\\bash.exe', 'C:\\Tools\\pwsh.exe', 'C:\\Windows\\System32\\cmd.exe'];
  const resolver = createTerminalShellResolver({
    path: path.win32,
    platform: 'win32',
    env: { ComSpec: installed[2] },
    findExecutable: (name) => installed.find((file) => [`C:\\Tools\\${name}`, `C:\\Tools\\${name}.exe`].includes(file)) ?? null,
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

it('has Command Prompt mark its prompt once, after the one it had', () => {
  const cmd = (env) => getPromptMarkSetup('C:\\Windows\\System32\\cmd.exe', env).env;
  expect(cmd({})).toEqual({ PROMPT: '$P$G$e]7373;prompt$e\\' });
  // Windows does not mind the case, but two of them would.
  const marked = cmd({ Prompt: '$T$G' });
  expect(marked).toEqual({ Prompt: '$T$G$e]7373;prompt$e\\' });
  // As in a server started from one of its own terminals.
  expect(cmd(marked)).toEqual(marked);
});
