import { event, id, open, page, pi, said, says, settle, tool, turn, type Fields } from './__tests__/chat-page';
import { beforeEach, describe, expect, test } from 'bun:test';
import type { FakeMessage } from '@/sync/__tests__/fake-pi';
import { PiRequestError } from '@/lib/pi/client';
import { setMobileConnectionUncertain } from '@/apps/mobile/mobileRecoveryStatus';

const patchOf = (path: string, line = 4) => `--- a/${path}\n+++ b/${path}\n@@ -${line} +${line} @@\n-old\n+new`;
const activity = () => page.select('[data-turn-activity-toggle=true]')[0]!;
/** The rows under a turn's line, once it is open. */
const rows = () => page.select('[data-turn-activity-panel=true]').map((panel) => panel.textContent).join('');

describe('a finished turn', () => {
  test('says how long it took and what its tools did, and opens to show them', async () => {
    const skill = { input: { path: '/skills/review/SKILL.md' }, metadata: { pichamber: { skill: { name: 'code-review' } } } };
    await open(turn([
      { type: 'thinking', text: 'Where is it?' },
      says('Looking now.'),
      tool('read', skill),
      tool('bash', { input: { command: 'npm test' }, state: 'error', error: 'exit 1' }),
      says('Dev server ready at http://127.0.0.1:3000/preview'),
    ]));
    const line = 'Worked for 47.0s · 1 file read · 1 command · 1 error';
    expect(activity().textContent).toBe(line);
    expect(activity().getAttribute('aria-expanded')).toBe('false');
    // The working is only in the rail, never in the answer.
    expect(page.text()).not.toMatch(/Where is it|Looking now|npm test/);
    expect(page.has('Open preview')).toBe(true);

    await page.click(activity());
    expect(activity().getAttribute('aria-expanded')).toBe('true');
    expect(rows()).toBe('ThinkingWhere is it?Looking now.Skillcode-review1.0sShell commandnpm test1.0s');
    await page.click(activity());
    expect(activity().getAttribute('aria-expanded')).toBe('false');
  });

  test('without tools is only its time', async () => {
    await open(turn([says('Hello')]));
    expect(said()).toEqual(['Fix it', 'Worked for 47.0s', 'Hello']);
    expect(page.select('[data-turn-activity-toggle=true]')).toEqual([]);
  });

  test('that failed says why, and keeps what was written with the work', async () => {
    await open(turn([says('Half an')], { error: { code: 'overloaded', message: 'Too busy' } }));
    expect(said()).toEqual(['Fix it', 'Worked for 47.0s', 'Failed to send message with error:\n`Too busy`']);
    await page.click(activity());
    expect(rows()).toBe('Half an');
  });

  test('of many tools shows the newest forty until asked for the rest', async () => {
    await open(turn([...Array.from({ length: 41 }, (_, index) => tool('grep', { input: { pattern: `p${index}` } })), says('Done')]));
    await page.click(activity());
    const count = () => rows().split('Search files').length - 1;
    expect(count()).toBe(40);
    await page.click('Load earlier activity');
    expect([count(), page.has('Load earlier activity')]).toEqual([41, false]);
  });
});

const json = '{"issues":[{"identifier":"OPE-1","name":"Example"}]}';
const changed = (path: string, line?: number) => ({ filePath: `/repo/${path}`, relativePath: path, patch: patchOf(path, line), additions: 1, deletions: 1, type: 'update' });
const subtask = 'All good\n<task_metadata>{"sessionID":"child-1","calls":[{"id":"t1","tool":"read","title":"a.ts"}]}</task_metadata>';
const todos = JSON.stringify([
  { id: '1', content: 'Ship it', status: 'pending' }, { id: '2', content: { TODO: 'x' }, status: 'pending' }, { id: '3', content: 'Bad', status: {} },
]);

