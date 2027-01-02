import { act, mount, settle, wholePage } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import { FakePi } from '@/sync/__tests__/fake-pi';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { PiRequestError } from '@/lib/pi/client';
import type { PiExtensionDialogPayload } from '@/lib/pi/protocol';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { resetDraftRuntimeForTests } from '@/plugins/draftRuntime';
import { useDraftRuntimeStore } from '@/plugins/draftRuntimeState';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { ExtensionPromptDock } from './ExtensionPromptDock';

let pi: FakePi;
let page: Awaited<ReturnType<typeof mount>>;
const initial = useSessionUIStore.getState();

beforeEach(async () => {
  pi = new FakePi();
  getPiSessionStore().clear();
  useSessionUIStore.setState(initial, true);
  pi.add('s1', { directory: '/repo/sandboxed' });
  await getPiSessionStore().start({ directory: '/repo/sandboxed', sessionId: 's1' });
  page = await mount(<ExtensionPromptDock sessionId="s1" />);
});
afterEach(async () => {
  await page.unmount();
  resetDraftRuntimeForTests();
  pi.dispose();
});

const ask = (request: Partial<PiExtensionDialogPayload>) => settle(() =>
  pi.emit('extension.dialog', 's1', { requestId: 'r1', method: 'select', title: 'Mode?', ...request }));
const dialog = () => page.select('[role=dialog]')[0];
const highlighted = () => page.select('[role=option][aria-selected=true]').map((option) => option.textContent.replace(/\d$/, ''));
/** The answers Pi got, without the address every one carries. */
const answers = () => (pi.inputs.get('respondToExtensionDialog') ?? []).map(([input]) => {
  const { requestId, sessionId, directory, ...answer } = input as Record<string, unknown>;
  // The server answers in the daemon that runs the session, found by its folder.
  expect({ sessionId, directory }).toEqual({ sessionId: 's1', directory: '/repo/sandboxed' });
  return { [requestId as string]: answer };
});
const number = { id: 'n', label: 'Limit', type: 'number', min: 1, max: 10, initial: '4' } as const;
const choices = [{ id: 'a', label: 'Compact' }, { id: 'b', label: 'Tall', description: 'More room' }];

