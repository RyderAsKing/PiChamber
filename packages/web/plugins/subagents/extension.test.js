import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

import bundledExtension, { ACTIVITY_LIMIT, createSubagentsExtension } from './extension.js';

// A made-up `pi`, run as a real child process. `script.json` says what each
// task does; any other task answers "did <task>". It notes how it was called.
const FAKE_PI = `
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
const here = import.meta.dirname;
const args = process.argv.slice(2);
const task = args.at(-1).replace(/^Task: /, '');
const promptFile = args[args.indexOf('--append-system-prompt') + 1];
const script = JSON.parse(readFileSync(join(here, 'script.json'), 'utf8'))[task] ?? {};
if (script.hang) {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
for (const event of script.events ?? [{ text: 'did ' + task }]) {
  const { text, ...rest } = event;
  const content = text === undefined ? [{ type: 'toolCall', name: event.tool, arguments: event.args }] : [{ type: 'text', text }];
  const line = Buffer.from(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content, ...rest } }) + '\\n');
  // Cut inside the first character that takes several bytes.
  const cut = script.inTwoWrites ? line.findIndex((byte) => byte > 127) + 1 : line.length;
  process.stdout.write(line.subarray(0, cut));
  if (cut < line.length) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    process.stdout.write(line.subarray(cut));
  }
}
if (script.stderr) process.stderr.write(script.stderr);
appendFileSync(join(here, 'calls.jsonl'), JSON.stringify({
  pid: process.pid, cwd: process.cwd(), args, task,
  prompt: readFileSync(promptFile, 'utf8').trim(), promptFile, promptMode: statSync(promptFile).mode & 0o777,
}) + '\\n');
if (script.killed) process.kill(process.pid, 'SIGKILL');
process.exitCode = script.code ?? 0;
`;

const folders = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const fakePi = () => {
  const handlers = new Map();
  const pi = {
    tools: [],
    active: ['read', 'bash'],
    registerTool: (tool) => pi.tools.push(tool),
    on: (event, handler) => handlers.set(event, handler),
    getActiveTools: () => [...pi.active],
    setActiveTools: (names) => { pi.active = [...names]; },
    start: (ctx) => handlers.get('session_start')({ type: 'session_start', reason: 'startup' }, ctx),
  };
  return pi;
};

/** PiChamber's stored switch: on or off for the plugin, or for one session. */
const fakePlugin = (on) => {
  const sessions = {};
  const listeners = [];
  return {
    state: (_directory, sessionId) => ({ on: sessions[sessionId] ?? on }),
    onStateChange: (listener) => { listeners.push(listener); },
    set: (value, sessionId) => {
      if (sessionId) sessions[sessionId] = value;
      else on = value;
      listeners.forEach((listener) => listener());
    },
  };
};

const setup = async ({ script = {}, plugin, updateIntervalMs = 0 } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'pichamber-subagents-'));
  folders.push(root);
  const [bundled, user, project, temp] = ['bundled', 'user', 'project', 'temp'].map((name) => join(root, name));
  const projectAgents = join(project, '.pi', 'agents');
  // The session sits below the folder that holds the project's agents.
  const cwd = join(project, 'src');
  for (const folder of [bundled, user, projectAgents, cwd, temp]) await mkdir(folder, { recursive: true });
  const writeAgent = (folder, name, prompt, extra = '') => (
    writeFile(join(folder, `${name}.md`), `---\nname: ${name}\ndescription: ${name} agent\n${extra}---\n\n${prompt}\n`)
  );
  await writeAgent(bundled, 'scout', 'Bundled scout', 'tools: read, grep\n');
  await writeAgent(bundled, 'worker', 'Bundled worker');
  await writeAgent(user, 'worker', 'User worker', 'model: user/model\n');
  await writeAgent(projectAgents, 'local', 'Project prompt');
  await writeFile(join(bundled, 'broken.md'), 'no name here');
  await writeFile(join(user, 'half.md'), '---\nname: scout\n---\n\nNo description');
  await writeFile(join(root, 'pi.mjs'), FAKE_PI);
  await writeFile(join(root, 'script.json'), JSON.stringify(script));

  const pi = fakePi();
  createSubagentsExtension({
    invocation: (args) => ({ command: process.execPath, args: [join(root, 'pi.mjs'), ...args] }),
    bundledAgentsDir: bundled,
    userAgentsDir: user,
    tmpRoot: temp,
    updateIntervalMs,
    killDelayMs: 20,
  })(pi, plugin);
  const ctx = { cwd, sessionManager: { getSessionId: () => 's-1' } };
  pi.start(ctx);
  const updates = [];
  return {
    pi,
    ctx,
    updates,
    cwd,
    run: async (params, { signal, ...extra } = {}) => {
      const result = await pi.tools[0].execute('call-1', params, signal, (update) => updates.push(update), { ...ctx, ...extra });
      return { ...result, text: result.content[0].text, runs: result.details.results };
    },
    /** What each child was started with, in the order they started. */
    calls: () => {
      const names = readdirSync(root);
      return names.includes('calls.jsonl') ? readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [];
    },
    leftInTemp: () => readdirSync(temp),
  };
};

