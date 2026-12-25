// Sub-agents: the agent half. Registers `subagent`, which hands tasks to
// child `pi --mode json -p --no-session` processes, each with its own
// context. PiChamber draws the runs from the result's compact `details`.
//
// Adapted from the subagent example in @earendil-works/pi-coding-agent
// (examples/extensions/subagent), MIT License, Copyright (c) Mario Zechner.
// See ./LICENSE.
//
// `plugin` is this plugin's stored state in PiChamber ({ id,
// state(directory, sessionId), onStateChange }).
// The Pi CLI passes none, so the manifest defaults apply (tool on).

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from '@earendil-works/pi-coding-agent';

export const TOOL_NAME = 'subagent';
const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const OUTPUT_CAP = 50 * 1024;
const ERROR_CAP = 2_000;
export const ACTIVITY_LIMIT = 40;
const ACTIVITY_TEXT_CAP = 400;
const UPDATE_INTERVAL_MS = 250;
const KILL_DELAY_MS = 5_000;
const BUNDLED_AGENTS_DIR = fileURLToPath(new URL('./agents/', import.meta.url));

const taskList = (description) => ({
  type: 'array',
  description,
  items: {
    type: 'object',
    properties: { agent: { type: 'string' }, task: { type: 'string' }, cwd: { type: 'string' } },
    required: ['agent', 'task'],
  },
});

const PARAMETERS = {
  type: 'object',
  properties: {
    agent: { type: 'string', description: 'Agent name (single mode)' },
    task: { type: 'string', description: 'Task (single mode)' },
    tasks: taskList('Parallel mode: [{agent, task}]'),
    chain: taskList('Chain mode: [{agent, task}] run in order; {previous} is the prior output'),
    agentScope: { type: 'string', enum: ['user', 'project', 'both'], description: 'Default "user". "both" adds project agents.' },
    confirmProjectAgents: { type: 'boolean', description: 'Ask before running project agents. Default true.' },
    cwd: { type: 'string', description: 'Working directory (single mode)' },
  },
};

// ---------------------------------------------------------------- agents

const parseToolList = (value) => {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const tools = raw.filter((t) => typeof t === 'string').map((t) => t.trim()).filter(Boolean);
  return tools.length > 0 ? tools : undefined;
};

/** Read `*.md` agent files from a folder. A bad file is skipped, never fatal. */
const loadAgentsFromDir = (dir, source) => {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const agents = [];
  for (const entry of entries) {
    if (!entry.endsWith('.md')) continue;
    let parsed;
    try {
      parsed = parseFrontmatter(fs.readFileSync(path.join(dir, entry), 'utf-8'));
    } catch {
      continue;
    }
    const { frontmatter, body } = parsed;
    if (typeof frontmatter?.name !== 'string' || typeof frontmatter.description !== 'string') continue;
    agents.push({
      name: frontmatter.name,
      description: frontmatter.description,
      tools: parseToolList(frontmatter.tools),
      model: typeof frontmatter.model === 'string' ? frontmatter.model : undefined,
      systemPrompt: body,
      source,
    });
  }
  return agents;
};

