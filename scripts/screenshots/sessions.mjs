// The seeded Pi sessions, in Pi's JSONL format.
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { encodePiSessionCwd } from '../../packages/web/server/lib/pi/session-daemon/session-jsonl.js';
import {
  BOARD, CHOICES, CHOICES_PROMPT, CREW_RUNS, EXTRA_FOLDER_FILE, INSIDE_LINK, OUTSIDE_LINK, SESSIONS, SHELF, readFixture,
} from './demo-data.mjs';

/** Writes `entries` (`{ type, id, at, ... }`) as one chain. `cutOff` is added as an unfinished last line. */
const writeSessionFile = async (home, cwd, id, start, entries, { modifiedAt, cutOff = '' } = {}) => {
  const directory = join(home, '.pi', 'agent', 'sessions', encodePiSessionCwd(cwd));
  await mkdir(directory, { recursive: true });
  const timestamp = new Date(start).toISOString();
  const lines = [
    { type: 'session', version: 3, id, timestamp, cwd },
    ...entries.map(({ type, id: entryId, at, ...entry }, index) => (
      { type, id: entryId, parentId: entries[index - 1]?.id ?? null, timestamp: new Date(at).toISOString(), ...entry }
    )),
  ];
  const file = join(directory, `${timestamp.replace(/[:.]/g, '-')}_${id}.jsonl`);
  // JSON.stringify leaves U+2028 raw, which the separator session relies on.
  await writeFile(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n${cutOff}`);
  // The session list dates a session by its file's modification time.
  if (modifiedAt) await utimes(file, new Date(modifiedAt), new Date(modifiedAt));
};

/** One entry per message, a second apart. */
const messageEntries = (prefix, start, messages) => messages.map((message, index) => {
  const at = start + (index + 1) * 1000;
  return { type: 'message', id: `${prefix}${String(index).padStart(4, '0')}`, at, message: { ...message, timestamp: at } };
});

const user = (content) => ({ role: 'user', content });

const assistant = (content, input = 2400, output = 160) => ({
  role: 'assistant',
  content,
  api: 'anthropic-messages',
  provider: 'demo',
  model: 'demo-model',
  usage: {
    input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop',
});
const text = (value) => ({ type: 'text', text: value });
const toolCall = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const toolResult = (toolCallId, toolName, output, details, isError = false) => (
  { role: 'toolResult', toolCallId, toolName, content: [text(output)], details, isError }
);

const bash = (command, output, extra = {}) => (
  { role: 'bashExecution', command, output, exitCode: 0, cancelled: false, truncated: false, ...extra }
);

/** A prompt, its reply, and shell commands the user then ran with `!cmd`. Left undated, so it lists as just used. */
const writeDemoSession = async (home, repo) => {
  const start = Date.parse('2026-11-01T10:00:00.000Z');
  await writeSessionFile(home, repo, SESSIONS.demo.id, start, messageEntries('demo', start, [
    user('Why does the settings test fail?'),
    assistant([text(`The test expects the old value: the ${SESSIONS.demo.reply} in settings.ts. Update the expectation or revert the default.`)], 1200, 80),
    bash('git status --short', 'M  billing.ts\nMM settings.ts\nA  retry.ts\n'),
    bash('node --test settings.test.js', `✖ loadSettings returns the defaults (1.2ms)
  AssertionError: expected autosave to be false
    at settings.test.js:8:10

ℹ tests 3
ℹ pass 2
ℹ fail 1
`, { exitCode: 1 }),
    bash('cat notes/scratch.md', 'Check the autosave default before the release.\n', { excludeFromContext: true }),
    bash('git log --stat', ` settings.ts | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)

commit 4f2a9c1
Author: Demo <demo@example.com>

    initial

 billing.ts  | 12 ++++++++++++
 settings.ts |  9 +++++++++
 2 files changed, 21 insertions(+)
`, { truncated: true, fullOutputPath: '/tmp/pi-bash-demo.log' }),
  ]));
};

const visualsMessages = () => {
  const page = { title: 'Test runs this week', html: readFixture('test-runs.html') };
  return [
    user('Chart this week\'s test runs.'),
    assistant([toolCall('call_visual_1', 'render_html', page)]),
    toolResult('call_visual_1', 'render_html', `Rendered "${page.title}".`, page),
    assistant([text(`${SESSIONS.visuals.reply} Most of the early failures were the settings test, fixed on Thursday.`)]),
  ];
};

const choicesMessages = () => {
  const note = 'Keep the yearly toggle from A.';
  // The tool records its options lettered in order.
  const options = CHOICES.options.map((option, index) => ({ id: 'abc'[index], ...option }));
  return [
    user(CHOICES_PROMPT),
    assistant([toolCall('call_choices_1', 'render_choices', CHOICES)]),
    toolResult('call_choices_1', 'render_choices', `The user chose B: "Split". Their note: "${note}"`, { ...CHOICES, options, answer: { id: 'b', note } }),
    assistant([text(`${SESSIONS.choices.reply} I will carry the yearly toggle over from the centered one.`)]),
  ];
};

const agentsMessages = () => {
  const chain = [
    { agent: 'scout', task: 'Find the code the billing change touches and how it is tested.' },
    { agent: 'reviewer', task: 'Review the billing change using this context: {previous}' },
  ];
  const run = (step, agent, model, task, { turns, input, output }, activity, answer) => ({
    agent, agentSource: 'bundled', task, step, status: 'done', model, activity, output: answer,
    usage: { input, output, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: input, turns },
  });
  const used = (name, line) => ({ kind: 'tool', name, text: line });
  const said = (line) => ({ kind: 'text', text: line });
  // Each run names its provider so its card shows that provider's logo.
  const results = [
    run(1, 'scout', 'openai/gpt-5-mini', chain[0].task, { turns: 3, input: 8200, output: 410 }, [
      used('bash', '$ git diff --stat main'),
      used('read', 'read billing.ts'),
      used('grep', 'grep /formatAmount/ in src'),
      said('billing.ts adds paidAt and formats amounts with Intl.NumberFormat. src/index.ts re-exports both helpers; no test covers formatAmount.'),
    ], 'billing.ts adds `paidAt` and formats amounts with `Intl.NumberFormat`. `src/index.ts` re-exports both helpers. No test covers `formatAmount`.'),
    run(2, 'reviewer', 'anthropic/claude-sonnet-4-5', 'Review the billing change using the scout\'s findings.', { turns: 2, input: 6100, output: 380 }, [
      used('read', 'read billing.ts'),
      used('read', 'read src/index.ts'),
      said('One blocking issue and one suggestion.'),
    ], `**Blocking:** \`formatAmount\` now returns \`$1,234.00\` where callers expected \`$1234\`. Check the invoice email template before merging.

**Suggestion:** add a test for \`formatAmount\` with a zero and a negative amount.`),
  ];
  return [
    user('Review the billing change before I merge it.'),
    assistant([toolCall('call_agents_1', 'subagent', { chain })]),
    toolResult('call_agents_1', 'subagent', results[1].output, { mode: 'chain', agentScope: 'user', results }),
    assistant([text(`${SESSIONS.agents.reply} \`formatAmount\` changed its output format, which the invoice email depends on.`)]),
  ];
};