test.each<[string, string, Fields, closed: string, open: string | null]>([
  ['a command: its output as a terminal leaves it', 'bash', { input: { command: 'ls' }, output: '\x1b[32mGet 10%\r\x1b[2KGet 90%\x1b[0m' }, 'Shell commandls1.0s', 'lsGet 90%'],
  ['a failed command', 'bash', { input: { command: 'ls' }, output: 'x', state: 'error', error: 'exit 1' }, 'Shell commandls1.0s', 'lsxError:exit 1'],
  ['a read opens the file instead', 'read', { input: { path: '/repo/src/a.ts' }, output: 'text' }, 'Read filesrc/a.ts1.0s', null],
  ['an ordinary read of a skill file', 'read', { input: { path: '/repo/SKILL.md' } }, 'Read fileSKILL.md1.0s', null],
  ['a search', 'grep', { input: { pattern: 'foo' }, output: 'a.ts:1: foo' }, 'Search files1.0s', 'Pattern: fooa.ts:1: foo'],
  ['a new file', 'write', { input: { path: '/repo/n.ts', content: 'one\ntwo' }, output: 'ok' }, 'Write filen.ts+21.0s', '--- /dev/null\n+++ b/repo/n.ts\n@@ -0,0 +1,2 @@\n+one\n+two'],
  ['an edit', 'edit', { input: { path: '/repo/src/a.ts' }, metadata: { patch: patchOf('src/a.ts') } }, 'Edit filesrc/a.ts+1/-11.0s', `src/a.ts${patchOf('src/a.ts')}`],
  ['a patch of two files', 'apply_patch', { metadata: { files: [changed('src/a.ts'), changed('src/b.ts')] } }, 'Apply patcha.ts+1/-1b.ts+1/-11.0s', `src/a.ts${patchOf('src/a.ts')}src/b.ts${patchOf('src/b.ts')}`],
  ['a to-do list, without entries that are not text', 'todowrite', { output: todos }, 'Update todo list1.0s', 'Total: 1Pending: 1PendingShip it'],
  ['a sub-agent', 'task', { input: { description: 'Look around', subagent_type: 'scout' }, output: subtask }, 'Agent taskLook around1.0sRead filea.tsOpen Scout subtaskOutput', ''],
  ['another tool: its JSON as a summary', 'linear_list_issues', { input: { limit: 1 }, output: json }, 'Linear list issues1.0s', 'Limit: 1Issues (1)OPE-1 · Example'],
  ['another tool that failed', 'my_tool', { state: 'error', error: 'It broke' }, 'My tool1.0s', 'Error:It broke'],
  ['lines an extension draws', 'crew', { render: { call: ['\x1b[1mTask\x1b[0m'], result: ['short'], resultExpanded: ['long', 'form'] } }, 'Crew1.0s', 'Tasklongform'],
  ['lines an extension draws, while it has no long form', 'crew', { render: { call: ['Task'], result: ['step 2/5'] } }, 'Crew1.0s', 'Taskstep 2/5'],
])('the row of %s', async (_, name, fields, closed, opened) => {
  await open(turn([tool(name, fields), says('Done')]));
  await page.click(activity());
  expect(rows()).toBe(closed);
  const [row] = page.select('[data-turn-activity-panel=true] [role=button]');
  expect(row === undefined).toBe(opened === null);
  if (!row) return;
  await page.click(row);
  await settle(20);
  expect(rows()).toBe(closed + opened);
  await page.click(row);
  await settle(250);
  expect(rows()).toBe(closed);
});

test('JSON can be read as a summary, a tree, or the text itself', async () => {
  await open(turn([tool('lookup', { output: json }), says('Done')]));
  await page.click(activity());
  await page.click(page.select('[data-turn-activity-panel=true] [role=button]')[0]!);
  await settle(20);
  await page.click('Show formatted JSON');
  expect(rows()).toContain('[{2 items}]');
  await page.click('Show raw JSON');
  expect(rows()).toContain(json);
});