describe('runs', () => {
  test('a character that arrives in two reads stays whole', async () => {
    const { run } = await setup({ script: { greet: { inTwoWrites: true, events: [{ text: '你好' }] } } });
    expect((await run({ agent: 'scout', task: 'greet' })).text).toBe('你好');
  });

  test('a very long answer is cut to 50 KB between characters', async () => {
    const { run } = await setup({ script: { long: { events: [{ text: `x${'😀'.repeat(13_000)}` }] } } });
    expect((await run({ agent: 'scout', task: 'long' })).runs[0].output === `x${'😀'.repeat(12_799)}`).toBe(true);
  });

  test('one agent runs in its own Pi and answers with a compact record', async () => {
    const usage = { input: 10, output: 5, cacheRead: 1, cacheWrite: 2, cost: { total: 0.01 }, totalTokens: 18 };
    const { run, calls, cwd, leftInTemp } = await setup({
      script: { look: { events: [{ tool: 'bash', args: { command: 'ls -la' } }, { text: 'All done', usage, model: 'test/model' }] } },
    });
    const result = await run({ agent: 'scout', task: 'look' });
    expect(result.text).toBe('All done');
    expect(result.isError).toBeUndefined();
    expect(result.details).toEqual({
      pichamberPlugin: 'subagents',
      mode: 'single',
      agentScope: 'user',
      results: [{
        agent: 'scout',
        agentSource: 'bundled',
        task: 'look',
        status: 'done',
        model: 'test/model',
        output: 'All done',
        usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 2, cost: 0.01, contextTokens: 18, turns: 2 },
        activity: [{ kind: 'tool', name: 'bash', text: '$ ls -la' }, { kind: 'text', text: 'All done' }],
      }],
    });
    const [call] = calls();
    expect(call).toMatchObject({ cwd, prompt: 'Bundled scout', promptMode: 0o600 });
    expect(call.args).toEqual([
      '--mode', 'json', '-p', '--no-session', '--tools', 'read,grep', '--append-system-prompt', call.promptFile, 'Task: look',
    ]);
    // The prompt file is gone once the run ends.
    expect(leftInTemp()).toEqual([]);
  });

  test('an agent uses the session\'s model unless it names its own', async () => {
    const { run, calls } = await setup();
    const session = { model: { provider: 'acme', id: 'large' }, thinkingLevel: 'high' };
    await run({ agent: 'scout', task: 'a' }, session);
    await run({ agent: 'worker', task: 'b' }, session);
    expect(calls()[0].args).toEqual(expect.arrayContaining(['--model', 'acme/large', '--thinking', 'high']));
    expect(calls()[1].args).toEqual(expect.arrayContaining(['--model', 'user/model']));
    expect(calls()[1].args).not.toContain('--thinking');
  });

  test('parallel tasks queue, run at most four at a time, and are all reported', async () => {
    const { run, updates } = await setup({ script: { t7: { code: 1, stderr: 'boom' } } });
    const { details, text, runs } = await run({ tasks: Array.from({ length: 8 }, (_, index) => ({ agent: 'scout', task: `t${index}` })) });
    expect(details.mode).toBe('parallel');
    expect(runs.map(({ task, status }) => [task, status]))
      .toEqual([...[0, 1, 2, 3, 4, 5, 6].map((index) => [`t${index}`, 'done']), ['t7', 'failed']]);
    expect(text).toMatch(/^Parallel: 7\/8 succeeded\n\n### \[scout\] completed\n\ndid t0/);
    expect(text).toMatch(/### \[scout\] failed\n\nboom$/);
    const running = updates.map((update) => update.details.results.filter(({ status }) => status === 'running').length);
    expect(updates[0].details.results.every(({ status }) => status === 'queued')).toBe(true);
    expect(Math.max(...running)).toBe(4);
  });

  test('a chain hands each answer to the next step', async () => {
    const { run } = await setup();
    const { text, runs } = await run({ chain: [{ agent: 'scout', task: 'find' }, { agent: 'worker', task: 'fix {previous}' }] });
    expect(runs.map(({ step, status }) => [step, status])).toEqual([[1, 'done'], [2, 'done']]);
    expect(text).toBe('did fix did find');
  });

  test('a chain stops at a failed step', async () => {
    const { run, calls } = await setup({ script: { a: { events: [], code: 1, stderr: 'boom' } } });
    const { text, runs, isError } = await run({ chain: [{ agent: 'scout', task: 'a' }, { agent: 'worker', task: 'b' }] });
    expect(isError).toBe(true);
    expect(text).toBe('Chain stopped at step 1 (scout): boom');
    expect(runs).toMatchObject([{ status: 'failed', error: 'boom' }]);
    expect(calls()).toHaveLength(1);
  });

  test.each([
    ['the model reports an error', { events: [{ text: 'half', stopReason: 'error', errorMessage: 'overloaded' }] }, 'Agent error: overloaded'],
    ['the process is killed', { events: [{ text: 'half' }], killed: true }, 'Agent failed: The sub-agent was stopped by SIGKILL.'],
  ])('a run has failed when %s', async (_case, script, text) => {
    const { run } = await setup({ script: { task: script } });
    expect(await run({ agent: 'scout', task: 'task' })).toMatchObject({ isError: true, text, runs: [{ status: 'failed', output: 'half' }] });
  });

  test('stopping ends every run, also one that ignores the request', async () => {
    const { run, calls } = await setup({ script: { a: { hang: true }, b: { hang: true } } });
    const controller = new AbortController();
    const pending = run({ tasks: [{ agent: 'scout', task: 'a' }, { agent: 'worker', task: 'b' }] }, { signal: controller.signal });
    await vi.waitFor(() => expect(calls()).toHaveLength(2), { timeout: 10_000 });
    controller.abort();
    expect((await pending).runs.map(({ status }) => status)).toEqual(['aborted', 'aborted']);
    for (const { pid } of calls()) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  });

  test('a busy run sends few updates, its last state, and only its latest activity', async () => {
    const events = [...Array.from({ length: 45 }, (_, index) => ({ text: `step ${index}` })), { text: 'x'.repeat(1_000) }];
    const { run, updates } = await setup({ script: { busy: { events } }, updateIntervalMs: 60_000 });
    const { details, runs: [{ activity }] } = await run({ agent: 'scout', task: 'busy' });
    expect(updates).toHaveLength(2);
    expect(updates[1].details).toEqual(details);
    expect(activity).toHaveLength(ACTIVITY_LIMIT);
    expect(activity.at(-1).text).toBe(`${'x'.repeat(400)}...`);
  });

  test.each([
    ['read', { path: '/x/a.ts', offset: 10, limit: 5 }, 'read /x/a.ts:10-14'],
    ['write', { path: '/x/a.ts', content: 'a\nb' }, 'write /x/a.ts (2 lines)'],
    ['grep', { pattern: 'foo', path: 'src' }, 'grep /foo/ in src'],
    ['custom', { value: 'v'.repeat(200) }, `custom {"value":"${'v'.repeat(70)}...`],
  ])('a %s call is summed up on one line', async (tool, args, text) => {
    const { run } = await setup({ script: { task: { events: [{ tool, args }] } } });
    expect((await run({ agent: 'scout', task: 'task' })).runs[0].activity).toEqual([{ kind: 'tool', name: tool, text }]);
  });
});

test.each([
  ['more than 8 parallel tasks', { tasks: Array(9).fill({ agent: 'scout', task: 't' }) }, 'Too many parallel tasks (9). Max is 8.'],
  ['an unknown agent', { agent: 'nobody', task: 't' }, 'Agent failed: Unknown agent: "nobody". Available agents: "scout", "worker".'],
  ['two modes at once', { agent: 'scout', task: 't', tasks: [{ agent: 'scout', task: 't' }] },
    'Invalid parameters. Provide exactly one mode.\nAvailable agents: scout (bundled), worker (user)'],
])('nothing runs for %s', async (_case, params, text) => {
  const { run, calls } = await setup();
  expect((await run(params)).text).toBe(text);
  expect(calls()).toEqual([]);
});

test.each([
  ['user', 'User worker', false],
  ['both', 'User worker', true],
  ['project', 'Bundled worker', true],
])('scope %s runs "%s", project agents: %s', async (agentScope, workerPrompt, runsProjectAgents) => {
  const { run, calls } = await setup();
  await run({ agent: 'worker', task: 'a', agentScope });
  await run({ agent: 'local', task: 'b', agentScope });
  expect(calls().map(({ prompt }) => prompt)).toEqual([workerPrompt, ...(runsProjectAgents ? ['Project prompt'] : [])]);
});

test.each([
  ['declined', { trusted: false, answer: false }, 1, []],
  ['approved', { trusted: false, answer: true }, 1, ['t']],
  ['in a trusted project', { trusted: true }, 0, ['t']],
])('a project\'s own agent asks first: %s', async (_case, { trusted, answer }, questions, ran) => {
  const { run, calls } = await setup();
  const confirm = vi.fn(async () => answer);
  const { text } = await run({ agent: 'local', task: 't', agentScope: 'both' }, { hasUI: true, isProjectTrusted: () => trusted, ui: { confirm } });
  expect(confirm).toHaveBeenCalledTimes(questions);
  expect(calls().map(({ task }) => task)).toEqual(ran);
  if (ran.length === 0) expect(text).toBe('Canceled: project-local agents not approved.');
});

describe('the composer switch', () => {
  test('it adds and removes only its own tool, for its own session', async () => {
    const plugin = fakePlugin(false);
    const { pi, run } = await setup({ plugin });
    expect(pi.active).toEqual(['read', 'bash']);
    plugin.set(true, 's-2');
    expect(pi.active).toEqual(['read', 'bash']);
    plugin.set(true, 's-1');
    expect(pi.active).toEqual(['read', 'bash', 'subagent']);
    plugin.set(false, 's-1');
    expect(pi.active).toEqual(['read', 'bash']);
    await expect(run({ agent: 'scout', task: 't' })).rejects.toThrow('Sub-agents are off.');
  });

  test('a tool list the user changed stays until the switch flips or the session starts', async () => {
    const plugin = fakePlugin(true);
    const { pi, ctx } = await setup({ plugin });
    pi.active = ['read'];
    plugin.set(true);
    expect(pi.active).toEqual(['read']);
    plugin.set(false);
    plugin.set(true);
    expect(pi.active).toEqual(['read', 'subagent']);
    pi.active = ['read'];
    pi.start(ctx);
    expect(pi.active).toEqual(['read', 'subagent']);
  });
});

test('the bundled agents are named to the model', () => {
  const pi = fakePi();
  bundledExtension(pi);
  expect(pi.tools[0].description).toContain('Agents: planner, reviewer, scout, worker');
});