const crewMessages = () => {
  const meta = '3 agents, 1 failed';
  const items = CREW_RUNS.map((run, index) => ({
    id: run.id,
    title: run.agent,
    number: index + 1,
    icon: { provider: run.model.split('/')[0] },
    description: run.task,
    meta: run.time,
    status: { state: run.status },
    ...(run.step ? { step: run.step } : {}),
  }));
  const view = { title: 'Crew', meta, blocks: [{ component: 'items', props: { layout: 'cards', items } }] };
  return [
    user('Have the crew check the billing change.'),
    assistant([toolCall('call_crew_1', 'crew', { task: 'Check the billing change.' })]),
    toolResult('call_crew_1', 'crew', meta, { runs: CREW_RUNS, pichamber: { view, open: { panel: 'crew' } } }),
    assistant([text(`${SESSIONS.crew.reply} \`charge()\` throws on a zero total before the invoice is marked paid.`)]),
  ];
};

const boardMessages = () => {
  const view = { title: `Release ${BOARD.release}`, meta: '2 of 7 failing', html: readFixture('release-board.html'), data: BOARD };
  return [
    user('Is the release ready?'),
    assistant([toolCall('call_board_1', 'release_board', {})]),
    toolResult('call_board_1', 'release_board', '2 checks failing', { board: BOARD, pichamber: { view, open: { panel: 'board' } } }),
    assistant([text(`${SESSIONS.board.reply} \`charge()\` rejects a zero total, and the invoice email prints a dash for it.`)]),
  ];
};