describe('beside the replies', () => {
  const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n');
  const row = (customType: string, fields: Fields): FakeMessage => ({ id: id('x'), role: 'extension', text: '', createdAt: 1_000, customType, ...fields });
  const block = (component: string, props: Fields, more: Fields = {}) => ({ data: { component, props, ...more } });
  const drawn = { details: { tools: 3 }, text: 'As sent', render: { message: ['3 tools'], messageExpanded: ['3 tools', 'a.ts'] } };
  const shell = (details: Fields) => ({ details: { command: 'cat x', output: '<b>x</b>', exitCode: 0, ...details } });

  test.each<[string, string, Fields, shown: string[], press?: string, then?: string[]]>([
    ['a note with its details', 'my.ext', { text: 'Status', details: { count: 3 } }, ['Extension', 'my.ext', 'Status'], 'Show my.ext details', ['Extension', 'my.ext', 'Count', '3', 'Status']],
    ['a note without details', 'my.ext', { text: 'Status' }, ['Extension', 'my.ext', 'Status']],
    ['a note the extension draws, in full', 'my.ext', drawn, ['Extension', 'my.ext', 'Show more', 'Raw', '3 tools'], 'Show more', ['Extension', 'my.ext', 'Show less', 'Raw', '3 tools', 'a.ts']],
    ['a note the extension draws, as it was sent', 'my.ext', drawn, ['Extension', 'my.ext', 'Show more', 'Raw', '3 tools'], 'Raw message', ['Extension', 'my.ext', 'Show more', 'Raw', '3 tools', 'As sent', 'Tools', '3']],
    ['a drawing with no lines falls back to the text', 'my.ext', { text: 'Plain', render: { message: [] } }, ['Extension', 'my.ext', 'Plain']],
    ['a block, over any drawn lines', 'pichamber.ui', { ...block('progress', { label: 'Indexing', value: 40, max: 200 }), render: { message: ['40/200'] } }, ['Indexing', '20%']],
    ['a block with a title and an action', 'pichamber.ui', block('kv', { rows: [{ label: 'Files', value: '12' }] }, { title: 'Explore', actions: [{ label: 'Reindex', command: 'reindex' }] }), ['Explore', 'Reindex', 'Files', '12']],
    ['a card of blocks', 'pichamber.card', { data: { title: 'Parallel', blocks: [{ component: 'items', props: { items: [{ id: 'a', title: 'scout', number: 1, status: { state: 'done' } }] } }] } }, ['Parallel', '1', 'scout', 'Done']],
    ['a block this version does not know', 'pichamber.ui', { text: 'Chart of runs', ...block('chart', {}) }, ['Extension', 'pichamber.ui', 'Chart of runs']],
    ['a shell command, its output as plain text', 'pichamber.bash', shell({}), ['Shell', 'cat x', '<b>x</b>']],
    ['a shell command that failed', 'pichamber.bash', shell({ exitCode: 2, excludeFromContext: true }), ['Shell', 'cat x', 'Exit code 2', '· Not sent to the model', '<b>x</b>']],
    ['a shell command that was stopped', 'pichamber.bash', shell({ exitCode: undefined, cancelled: true }), ['Shell', 'cat x', 'Cancelled', '<b>x</b>']],
    ['a shell command with too much output, without the path on the server', 'pichamber.bash', shell({ truncated: true, fullOutputPath: '/tmp/pi.log' }), ['Shell', 'cat x', 'Output truncated', 'Earlier output was discarded. Only the last 50 KB is kept.', '<b>x</b>']],
  ])('%s', async (_, customType, fields, shown, ...[press, then]) => {
    await open([row(customType, fields)]);
    expect(said()).toEqual(shown);
    if (!press) return;
    await page.click(press);
    expect(said()).toEqual(then!);
  });

  test('a shell command is followed until the reply it waits for has ended', async () => {
    await open([]);
    const bash = (fields: Fields) => event('session.bash', { bash: { id: 'b1', command: 'npm test', startedAt: 1_000, output: 'PASS 3', ...fields } });
    await bash({ phase: 'running' });
    expect(said()).toEqual(['Shell', 'npm test', 'Running', 'Stop', 'PASS 3']);
    expect(page.has('Stop the shell command')).toBe(true);
    await bash({ phase: 'completed', exitCode: 0 });
    expect(said()).toContain('Added to the conversation when the current response ends.');
    expect(page.has('Stop the shell command')).toBe(false);
    await bash({ phase: 'failed', error: 'An extension failed.' });
    expect(said()).toEqual(['Shell', 'npm test', 'Failed', 'PASS 3', 'An extension failed.']);
  });

  test.each<[string, Fields, string[]]>([
    ['a notice', { message: 'Indexed\n\n12 files', level: 'info' }, ['Notice', 'Extension', 'Indexed', '12 files']],
    ['a warning', { message: 'Slow', level: 'warning' }, ['Warning', 'Extension', 'Slow']],
    ['an error', { message: 'Broke', level: 'error' }, ['Error', 'Extension', 'Broke']],
    ['a blank notice', { message: '  ', level: 'info' }, ['Notice', 'Extension', 'Extension notification']],
  ])('%s', async (_, notice, shown) => {
    await open([]);
    await event('extension.notify', notice);
    await settle(5);
    expect(said().flatMap((line) => line.split('\n')).filter(Boolean)).toEqual(shown);
  });

  test('a long notice shows twelve lines until asked for the rest', async () => {
    await open([]);
    await event('extension.notify', { message: lines(20), level: 'info' });
    await settle(5);
    expect(page.text()).toContain('line 12');
    expect(page.text()).not.toContain('line 13');
    await page.click('Show more');
    expect(page.text()).toContain('line 20');
  });
});

