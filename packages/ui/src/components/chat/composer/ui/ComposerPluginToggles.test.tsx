import { act, mount, settle, wholePage } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

const toasts: string[] = [];
mock.module('@/components/ui', () => ({ toast: { error: (text: string) => { toasts.push(text); } } }));

const { getPiSessionStore } = await import('@/apps/pi-session-store');
const { piClient } = await import('@/lib/pi/client');
const { usePluginsStore } = await import('@/plugins/store');
const { usePluginSessionStore } = await import('@/plugins/sessionStore');
const { readRememberedControls } = await import('@/plugins/rememberedControls');
const { useDraftRuntimeStore } = await import('@/plugins/draftRuntimeState');
const { getRuntimeKey } = await import('@/lib/runtime-switch');
const { useSessionUIStore } = await import('@/sync/session-ui-store');
const { useUIStore } = await import('@/stores/useUIStore');
const { ComposerPluginToggles } = await import('./ComposerPluginToggles');

const option = (value: string) => ({ value, label: value[0].toUpperCase() + value.slice(1), command: value });
const mode = (value?: string) => ({ id: 'mode', kind: 'cycle', label: 'Mode', value, options: ['economy', 'balance', 'premium'].map(option) }) as const;
const effort = { ...mode('max'), id: 'effort', label: 'Effort', options: ['low', 'mid', 'high', 'max'].map(option) } as const;
const plan = (value: boolean) => ({ id: 'plan', kind: 'toggle', label: 'Plan', icon: 'eye', value, command: 'plan' }) as const;
const review = { id: 'review', kind: 'action', label: 'Review', command: 'review --staged', description: 'Reads the diff' } as const;
const tools = { id: 'tools', kind: 'menu', label: 'Tools', items: [
  { id: 'lint', label: 'Lint', command: 'lint', description: 'Finds mistakes' }, { separator: true }, { id: 'ship', label: 'Ship', command: 'ship', disabled: true },
] } as const;

/** Two plugins with a switch each: Agents on by default, Drafts off. Another two have none to show. */
const plugin = (id: string, on: unknown, more = {}) => ({
  id, name: id, enabled: true, state: { on }, stateSchema: { on: { type: typeof on === 'boolean' ? 'boolean' : 'enum' } },
  contributes: { composerToggles: [{ id: 'switch', state: 'on', label: id, icon: 'robot-2', description: `Turns ${id} on` }] }, ...more,
});
const plugins = [plugin('Agents', true), plugin('Drafts', false), plugin('Off', true, { enabled: false }), plugin('Odd', 'a')];

let pi: FakePi;
let page: Awaited<ReturnType<typeof mount>>;
/** What the session has of its own, and what the server was asked to change. */
let own: Record<string, Record<string, boolean>>;
let asked: unknown[];
let answer: () => Promise<{ ran: boolean }>;
const show = async (props: Partial<React.ComponentProps<typeof ComposerPluginToggles>> = {}) => {
  page = await mount(<ComposerPluginToggles directory="/repo" target={{ kind: 'session', sessionId: 's1' }} isMobile={false} {...props} />);
  await settle(20);
};
const declare = (...controls: object[]) => settle(async () => { for (const control of controls) await pi.emit('extension.control', 's1', { control }); });
const click = async (name: string) => { await wholePage.click(name); await settle(); };
/** Every pill: its name, whether it is on, and whether it waits. */
const pills = () => page.select('button').map((pill) => [
  pill.getAttribute('aria-label'), { true: 'on', false: 'off' }[pill.getAttribute('aria-pressed') ?? ''], pill.getAttribute('aria-disabled') && 'waits',
].filter(Boolean).join(' '));