/** A finished turn that read, searched, edited, and ran a failing then a passing command. */
const toolsMessages = () => {
  const call = (number, name, args) => toolCall(`call_tools_${number}`, name, args);
  const result = (number, name, ...rest) => toolResult(`call_tools_${number}`, name, ...rest);
  const edit = (number, path, oldText, newText) => [
    call(number, 'edit', { path, oldText, newText }),
    result(number, 'edit', `Edited ${path}`, { diff: `-${oldText}\n+${newText}` }),
  ];
  const [skipZero, skippedZero] = edit(4, 'billing.ts', '  await charge(invoice.customerId, total);', '  if (total > 0) await charge(invoice.customerId, total);');
  const [fixImport, fixedImport] = edit(6, 'billing.test.ts', "import { chargeAll } from './billing';", "import { chargeInvoices } from './billing';");
  const runTests = { command: 'node --test billing.test.ts' };
  return [
    user('Invoices with a zero total fail to charge. Find why and fix it.'),
    assistant([
      call(1, 'grep', { pattern: 'charge(', path: 'src' }),
      call(2, 'read', { path: 'billing.ts' }),
    ]),
    result(1, 'grep', 'billing.ts:12: export async function charge(customerId, cents) {'),
    result(2, 'read', 'export async function charge(customerId, cents) {\n  if (cents <= 0) throw new Error(\'amount must be positive\');\n}'),
    assistant([
      text('charge() throws on a zero amount, and the invoice job calls it for every invoice. I will skip the charge when the total is zero.'),
      call(3, 'read', { path: 'billing.test.ts' }),
      skipZero,
    ]),
    result(3, 'read', 'test(\'skips zero-amount invoices\', ...)'),
    skippedZero,
    assistant([call(5, 'bash', runTests)]),
    result(5, 'bash', 'billing.test.ts:\n✓ charges a positive invoice\n✗ skips zero-amount invoices\n  Error: amount must be positive\n\n1 pass\n1 fail\nExit code 1', undefined, true),
    assistant([
      text('The test still imports the old helper. Updating the import and running it again.'),
      fixImport,
      call(7, 'bash', runTests),
    ]),
    fixedImport,
    result(7, 'bash', 'billing.test.ts:\n✓ charges a positive invoice\n✓ skips zero-amount invoices\n\n2 pass\n0 fail'),
    assistant([text(`${SESSIONS.tools.reply} The test for a zero invoice passes.`)]),
  ];
};

/** The model file sits in HOME, so it exists but belongs to no project. */
const linksMessages = (home, repo) => {
  const link = (label, ...path) => `- [${label}](${pathToFileURL(join(...path)).href})`;
  return [
    user('Where did the exports go?'),
    assistant([text(`${SESSIONS.links.reply}\n\n${link(INSIDE_LINK, repo, 'public/favicon.svg')}\n${link(OUTSIDE_LINK, home, 'renders/bake.glb')}`)], 900, 60),
  ];
};

