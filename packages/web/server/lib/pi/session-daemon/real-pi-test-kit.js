// Shared by the *.e2e tests that run the pinned Pi SDK for real. They use the
// folders, daemon and watcher of pi-test-kit.js, but Pi itself is not faked:
// only the model is, which answers from a script the test writes.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { vi } from 'vitest';

import { cleanUpPi, createPi } from './pi-test-kit.js';
import { getPiSessionDirectory } from './session-jsonl.js';

export const FAST_MODEL = { providerId: 'scripted', modelId: 'fast' };
export const SMART_MODEL = { providerId: 'scripted', modelId: 'smart' };

// Pi loads extensions as files, into this process. These two only hand over
// to what the test put on `globalThis`, so tests write extensions as functions.
const extensionFile = (name) => `export default (pi) => globalThis.realPiTest.extensions[${JSON.stringify(name)}](pi);`;
const SCRIPTED_MODEL_FILE = `
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';

const model = (id) => ({
  id, name: id, reasoning: true, contextWindow: 16384, maxTokens: 2048,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

// A script step is a text, a tool call { tool, id, args }, or a function of
// the model's context that returns either.
const answer = async (context) => {
  const { script } = globalThis.realPiTest;
  if (script.length === 0) throw new Error('The scripted model has no reply left.');
  const next = script.shift();
  const step = typeof next === 'function' ? await next(context) : next;
  if (typeof step === 'string') return fauxAssistantMessage(step);
  return fauxAssistantMessage([fauxToolCall(step.tool, step.args ?? {}, { id: step.id })], { stopReason: 'toolUse' });
};

export default function (pi) {
  const faux = fauxProvider({ provider: 'scripted', models: [model('fast'), model('smart')], tokensPerSecond: 2000 });
  faux.setResponses(Array.from({ length: 40 }, () => answer));
  pi.registerProvider(faux.provider);
}
`;

/** All text the model was given, to see what reached it. */
export const contextText = (context) => context.messages.map(({ content }) => (
  Array.isArray(content) ? content.map((part) => part.text ?? '').join('') : String(content ?? '')
)).join('\n');

export const withoutColors = (text) => text.replace(/\x1b\[[0-9;]*m/g, ''); // eslint-disable-line no-control-regex

/**
 * A machine with the real Pi on it. `extensions` maps a file name to an
 * extension function; `script` holds the model's replies, in order.
 */
export const createRealPi = async ({ extensions = {}, script = [], settings = {}, model = true } = {}) => {
  const pi = await createPi({ patience: 20_000 });
  // Pi and its extensions also read these two for themselves.
  vi.stubEnv('PI_CODING_AGENT_DIR', pi.agentDir);
  vi.stubEnv('HOME', pi.root);
  vi.stubEnv('PI_OFFLINE', '1');
  globalThis.realPiTest = { extensions, script };

  await mkdir(join(pi.agentDir, 'extensions'));
  for (const name of Object.keys(extensions)) {
    await writeFile(join(pi.agentDir, 'extensions', `${name}.ts`), extensionFile(name));
  }
  if (model) {
    await writeFile(join(pi.agentDir, 'extensions', 'scripted-model.ts'), SCRIPTED_MODEL_FILE);
    // With a stored key the model counts as configured as soon as it is
    // registered. Without one, the first session can start before that.
    await writeFile(join(pi.agentDir, 'auth.json'), JSON.stringify({ scripted: { type: 'api_key', key: 'made-up-key' } }));
  }
  const defaults = model ? { defaultProvider: 'scripted', defaultModel: 'fast', defaultThinkingLevel: 'low' } : {};
  await writeFile(join(pi.agentDir, 'settings.json'), JSON.stringify({ ...defaults, ...settings }));

  const sessionFolder = (cwd = pi.project) => getPiSessionDirectory({ cwd, agentDir: pi.agentDir });
  return {
    ...pi,
    script,
    sessionFolder,
    /** Write a session as Pi stores it, from entries without their links. */
    storeSession: async (id, entries, cwd = pi.project) => {
      const timestamp = '2026-08-07T12:00:00.000Z';
      const file = join(sessionFolder(cwd), `2026-08-07T12-00-00-000Z_${id}.jsonl`);
      const lines = entries.map((entry, index) => ({
        id: String(index + 1).padStart(8, '0'),
        parentId: index === 0 ? null : String(index).padStart(8, '0'),
        timestamp,
        ...entry,
      }));
      await mkdir(sessionFolder(cwd), { recursive: true });
      await writeFile(file, [{ type: 'session', version: 3, id, timestamp, cwd }, ...lines].map((line) => `${JSON.stringify(line)}\n`).join(''));
      return file;
    },
    /** A daemon on the real SDK, with one device watching it. */
    start: async (options = {}) => {
      const daemon = await pi.start({ createRuntime: undefined, listSessions: undefined, ...options });
      const device = await daemon.watch();
      return {
        ...daemon,
        device,
        /** Send a prompt and wait for the turn to end. Returns only this turn's frames. */
        turn: async (sessionId, text) => {
          device.forget();
          await daemon.request('sessions.prompt', { sessionId, text });
          await device.next('session.lifecycle', (payload) => payload.sessionId === sessionId && payload.state === 'idle');
          return [...device.frames];
        },
      };
    },
  };
};

export const cleanUpRealPi = async () => {
  await cleanUpPi();
  vi.unstubAllEnvs();
  delete globalThis.realPiTest;
};

const usage = {
  input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
/** Stored entries of a short chat whose model is no longer in Pi's catalog. */
export const storedChat = (question, answer, modelId = 'deepseek-v4-flash') => [
  { type: 'message', message: { role: 'user', content: question, timestamp: 1 } },
  {
    type: 'message',
    message: {
      role: 'assistant', content: [{ type: 'text', text: answer }], provider: 'opencode', model: modelId,
      api: 'openai-completions', stopReason: 'stop', timestamp: 2, usage,
    },
  },
];
export const storedUsage = { type: 'usage', kind: 'cache_warm', provider: 'opencode', model: 'deepseek-v4-flash', usage };