beforeEach(async () => {
  pi = new FakePi();
  localStorage.clear();
  getPiSessionStore().clear();
  usePluginsStore.setState({ entries: {} });
  usePluginSessionStore.getState().resetForRuntimeSwitch();
  pi.add('s1', { directory: '/repo' });
  await getPiSessionStore().start({ directory: '/repo', sessionId: 's1' });
  toasts.length = 0;
  own = {};
  asked = [];
  answer = async () => ({ ran: true });
  Object.assign(piClient, {
    listPlugins: async () => ({ plugins }),
    getPluginSessionState: async () => ({ overrides: own }),
    setPluginSessionState: async (id: string, sessionId: string, input: { key: string; value: boolean | null }) => {
      asked.push([id, sessionId, input.value]);
      if (id === 'Drafts') throw new Error('offline');
      return { overrides: input.value === null ? {} : { [input.key]: input.value } };
    },
    runExtensionControl: async ({ id, value }: { id: string; value?: unknown }) => { asked.push([id, value]); return answer(); },
  });
});
afterEach(async () => {
  await page.unmount();
  pi.dispose();
});

describe('plugin switches', () => {
  test('show what the session uses, and change that alone', async () => {
    own = { Agents: { on: false } };
    await show();
    expect(pills()).toEqual(['Agents off', 'Drafts off']);
    await click('Agents');
    // Back at its default: the session keeps no value of its own.
    expect([pills()[0], asked]).toEqual(['Agents on', [['Agents', 's1', null]]]);
    await click('Drafts');
    expect([pills()[1], toasts]).toEqual(['Drafts off', ['Could not turn Drafts on for this session']]);
  });

  test('take no clicks until the session’s own values are known, and read them again on return', async () => {
    const read = piClient.getPluginSessionState;
    piClient.getPluginSessionState = async () => { throw new Error('offline'); };
    await show();
    await click('Agents');
    expect([pills()[0], asked]).toEqual(['Agents on waits', []]);
    piClient.getPluginSessionState = read;
    await settle(() => { window.dispatchEvent(new Event('focus')); });
    await click('Agents');
    expect(pills()[0]).toBe('Agents off');
  });

  test('of a draft are kept until its session exists', async () => {
    await show({ target: { kind: 'draft', draftId: 'd1' } });
    await click('Drafts');
    expect([pills(), asked]).toEqual([['Agents on', 'Drafts on'], []]);
    expect(usePluginSessionStore.getState().draft).toEqual({ draftId: 'd1', overrides: { Drafts: { on: true } } });
    await page.unmount();
    await show({ target: { kind: 'none' } });
    expect(page.text()).toBe('');
  });
});

describe('extension controls', () => {
  test('a click asks for the next value and shows it until the extension answers', async () => {
    await show();
    await declare(mode('balance'), plan(false), review);
    expect(pills().slice(2)).toEqual(['Mode: Balance', 'Plan off', 'Review']);
    expect(readRememberedControls(getRuntimeKey(), '/repo').map(({ id }) => id)).toEqual(['mode', 'plan', 'review']);
    await click('Plan');
    await click('Mode: Balance');
    await click('Mode: Premium');
    expect(pills().slice(2)).toEqual(['Mode: Premium waits', 'Plan on waits', 'Review']);
    await declare(mode('premium'), plan(true));
    expect(pills().slice(2)).toEqual(['Mode: Premium', 'Plan on', 'Review']);
    // After the last option comes the first; an action is done once it answers.
    await click('Mode: Premium');
    await click('Review');
    expect(asked).toEqual([['plan', true], ['mode', 'premium'], ['mode', 'economy'], ['review', undefined]]);
    expect(pills().slice(2)).toEqual(['Mode: Economy waits', 'Plan on', 'Review']);
    // The extension never confirms it.
    await pass(9000);
    expect(pills()[2]).toBe('Mode: Premium');
  });

  test('a click that ran nothing, or failed, puts the value back', async () => {
    await show();
    await declare(mode(), review);
    expect(page.text()).toContain('Mode');
    answer = async () => ({ ran: false });
    await click('Mode');
    expect([asked, pills()[2]]).toEqual([[['mode', 'economy']], 'Mode']);
    answer = async () => { throw new Error('offline'); };
    await click('Mode');
    await click('Review');
    expect([pills().slice(2), toasts]).toEqual([['Mode', 'Review'], ['Could not change Mode', 'Could not run Review']]);
  });

  test('menus and long cycles open a list', async () => {
    await show();
    await declare(effort, tools);
    await wholePage.pick('Effort: Max', 'Low');
    await wholePage.pick('Tools', 'Lint');
    await settle();
    expect(asked).toEqual([['effort', 'low'], ['tools', 'lint']]);
    expect(pills().slice(2)).toEqual(['Effort: Low waits', 'Tools']);
  });

  test('a draft shows what its folder’s extensions last declared; only what keeps a value can wait', async () => {
    await show();
    await declare(plan(false), review);
    await page.unmount();
    useSessionUIStore.setState({ newSessionDraft: { id: 'd1', open: true, directoryOverride: '/repo' } as never });
    useDraftRuntimeStore.setState({ entry: null, picks: null });
    await show({ target: { kind: 'draft', draftId: 'd1' } });
    await click('Plan');
    await click('Review');
    expect(pills().slice(2)).toEqual(['Plan on', 'Review waits']);
    expect(asked).toEqual([]);
  });
});