describe('answering an extension', () => {
  test.each<[string, Partial<PiExtensionDialogPayload>, Array<string | [string, string]>, object | undefined]>([
    // Keys go to the dialog; 'click X' presses a control; [label, text] types.
    ['Enter takes the highlighted option', { options: ['Fast', 'Deep'] }, ['ArrowDown', 'Enter'], { value: 'Deep' }],
    ['so does Space, and the highlight wraps', { options: ['Fast', 'Deep', 'Slow'] }, ['ArrowUp', ' '], { value: 'Slow' }],
    ['Home and End', { options: ['Fast', 'Deep', 'Slow'] }, ['ArrowDown', 'Home', 'End', 'Enter'], { value: 'Slow' }],
    ['a number key picks at once', { options: ['Fast', 'Deep'] }, ['2'], { value: 'Deep' }],
    ['but not one past the end, nor any other key', { options: ['Fast', 'Deep'] }, ['3', '0', 'a', 'F1'], undefined],
    ['a click', { options: ['Fast', 'Deep'] }, ['click Deep'], { value: 'Deep' }],
    ['Escape cancels', { options: ['Fast'] }, ['Escape'], { cancelled: true }],
    ['a yes by key', { method: 'confirm' }, ['y'], { confirmed: true }],
    ['a no by key', { method: 'confirm' }, ['N'], { confirmed: false, cancelled: true }],
    ['a no by click', { method: 'confirm' }, ['click No (N)'], { confirmed: false, cancelled: true }],
    ['a choice, by its id', { method: 'choose', choices }, ['2'], { value: 'b' }],
    ['a choice with a note', { method: 'choose', choices, allowNote: true }, [['Note to send with your choice', ' looks best '], 'click Tall'], { value: 'b', note: 'looks best' }],
    ['a line of text', { method: 'input' }, [['Mode?', 'main'], 'click Submit'], { value: 'main' }],
    ['no empty line', { method: 'input' }, ['click Submit'], undefined],
    ['a cancelled line', { method: 'input' }, [['Mode?', 'main'], 'click Cancel'], { cancelled: true }],
    ['an edited text', { method: 'editor', prefill: 'draft' }, ['click Submit'], { value: 'draft' }],
    ['a form', { method: 'form', fields: [number, { id: 'c', label: 'Fast', type: 'checkbox' }, { id: 's', label: 'Size', type: 'select', options: ['S', 'L'] }] },
      ['click Submit'], { values: { n: '4', c: 'false', s: 'S' } }],
    ['a form with a number out of range', { method: 'form', fields: [{ ...number, initial: '11' }] }, ['click Submit'], undefined],
    ['a form with a required field left empty', { method: 'form', fields: [{ id: 't', label: 'Name', type: 'text', required: true }] }, ['click Submit'], undefined],
  ])('%s', async (_name, request, steps, answer) => {
    await ask(request);
    for (const step of steps) {
      if (typeof step !== 'string') await page.type(step[0], step[1]);
      else if (step.startsWith('click ')) await page.click(step.slice(6));
      else await page.press(dialog()!, step);
    }
    await settle();
    expect(answers()).toEqual(answer ? [{ r1: answer }] : []);
    // An answered request leaves; an unanswered one waits.
    expect(Boolean(dialog())).toBe(!answer);
    if (request.method === 'form' && !answer) expect(page.text()).toMatch(/Enter valid numbers|Fill in all required fields/);
  });

  test('typing a note does not pick a choice', async () => {
    await ask({ method: 'choose', choices, allowNote: true });
    await page.press('Note to send with your choice', '1');
    expect(answers()).toEqual([]);
  });

  test('a second press while the first is on its way does nothing', async () => {
    await ask({ options: ['Fast', 'Deep'] });
    const held = pi.hold('respondToExtensionDialog');
    await page.press(dialog()!, '1');
    await page.press(dialog()!, '2');
    await settle(held.release);
    expect(answers()).toEqual([{ r1: { value: 'Fast' } }]);
  });

  test('a failed answer can be given again; one another device gave counts as done', async () => {
    await ask({ options: ['Fast'] });
    pi.fail('respondToExtensionDialog', new Error('offline'), true);
    await page.press(dialog()!, '1');
    await settle();
    expect(page.select('[role=alert]').map((alert) => alert.textContent)).toHaveLength(1);
    pi.fail('respondToExtensionDialog', new PiRequestError('EXTENSION_DIALOG_NOT_PENDING', 'answered', 409));
    await page.press(dialog()!, '1');
    await settle();
    expect(dialog()).toBeUndefined();
  });

  test('requests queue, and each starts at its first option', async () => {
    await ask({ options: ['Fast', 'Deep'] });
    await ask({ requestId: 'r2', title: 'Colour?', options: ['Red', 'Blue'] });
    expect(page.text()).toContain('1 of 2');
    await page.press(dialog()!, 'ArrowDown');
    expect(highlighted()).toEqual(['Deep']);
    await page.press(dialog()!, 'Enter');
    await settle();
    expect(dialog()!.getAttribute('aria-label')).toBe('Colour?');
    expect(highlighted()).toEqual(['Red']);
  });

  test('a second line of text starts empty, with the keys already on it', async () => {
    await ask({ method: 'input', title: 'Branch?' });
    await ask({ requestId: 'r2', method: 'input', title: 'Tag?' });
    await page.type('Branch?', 'main');
    await page.click('Submit');
    await settle(20);
    expect(page.find('Tag?').value).toBe('');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Tag?');
  });

  test('a request does not take the keys from someone who is writing, nor shortcuts of the browser', async () => {
    const draft = document.body.appendChild(document.createElement('textarea'));
    draft.value = 'half a thought';
    draft.focus();
    await ask({ method: 'input', title: 'Branch?' });
    expect(document.activeElement === draft).toBe(true);
    draft.remove();
    await ask({ requestId: 'r2', options: ['Fast'] });
    await page.press('Branch?', 'Escape');
    await settle();
    await page.press(dialog()!, '1', { ctrlKey: true });
    expect(answers()).toEqual([{ r1: { cancelled: true } }]);
  });

  test('a request with a time limit counts down', async () => {
    await ask({ options: ['Fast'], timeoutMs: 5_000 });
    expect(page.text()).toContain('5s');
    await act(() => pass(2_000));
    expect(page.text()).toContain('3s');
  });
});

