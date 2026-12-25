import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it, vi } from 'vitest';

import { afterTest } from '../http.test-kit.js';
import { isShellInFront } from './foreground.js';

// Windows as far as it can be told here; runtime.test.js asks about a real shell.
it.skipIf(process.platform === 'win32').each([
  ['a Command Prompt that started nothing', 'cmd', 'echo 0', true],
  ['a Command Prompt with a program running', 'cmd', 'echo 1', false],
  ['a Command Prompt when Windows does not say', 'cmd', 'exit 1', null],
  ['PowerShell, whose own prompt mark is enough', 'pwsh', 'echo 0', null],
])('on Windows tells of %s', async (_name, shellId, script, inFront) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'pichamber-foreground-'));
  afterTest(() => fs.rmSync(bin, { recursive: true, force: true }));
  // Answers only about the process it should be asked about.
  fs.writeFileSync(path.join(bin, 'powershell.exe'), `#!/bin/sh\ncase "$4" in *"'ParentProcessId=42'"*) ${script};; *) exit 1;; esac\n`, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  afterTest(() => { Object.defineProperty(process, 'platform', platform); vi.unstubAllEnvs(); });
  expect(await isShellInFront(42, shellId)).toBe(inFront);
});
