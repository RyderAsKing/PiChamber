// Shared by the route tests: a fake daemon, a server running the real routes,
// and small readers for its responses. Not part of the app.
import express from 'express';

import { afterTest, request, serve } from '../http.test-kit.js';
import { registerPiRuntimeRoutes } from './routes.js';

export { afterTest, serve };

export const daemonError = (code, extra) => Object.assign(new Error(code), { code, ...extra });

/**
 * A daemon that records every command and answers from a table keyed by
 * command name: a value, an Error to throw, or a function of the payload.
 * A command without an answer gets `{}`. Change `answers` to change its mind.
 */
export const fakeDaemon = (answers = {}, epoch = 'epoch-main') => {
  const calls = [];
  const subscriptions = [];
  const open = () => subscriptions.filter((subscription) => !subscription.closed);
  return {
    answers,
    calls,
    subscriptions,
    get open() {
      return open();
    },
    commands: () => calls.map((call) => call.command),
    /** The payloads one command was sent. */
    sent: (command) => calls.filter((call) => call.command === command).map((call) => call.payload),
    health: async () => ({ state: 'ready', protocolVersion: 1, capabilities: [] }),
    request: async (command, payload, options) => {
      calls.push({ command, payload, ...(options === undefined ? {} : { options }) });
      const answer = typeof answers[command] === 'function' ? await answers[command](payload) : answers[command];
      if (answer instanceof Error) throw answer;
      return answer === undefined ? {} : answer;
    },
    subscribe: async (options) => {
      const subscription = { options, closed: false };
      subscriptions.push(subscription);
      return () => {
        subscription.closed = true;
      };
    },
    /** Sends an event to everyone subscribed. */
    emit: (event, sequence, payload) => {
      for (const { options } of open()) {
        options.onEvent({ protocolVersion: 1, kind: 'event', event, sequence, streamEpoch: epoch, payload });
      }
    },
    /** Breaks every open subscription. */
    fail: () => {
      for (const { options } of open()) options.onError(new Error('socket closed'));
    },
  };
};

export const session = (id, directory = '/workspace') => ({ id, directory, createdAt: 1, updatedAt: 2 });
export const row = (id, directory, extra = {}) => ({ session: session(id, directory), updatedAt: 2, ...extra });
export const detail = (id, directory, extra = {}) => ({
  session: session(id, directory),
  messages: [],
  lastSequence: 4,
  isStreaming: false,
  lifecycle: 'idle',
  ...extra,
});

/**
 * Serves the real Pi routes over `daemon` (or whatever `dependencies` say) and
 * returns `call(method, path, body)`, which answers `{ status, body }`.
 */
export const startRoutes = async (daemon, dependencies = {}) => {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  registerPiRuntimeRoutes(app, {
    getPiSessionDaemonRuntime: () => daemon,
    archiveStore: { read: async () => ({}), set: async () => undefined },
    ...dependencies,
  });
  const origin = await serve(app);
  const call = async (method, path, body) => {
    const answer = await request(`${origin}/api/pi${path}`, { method, body });
    return { status: answer.status, body: answer.body };
  };
  call.origin = origin;
  return call;
};

/** Opens the event stream. `until` reads until the frames satisfy a check. */
export const openEvents = async (origin, query = '') => {
  const response = await fetch(`${origin}/api/pi/events?capabilities=events.streamEpoch${query}`);
  if (response.status !== 200) return { status: response.status, body: await response.json() };
  const reader = response.body.getReader();
  afterTest(() => reader.cancel().catch(() => undefined));
  const decoder = new TextDecoder();
  const frames = [];
  let buffer = '';
  // One read stays pending across timeouts: a read abandoned after a timeout
  // would still take the next chunk and drop it.
  let pending = null;
  const until = async (done, attempts = 50) => {
    for (let attempt = 0; attempt < attempts && !done(frames); attempt += 1) {
      pending ??= reader.read();
      const next = await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 200))]);
      if (!next) continue;
      pending = null;
      if (next.done) break;
      const blocks = (buffer + decoder.decode(next.value)).split('\n\n');
      buffer = blocks.pop();
      for (const block of blocks) {
        const data = block.split('\n').find((line) => line.startsWith('data: '));
        if (data && !block.startsWith('event: heartbeat')) frames.push(JSON.parse(data.slice(6)));
      }
    }
    return frames;
  };
  return { status: 200, frames, until, cancel: () => reader.cancel() };
};
