import { describe, expect, test } from 'bun:test';

import { PiRequestError } from './client';
import { describeSandboxSendError, isSessionSwitchingError, sandboxLimitText, sandboxReasonText, sessionSandboxLabel } from './sandboxText';

const unknown = 'The sandbox is unavailable on the server machine.';

// Every code the server sends (packages/web/server/lib/pi/sandbox) has words
// that say what to do; one from a newer server still reads as a sentence.
test.each([
  ['NOT_INSTALLED', 'nono is not installed'],
  ['NO_LANDLOCK', 'Landlock'],
  ['UNSUPPORTED_PLATFORM', 'macOS'],
  ['PROVIDER_HOSTS_UNAVAILABLE', 'model providers'],
  ['WSL_KERNEL_TOO_OLD', 'wsl --update'],
  ['SANDBOX_LIMITS_NOT_ACCEPTED', 'Settings, Projects, Sandboxing'],
  ...['SANDBOX_SETTING_CHANGED', 'SANDBOX_SETTINGS_UNREADABLE', 'SANDBOX_PORT_REFUSED', 'SANDBOX_INVALID_NETWORK', 'SANDBOX_SHADOW_CONFLICT', 'DAEMON_START_TIMEOUT']
    .map((code) => [code, ' ']),
])('%s is explained', (code, says) => {
  expect(sandboxReasonText(code)).toContain(says);
  expect(sandboxReasonText(code)).not.toBe(unknown);
});

test('codes this app does not know get a general sentence', () => {
  expect(['SOMETHING_NEW', undefined, 'toString'].map(sandboxReasonText)).toEqual([unknown, unknown, unknown]);
  expect(sandboxLimitText('UNIX_SOCKETS').title).toBe('Unix sockets are not blocked');
  expect(sandboxLimitText('PROXY_PORT').text).toContain('any server');
  expect(sandboxLimitText('toString').title).toBe('Part of the policy is not enforced');
});

test.each([
  [{ sandboxed: false }, undefined],
  [{ sandboxed: true }, 'Sandboxed'],
  // The change a session waits for wins over what it is now.
  [{ sandboxed: false, pendingSwitch: { to: 'nono' as const } }, 'Moves into the sandbox after this turn'],
  [{ sandboxed: true, pendingSwitch: { to: 'off' as const } }, 'Leaves the sandbox after this turn'],
])('%j is labelled %s', (session, label) => {
  expect(sessionSandboxLabel(session)?.text).toBe(label as string);
});

describe('a prompt that was refused', () => {
  const inUse = (reason?: string) => new PiRequestError('SESSION_IN_USE', 'busy', 409, reason);
  const waiting = 'finishing its turn';
  test.each([
    ['its sandbox cannot start', new PiRequestError('SANDBOX_UNAVAILABLE', '', 503, 'NO_LANDLOCK'), undefined, 'cannot start'],
    ['it is changing sandbox', inUse('SESSION_SWITCHING'), undefined, waiting],
    ['it will change sandbox', inUse(), { sandboxed: true, pendingSwitch: { to: 'off' as const } }, waiting],
    // Another PiChamber has the session: not the sandbox's doing.
    ['another app holds it', inUse(), { sandboxed: true }, null],
    ['it is gone', new PiRequestError('INVALID_SESSION', 'gone', 404), undefined, null],
    ['the network failed', new Error('network'), undefined, null],
  ] as const)('because %s', (_why, error, session, says) => {
    const text = describeSandboxSendError(error, session);
    if (says) expect(text).toContain(says);
    else expect(text).toBeNull();
    expect(isSessionSwitchingError(error)).toBe((error as PiRequestError).reason === 'SESSION_SWITCHING');
  });
});