const extraFolderMessages = (home) => [
  user('What do the design notes say about the logo?'),
  assistant([toolCall('call_extra_1', 'read', { path: join(home, EXTRA_FOLDER_FILE.path), offset: 1, limit: 5 })]),
  toolResult('call_extra_1', 'read', EXTRA_FOLDER_FILE.content),
  assistant([text(`${SESSIONS.extraFolder.reply} The background stays transparent.`)], 900, 60),
];

const mathMessages = () => [
  user('What does the Pythagorean theorem say?'),
  assistant([text(`${SESSIONS.math.reply} \\(a\\) and \\(b\\) of a right triangle to its hypotenuse \\(c\\):

\\[a^2 + b^2 = c^2\\]

So for a 3-4-5 triangle, \\(3^2 + 4^2 = 9 + 16 = 25 = 5^2\\).`)], 700, 80),
];

/** A session for each feature a page shows, backdated so they list below the demo session. */
const writeFeatureSessions = async (home, repo, folderPath) => {
  const write = async (session, startedAt, messages, { cwd = repo, ...options } = {}) => {
    const start = Date.parse(startedAt);
    await writeSessionFile(home, cwd, session.id, start, messageEntries(session.id.slice(-4), start, messages), {
      modifiedAt: start + messages.length * 1000,
      ...options,
    });
  };
  await write(SESSIONS.visuals, '2026-10-20T09:00:00.000Z', visualsMessages());
  await write(SESSIONS.choices, '2026-10-20T09:30:00.000Z', choicesMessages());
  await write(SESSIONS.agents, '2026-10-20T10:00:00.000Z', agentsMessages());
  await write(SESSIONS.crew, '2026-10-20T10:30:00.000Z', crewMessages());
  await write(SESSIONS.board, '2026-10-20T10:45:00.000Z', boardMessages());
  await write(SESSIONS.tools, '2026-10-20T11:00:00.000Z', toolsMessages());
  await write(SESSIONS.links, '2026-10-19T16:00:00.000Z', linksMessages(home, repo));
  await write(SESSIONS.extraFolder, '2026-10-19T15:30:00.000Z', extraFolderMessages(home), { cwd: folderPath('night-shift') });
  await write(SESSIONS.math, '2026-10-19T15:00:00.000Z', mathMessages());
  // A raw U+2028, as text pasted from Mail carries it, and a transcript whose last entry is cut off (#309).
  await write(SESSIONS.separator, '2026-10-19T14:30:00.000Z', [
    user('What did the recruiter say?'),
    assistant([text(`${SESSIONS.separator.reply}\n\n> Best Regards,\u2028Recruitment Team`)], 700, 40),
  ]);
  await write(SESSIONS.damaged, '2026-10-19T14:00:00.000Z', [
    user('Summarize the outage notes.'),
    assistant([text('The outage came from an expired certificate.')], 700, 40),
  ], { cutOff: '{"type":"message","id":"cut' });
};

/** Short sessions timed relative to now. */
const writeShelfSessions = async (home, now, folderPath) => {
  for (const { id, folder, title, hoursAgo } of Object.values(SHELF)) {
    const at = Math.round(now - hoursAgo * 60 * 60 * 1000);
    await writeSessionFile(home, folderPath(folder), id, at, [
      { type: 'message', id: `${id.slice(-4)}0`, at, message: { ...user(title), timestamp: at } },
      { type: 'session_info', id: `${id.slice(-4)}1`, at, name: title },
    ], { modifiedAt: at });
  }
};

export const writeSessions = async ({ home, repo, now, folderPath }) => {
  await writeDemoSession(home, repo);
  await writeFeatureSessions(home, repo, folderPath);
  await writeShelfSessions(home, now, folderPath);
};