describe('reading a request', () => {
  test.each([
    ['one line is the question', 'Name the branch', 'Name the branch', 'Extension', 'Name the branch', 1],
    ['the first of several lines is the heading, and nothing of the rest is lost',
      '\n\x1b[1mPermission Required\x1b[0m\r\n\r\n  git log --oneline && rm -rf build\n\n  and more\n\x1b[0m\n',
      'Permission Required', 'Permission Required', '  git log --oneline && rm -rf build\n\n  and more', 2],
    ['an empty title', '\n  \n', 'Extension', 'Extension', '', 1],
  ])('%s', async (_name, title, name, heading, body, descriptions) => {
    await ask({ title, options: ['Allow'], message: 'It cannot be undone.' });
    expect(dialog()!.getAttribute('aria-label')).toBe(name);
    expect(page.select('[role=listbox]')[0]!.getAttribute('aria-label')).toBe(name);
    expect(page.select('[aria-expanded=true]')[0]!.textContent).toBe(heading);
    const described = dialog()!.getAttribute('aria-describedby')!.split(' ').map((id) => wholePage.select(`[id="${id}"]`)[0]!.textContent);
    expect(described).toHaveLength(descriptions);
    expect(described.at(-1)).toBe('It cannot be undone.');
    if (body) expect(page.text()).toContain(body);
  });

  test('a folded request says what it is about and takes no keys but Escape', async () => {
    await ask({ title: 'Permission Required\n\x1b[33m  git log\x1b[0m\nsecond', options: ['Allow'] });
    await page.click(page.select('[aria-expanded=true]')[0]!);
    expect(page.select('[aria-expanded=false]')[0]!.textContent).toBe('Permission Required·git log');
    await page.press(dialog()!, '1');
    expect(answers()).toEqual([]);
    await page.press(dialog()!, 'Escape');
    expect(answers()).toEqual([{ r1: { cancelled: true } }]);
  });
});

test('other sessions that need input are listed under each other, three at most, and open from there', async () => {
  const names = ['Alpha', 'Beta', 'Gamma', 'Delta'];
  const waiting = (count: number, kind: string, since: number) => ({ inputState: { pending: { count, kind, since }, sequence: 1 } });
  names.forEach((title, index) => pi.add(`o${index}`, {
    title, directory: '/other', row: waiting(index ? 1 : 2, index ? 'input' : 'approval', 100 + index),
  }));
  pi.sessions.get('s1')!.row = waiting(1, 'input', 50);
  for (const directory of ['/other', '/repo/sandboxed']) await settle(() => getPiSessionStore().refreshDirectoryCatalog(directory));
  expect(dialog()).toBeUndefined();
  expect(page.select('[role=region] li').map((row) => row.textContent)).toEqual(['Alpha2 requestsOpen', 'BetaOpen', 'GammaOpen']);
  expect(page.has('Needs approval (2 requests)')).toBe(true);
  expect(page.text()).toContain('+1 more');
  await page.click('Open Gamma');
  expect(useSessionUIStore.getState().currentSessionId).toBe('o2');
});

test('renders and answers a blocking form dialog from an active new-session draft with its folder', async () => {
  await page.unmount();
  useSessionUIStore.setState({
    currentSessionId: null,
    newSessionDraft: { ...initial.newSessionDraft, open: true, id: 'draft-1', directoryOverride: '/repo/sandboxed' },
  });
  useDraftRuntimeStore.setState({
    entry: {
      draftId: 'draft-1',
      runtimeKey: getRuntimeKey(),
      directory: '/repo/sandboxed',
      status: 'ready',
      sessionId: 'pi-draft-1',
      controls: [],
      dialogs: [{
        requestId: 'r-draft',
        method: 'form',
        title: 'Live Reviewer Settings',
        fields: [
          { id: 'enabled', label: 'Enable live review', type: 'checkbox', initial: 'true' },
          { id: 'reviewerModel', label: 'Reviewer model', type: 'text', required: true, initial: 'provider-b/reviewer' },
        ],
      }],
      model: null,
      thinking: null,
    },
    picks: null,
  });

  page = await mount(<ExtensionPromptDock sessionId={null} />);
  expect(dialog()?.getAttribute('aria-label')).toBe('Live Reviewer Settings');
  await page.click('Submit');
  await settle();
  const sent = (pi.inputs.get('respondToExtensionDialog') ?? []).map(([input]) => input);
  expect(sent).toEqual([{
    requestId: 'r-draft',
    sessionId: 'pi-draft-1',
    directory: '/repo/sandboxed',
    values: { enabled: 'true', reviewerModel: 'provider-b/reviewer' },
  }]);
  expect(useDraftRuntimeStore.getState().entry?.dialogs).toEqual([]);
  expect(dialog()).toBeUndefined();
});