test('pills drop to icons while there is no room for their labels, then to one button', async () => {
  let measure!: () => void;
  const { ResizeObserver } = globalThis;
  globalThis.ResizeObserver = class { constructor(callback: () => void) { measure = callback; } observe() {} disconnect() {} } as never;
  await show();
  await declare(plan(true), review);
  const inner = page.select('button')[0].parentNode as unknown as { offsetWidth: number; parentNode: { clientWidth: number } };
  const resize = async (labels: number, room: number) => {
    Object.assign(inner, { offsetWidth: labels });
    Object.assign(inner.parentNode, { clientWidth: room });
    await act(async () => measure());
    return page.text();
  };
  expect(await resize(300, 300)).toBe('AgentsDraftsPlanReview');
  // Review has no icon to drop to.
  expect(await resize(300, 200)).toBe('Review');
  expect(await resize(120, 299)).toBe('Review');
  const button = () => page.select('[aria-haspopup="dialog"]').length;
  expect([await resize(120, 100), button()]).toEqual(['', 1]);
  expect([await resize(28, 119), button()]).toEqual(['', 1]);
  expect([await resize(28, 120), button()]).toEqual(['Review', 0]);
  expect(await resize(120, 300)).toBe('AgentsDraftsPlanReview');
  globalThis.ResizeObserver = ResizeObserver;
});

test('on phones one button opens a sheet with a row for each', async () => {
  own = { Agents: { on: false } };
  await show({ isMobile: true });
  await declare(mode('balance'), plan(true), review, tools);
  const button = page.select('button')[0];
  expect(button.getAttribute('aria-label')).toBe('Composer controls: Agents off, Drafts off, Mode: Balance, Plan on, Review, Tools, changed for this session');
  await page.click(button);
  await settle();
  const text = wholePage.text();
  for (const says of ['AgentsTurns Agents onOn by default', 'DraftsTurns Drafts on', 'Reads the diff', 'LintFinds mistakes']) expect(text).toContain(says);
  await click('Premium');
  await click('Plan');
  await click('Agents');
  await click('Run Ship');
  // Switches, option chips, and disabled commands leave the sheet open.
  expect(wholePage.text()).toContain('Composer controls');
  // Running an action or menu item closes the sheet so any dialog or output is visible.
  await click('Run Review');
  expect(wholePage.text()).not.toContain('Composer controls');
  await page.click(button);
  await settle();
  await click('Run Lint');
  expect(wholePage.text()).not.toContain('Composer controls');
  expect(asked).toEqual([['mode', 'premium'], ['plan', false], ['Agents', 's1', null], ['review', undefined], ['tools', 'lint']]);
  await page.click(button);
  await settle();
  await click('Plugin settings');
  expect([useUIStore.getState().settingsPage, useUIStore.getState().isSettingsDialogOpen]).toEqual(['plugins', true]);
  expect(wholePage.text()).not.toContain('Composer controls');
});