describe('your own message', () => {
  const file = { type: 'attachment', attachment: { id: 'f1', name: 'notes.zip', mime: 'application/zip', size: 3 } };
  const own = (...parts: Fields[]) => open([{ id: id('u'), role: 'user', text: '', createdAt: 1_000, parts }]);

  test('shows its files under it, and markup as it was typed', async () => {
    await own(says('Look at <b>this</b>'), file);
    expect(said()[0]).toBe('Look at &lt;b&gt;this&lt;/b&gt;');
    await page.click('View 1 attachment');
    expect(page.text()).toContain('notes.zip');
  });

  test('can be only a file', async () => {
    await own(file);
    expect(page.has('View 1 attachment')).toBe(true);
    expect(page.select('article')).toEqual([]);
  });
});

describe('when a session cannot be shown', () => {
  test.each([
    ['SESSION_IN_USE', 'Session is open elsewhere'],
    ['SANDBOX_UNAVAILABLE', 'Sandbox unavailable'],
    ['SESSION_JSONL_UNREADABLE', 'Session file could not be read'],
    ['SESSION_NOT_FOUND', 'Session could not be loaded'],
  ] as const)('%s says so, and can be tried again', async (code, title) => {
    pi.fail('getSession:s1', new PiRequestError(code));
    await open(turn([says('Hello')]));
    expect(page.text()).toContain(title);
    pi.recover('getSession:s1');
    await page.click('Try again');
    await settle(20);
    expect(said()).toContain('Hello');
  });
});

describe('while Pi works', () => {
  const reply = (messageId: string, parentId = 'u7') => event('assistant.message.start', { messageId, role: 'assistant', parentId, startedAt: Date.now() });
  const write = (messageId: string, delta: string) => event('assistant.message.delta', { messageId, contentIndex: 0, delta });
  const run = (toolCallId: string, messageId: string, phase = 'start', fields: Fields = {}) =>
    event(`session.tool.${phase}`, { toolCallId, partId: toolCallId, messageId, name: 'bash', state: 'running', input: { command: toolCallId }, startedAt: Date.now(), ...fields });
  const isOpen = () => activity().getAttribute('aria-expanded');
  beforeEach(async () => {
    await open([]);
    await event('session.lifecycle', { state: 'busy' });
    await event('assistant.message.start', { messageId: 'u7', role: 'user', text: 'More', startedAt: Date.now() });
    await reply('a7');
  });

  test('the activity is open until the answer starts, and again when more work follows', async () => {
    await run('ls', 'a7');
    expect(isOpen()).toBe('true');
    expect(page.text()).toMatch(/^More.*Shell commandls/);
    expect(page.text()).not.toContain('Worked for');
    await run('ls', 'a7', 'end', { state: 'completed', output: 'ok', endedAt: Date.now() });
    await reply('a8');
    await write('a8', 'Almost');
    expect(isOpen()).toBe('false');
    await page.click(activity());
    expect(isOpen()).toBe('true');
    await write('a8', ' there');
    expect(isOpen()).toBe('true');
    await run('pwd', 'a8');
    expect(isOpen()).toBe('true');
  });

  test('a message sent meanwhile ends the turn as steered', async () => {
    await write('a7', 'On it');
    await event('assistant.message.start', { messageId: 'u8', role: 'user', text: 'Wait', startedAt: Date.now() + 15_000 });
    expect(page.text()).toMatch(/Worked for 15\.\ds · Steered/);
  });

  test('a lost connection is said, without a time that would claim it ended', async () => {
    await run('ls', 'a7');
    await settle(() => setMobileConnectionUncertain(true));
    expect(activity().textContent).toBe('Reconnecting · last seen working');
    expect(rows()).toContain('Shell commandls');
    await settle(() => setMobileConnectionUncertain(false));
    expect(page.text()).not.toContain('Reconnecting');
  });

  test('a notice stays between the tool rounds it arrived between', async () => {
    await run('ls', 'a7');
    await run('ls', 'a7', 'end', { state: 'completed', endedAt: Date.now() });
    await event('extension.notify', { message: 'Mode balance', level: 'warning' });
    await settle(5);
    await reply('a8');
    await run('pwd', 'a8');
    expect(rows()).toMatch(/ls.*Warning.*Mode balance.*pwd/);
  });

  test('it says why when it is not writing', async () => {
    await event('session.lifecycle', { state: 'retry', attempt: 2, message: 'Overloaded' });
    expect(page.text()).toMatch(/Retrying after an error:\s*`Overloaded`/);
    // The next attempt has to write something first.
    await reply('a8');
    expect(page.text()).toContain('Overloaded');
    await write('a8', 'Here');
    expect(page.text()).not.toContain('Overloaded');
    await event('session.compaction', { phase: 'running', reason: 'threshold', startedAt: Date.now() });
    expect(page.text()).toContain('Context is nearly full. Compacting automatically...');
  });
});