const isDirectory = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const findNearestProjectAgentsDir = (cwd) => {
  let current = cwd;
  while (true) {
    const candidate = path.join(current, CONFIG_DIR_NAME, 'agents');
    if (isDirectory(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
};

/**
 * Bundled agents are the base layer; user agents override them by name, and
 * project agents (scope project/both) override both.
 */
const discoverAgents = (cwd, scope, { userAgentsDir, bundledAgentsDir }) => {
  const projectAgentsDir = findNearestProjectAgentsDir(cwd);
  const layers = [
    ...loadAgentsFromDir(bundledAgentsDir, 'bundled'),
    ...(scope !== 'project' ? loadAgentsFromDir(userAgentsDir, 'user') : []),
    ...(scope !== 'user' && projectAgentsDir ? loadAgentsFromDir(projectAgentsDir, 'project') : []),
  ];
  return { agents: [...new Map(layers.map((agent) => [agent.name, agent])).values()], projectAgentsDir };
};

// ---------------------------------------------------------------- formatting

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}...` : text);

const clipBytes = (text, cap) => {
  const bytes = Buffer.from(text);
  if (bytes.length <= cap) return { text, omitted: 0 };
  // Cut before a character, not inside one: its later bytes are 10xxxxxx.
  let end = cap;
  while ((bytes[end] & 0xc0) === 0x80) end -= 1;
  return { text: bytes.toString('utf8', 0, end), omitted: bytes.length - end };
};

const shortenPath = (p) => {
  const home = os.homedir();
  return home && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
};

const readRange = (offset, limit) => {
  if (typeof offset !== 'number' && typeof limit !== 'number') return '';
  const start = typeof offset === 'number' ? offset : 1;
  return typeof limit === 'number' ? `:${start}-${start + limit - 1}` : `:${start}`;
};

/** One-line summary of a child's tool call. */
const summarizeToolCall = (name, args) => {
  const a = args ?? {};
  const str = (v, fallback) => (typeof v === 'string' && v.length > 0 ? v : fallback);
  const file = shortenPath(str(a.file_path ?? a.path, '...'));
  switch (name) {
    case 'bash': return `$ ${clip(str(a.command, '...'), 60)}`;
    case 'read': return `read ${file}${readRange(a.offset, a.limit)}`;
    case 'write': {
      const lines = str(a.content, '').split('\n').length;
      return `write ${file}${lines > 1 ? ` (${lines} lines)` : ''}`;
    }
    case 'edit': return `edit ${file}`;
    case 'ls': return `ls ${shortenPath(str(a.path, '.'))}`;
    case 'find': return `find ${str(a.pattern, '*')} in ${shortenPath(str(a.path, '.'))}`;
    case 'grep': return `grep /${str(a.pattern, '')}/ in ${shortenPath(str(a.path, '.'))}`;
    default: return `${name} ${clip(JSON.stringify(a), 80)}`;
  }
};

// ---------------------------------------------------------------- runs

/** A run keeps private process state beside the public, compact fields. */
const createRun = ({ agent, agentSource, task, step }) => ({
  agent, agentSource, task, step,
  status: 'queued',
  model: undefined,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
  activity: [],
  lastText: '',
  stderr: '',
  errorMessage: undefined,
  stopReason: undefined,
});

const isFailed = (run) => run.status === 'failed' || run.status === 'aborted';

/** The compact, public shape the UI parses. */
const publicRun = (run) => {
  const error = isFailed(run) && clip(run.errorMessage || run.stderr.trim(), ERROR_CAP);
  return {
    agent: run.agent,
    agentSource: run.agentSource,
    task: run.task,
    ...(run.step !== undefined ? { step: run.step } : {}),
    status: run.status,
    ...(run.model ? { model: run.model } : {}),
    usage: { ...run.usage },
    activity: run.activity.slice(),
    output: clipBytes(run.lastText, OUTPUT_CAP).text,
    ...(error ? { error } : {}),
  };
};

/** What the model reads for one run (same order as the example). */
const runOutputForModel = (run) => (isFailed(run) && (run.errorMessage || run.stderr)) || run.lastText || '(no output)';

const truncateForModel = (output) => {
  const { text, omitted } = clipBytes(output, OUTPUT_CAP);
  return omitted === 0 ? text : `${text}\n\n[Output truncated: ${omitted} bytes omitted.]`;
};

const pushActivity = (run, item) => {
  run.activity.push(item);
  if (run.activity.length > ACTIVITY_LIMIT) run.activity.shift();
};

/** Apply one JSON-mode event from the child; false when it changes nothing. */
const applyChildEvent = (run, event) => {
  const msg = event?.message;
  if (event?.type !== 'message_end' || msg?.role !== 'assistant') return false;
  run.usage.turns++;
  const usage = msg.usage;
  if (usage) {
    run.usage.input += usage.input || 0;
    run.usage.output += usage.output || 0;
    run.usage.cacheRead += usage.cacheRead || 0;
    run.usage.cacheWrite += usage.cacheWrite || 0;
    run.usage.cost += usage.cost?.total || 0;
    run.usage.contextTokens = usage.totalTokens || 0;
  }
  if (!run.model && msg.model) run.model = msg.model;
  if (msg.stopReason) run.stopReason = msg.stopReason;
  if (msg.errorMessage) run.errorMessage = msg.errorMessage;
  let text = '';
  for (const part of Array.isArray(msg.content) ? msg.content : []) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      if (!text) text = part.text;
      pushActivity(run, { kind: 'text', text: clip(part.text, ACTIVITY_TEXT_CAP) });
    } else if (part?.type === 'toolCall') {
      pushActivity(run, { kind: 'tool', name: part.name, text: summarizeToolCall(part.name, part.arguments) });
    }
  }
  if (text) run.lastText = text;
  return true;
};

/** Run the example's Pi invocation logic: reuse this process's Pi CLI. */
const getPiInvocation = (args) => {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith('/$bunfs/root/');
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const execName = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args };
  return { command: 'pi', args };
};

const writePromptToTempFile = async (tmpRoot, agentName, prompt) => {
  const dir = await fs.promises.mkdtemp(path.join(tmpRoot, 'pi-subagent-'));
  const filePath = path.join(dir, `prompt-${agentName.replace(/[^\w.-]+/g, '_')}.md`);
  await fs.promises.writeFile(filePath, prompt, { encoding: 'utf-8', mode: 0o600 });
  return { dir, filePath };
};

/** Calls `send` at most once per interval; `flush` calls it at once. */
const createThrottle = (send, intervalMs) => {
  let last = 0;
  let timer = null;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    last = Date.now();
    send();
  };
  return {
    push() {
      const wait = intervalMs - (Date.now() - last);
      if (wait <= 0) flush();
      else timer ??= setTimeout(flush, wait);
    },
    flush,
  };
};

const eachWithConcurrencyLimit = async (items, concurrency, fn) => {
  const waiting = [...items];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (waiting.length > 0) await fn(waiting.shift());
  }));
};

/**
 * Build the extension. Tests inject the program, agent folders, the temp root,
 * and timings; the default export uses the real ones.
 */
export const createSubagentsExtension = ({
  invocation = getPiInvocation,
  bundledAgentsDir = BUNDLED_AGENTS_DIR,
  userAgentsDir: givenUserAgentsDir,
  tmpRoot = os.tmpdir(),
  updateIntervalMs = UPDATE_INTERVAL_MS,
  killDelayMs = KILL_DELAY_MS,
} = {}) => {
  const runAgent = async ({ run, agent, cwd, dispatch, signal, changed }) => {
    if (!agent) return;
    const args = ['--mode', 'json', '-p', '--no-session'];
    const model = agent.model ?? dispatch.model;
    if (model) args.push('--model', model);
    if (!agent.model && dispatch.thinkingLevel) args.push('--thinking', dispatch.thinkingLevel);
    if (agent.tools?.length) args.push('--tools', agent.tools.join(','));
    run.model = model;

    let tmp = null;
    try {
      if (agent.systemPrompt.trim()) {
        tmp = await writePromptToTempFile(tmpRoot, agent.name, agent.systemPrompt);
        args.push('--append-system-prompt', tmp.filePath);
      }
      args.push(`Task: ${run.task}`);
      let aborted = false;
      const exitCode = await new Promise((resolveExit) => {
        if (signal?.aborted) {
          aborted = true;
          resolveExit(1);
          return;
        }
        const { command, args: fullArgs } = invocation(args);
        let proc;
        try {
          proc = spawn(command, fullArgs, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (error) {
          run.stderr += error instanceof Error ? error.message : String(error);
          resolveExit(1);
          return;
        }
        run.status = 'running';
        changed();
        let buffer = '';
        const processLine = (line) => {
          if (!line.trim()) return;
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            return;
          }
          if (applyChildEvent(run, event)) changed();
        };
        proc.stdout.setEncoding('utf8');
        proc.stderr.setEncoding('utf8');
        proc.stdout.on('data', (data) => {
          buffer += data;
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) processLine(line);
        });
        proc.stderr.on('data', (data) => {
          // Only the first ERROR_CAP characters are shown.
          if (run.stderr.length < ERROR_CAP * 4) run.stderr += data;
        });
        let killTimer = null;
        const onAbort = () => {
          aborted = true;
          proc.kill('SIGTERM');
          killTimer = setTimeout(() => {
            if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
          }, killDelayMs);
          killTimer.unref();
        };
        const settle = (code) => {
          clearTimeout(killTimer);
          signal?.removeEventListener('abort', onAbort);
          resolveExit(code);
        };
        proc.on('close', (code, killedBy) => {
          processLine(buffer);
          // No exit code means a signal ended it, for example when memory ran out.
          if (code === null && !aborted) run.errorMessage ??= `The sub-agent was stopped by ${killedBy}.`;
          settle(code ?? 1);
        });
        proc.on('error', (error) => {
          run.stderr += error.message;
          settle(1);
        });
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (aborted || run.stopReason === 'aborted') run.status = 'aborted';
      else if (exitCode !== 0 || run.stopReason === 'error') run.status = 'failed';
      else run.status = 'done';
    } finally {
      if (tmp) await fs.promises.rm(tmp.dir, { recursive: true, force: true }).catch(() => {});
    }
  };

  return function subagents(pi, plugin) {
    const userAgentsDir = givenUserAgentsDir ?? path.join(getAgentDir(), 'agents');
    let sessionCwd;
    // A composer switch can turn a plugin off for one session only.
    let sessionId;
    const isOn = () => plugin?.state(sessionCwd, sessionId)?.on !== false;

    // Keep the rest of the active tools as they are; only add or remove ours,
    // and only when the session starts or our switch flips, so a tool list the
    // user changed survives unrelated plugin changes.
    let appliedOn;
    const applyActive = () => {
      try {
        const on = isOn();
        if (on === appliedOn) return;
        appliedOn = on;
        const active = pi.getActiveTools();
        const listed = active.includes(TOOL_NAME);
        if (on && !listed) pi.setActiveTools([...active, TOOL_NAME]);
        if (!on && listed) pi.setActiveTools(active.filter((name) => name !== TOOL_NAME));
      } catch {
        // A runtime that is shutting down has no tools to change.
      }
    };

    const bundledNames = loadAgentsFromDir(bundledAgentsDir, 'bundled').map((a) => a.name).sort();
    const description = [
      'Hand tasks to sub-agents that work in their own context.',
      'Modes: single (agent + task), parallel (tasks, max 8), chain (in order; {previous} is the prior output).',
      bundledNames.length ? `Agents: ${bundledNames.join(', ')}, plus any in ${shortenPath(userAgentsDir)}.` : '',
      `agentScope "both" adds project agents from ${CONFIG_DIR_NAME}/agents.`,
    ].filter(Boolean).join(' ');

    pi.registerTool({
      name: TOOL_NAME,
      label: 'Sub-agents',
      description,
      parameters: PARAMETERS,
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        if (!isOn()) throw new Error('Sub-agents are off.');
        const agentScope = ['user', 'project', 'both'].includes(params.agentScope) ? params.agentScope : 'user';
        const dispatch = {
          model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
          thinkingLevel: ctx.thinkingLevel,
        };
        const { agents, projectAgentsDir } = discoverAgents(ctx.cwd, agentScope, { userAgentsDir, bundledAgentsDir });
        const findAgent = (name) => agents.find((a) => a.name === name);

        const hasChain = (params.chain?.length ?? 0) > 0;
        const hasTasks = (params.tasks?.length ?? 0) > 0;
        const hasSingle = Boolean(params.agent && params.task);
        const mode = hasChain ? 'chain' : hasTasks ? 'parallel' : 'single';
        // `pichamberPlugin` says these runs are this plugin's: PiChamber draws
        // only its own `subagent` calls, never another extension's.
        const runs = [];
        const details = () => ({ pichamberPlugin: 'subagents', mode, agentScope, results: runs.map(publicRun) });
        const answer = (text) => ({ content: [{ type: 'text', text }], details: details() });

        if (Number(hasChain) + Number(hasTasks) + Number(hasSingle) !== 1) {
          const available = agents.map((a) => `${a.name} (${a.source})`).join(', ') || 'none';
          return answer(`Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`);
        }

        const requested = hasChain ? params.chain : hasTasks ? params.tasks : [{ agent: params.agent, task: params.task, cwd: params.cwd }];

        if (agentScope !== 'user' && (params.confirmProjectAgents ?? true) && ctx.hasUI && !ctx.isProjectTrusted?.()) {
          const projectAgents = [...new Set(requested.map((r) => r.agent))]
            .map(findAgent)
            .filter((a) => a?.source === 'project');
          if (projectAgents.length > 0) {
            const ok = await ctx.ui.confirm(
              'Run project-local agents?',
              `Agents: ${projectAgents.map((a) => a.name).join(', ')}\nSource: ${projectAgentsDir ?? '(unknown)'}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
            );
            if (!ok) return answer('Canceled: project-local agents not approved.');
          }
        }

        if (hasTasks && params.tasks.length > MAX_PARALLEL_TASKS) {
          return answer(`Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`);
        }

        const progressText = () => {
          if (mode === 'parallel') {
            const done = runs.filter((r) => r.status !== 'queued' && r.status !== 'running').length;
            const running = runs.filter((r) => r.status === 'running').length;
            return `Parallel: ${done}/${runs.length} done, ${running} running...`;
          }
          return runs[runs.length - 1]?.lastText || '(running...)';
        };
        const updates = createThrottle(() => onUpdate?.(answer(progressText())), updateIntervalMs);
        const changed = updates.push;

        const newRun = (item, step) => {
          const agent = findAgent(item.agent);
          const run = createRun({ agent: item.agent, agentSource: agent?.source ?? 'unknown', task: item.task, step });
          runs.push(run);
          if (!agent) {
            run.status = 'failed';
            run.errorMessage = `Unknown agent: "${item.agent}". Available agents: ${agents.map((a) => `"${a.name}"`).join(', ') || 'none'}.`;
          }
          return { run, agent, cwd: item.cwd ?? ctx.cwd, dispatch, signal, changed };
        };

        try {
          if (mode === 'chain') {
            let previous = '';
            for (const [index, step] of requested.entries()) {
              const entry = newRun({ ...step, task: step.task.replace(/\{previous\}/g, () => previous) }, index + 1);
              changed();
              await runAgent(entry);
              if (isFailed(entry.run)) {
                return { ...answer(`Chain stopped at step ${index + 1} (${step.agent}): ${runOutputForModel(entry.run)}`), isError: true };
              }
              previous = entry.run.lastText;
            }
            return answer(previous || '(no output)');
          }

          if (mode === 'parallel') {
            const entries = requested.map((item) => newRun(item));
            changed();
            await eachWithConcurrencyLimit(entries, MAX_CONCURRENCY, async (entry) => {
              await runAgent(entry);
              changed();
            });
            const ok = runs.filter((r) => !isFailed(r)).length;
            const summaries = runs.map((r) => {
              const status = isFailed(r) ? `failed${r.stopReason && r.stopReason !== 'end' ? ` (${r.stopReason})` : ''}` : 'completed';
              return `### [${r.agent}] ${status}\n\n${truncateForModel(runOutputForModel(r))}`;
            });
            return answer(`Parallel: ${ok}/${runs.length} succeeded\n\n${summaries.join('\n\n---\n\n')}`);
          }

          const entry = newRun(requested[0]);
          await runAgent(entry);
          if (isFailed(entry.run)) {
            const reason = entry.run.status === 'aborted' ? 'aborted' : entry.run.stopReason || 'failed';
            return { ...answer(`Agent ${reason}: ${runOutputForModel(entry.run)}`), isError: true };
          }
          return answer(entry.run.lastText || '(no output)');
        } finally {
          // Always send the final state, even if the last change was throttled.
          updates.flush();
        }
      },
    });

    pi.on('session_start', (_event, ctx) => {
      sessionCwd = ctx.cwd;
      sessionId = ctx.sessionManager.getSessionId();
      appliedOn = undefined;
      applyActive();
    });
    plugin?.onStateChange(applyActive);
  };
};

export default createSubagentsExtension();
