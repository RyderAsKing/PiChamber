import { afterEach, beforeEach, setSystemTime } from 'bun:test';
import { settle } from './page';

/**
 * A clock the test moves by hand. Import it, and waits of a second or more
 * happen only when `pass(ms)` gets there; shorter ones run as usual. A test about
 * a shorter wait lowers that with `holdWaitsFrom(ms)`.
 */
const start = new Date('2026-06-15T12:00:00').getTime();
type Wait = { at: number; run: () => void; every?: number };
const waits = new Map<object, Wait>();
const real = { setTimeout, clearTimeout, setInterval, clearInterval };
let now = start;
let shortest = 1000;

const held = (runAsUsual: typeof setTimeout, repeats: boolean) =>
  ((run: () => void, ms = 0, ...rest: unknown[]) => {
    if (ms < shortest) return runAsUsual(run, ms, ...rest);
    const id = { ref: () => id, unref: () => id };
    waits.set(id, { at: now + ms, run, every: repeats ? ms : undefined });
    return id;
  }) as unknown as typeof setTimeout;
const cancel = (cancelAsUsual: typeof clearTimeout) => ((id: never) => {
  if (!waits.delete(id)) cancelAsUsual(id);
}) as typeof clearTimeout;

globalThis.setTimeout = held(real.setTimeout, false);
globalThis.clearTimeout = cancel(real.clearTimeout);
globalThis.setInterval = held(real.setInterval as typeof setTimeout, true) as unknown as typeof setInterval;
globalThis.clearInterval = cancel(real.clearInterval as typeof clearTimeout) as typeof clearInterval;

beforeEach(() => {
  now = start;
  waits.clear();
  setSystemTime(now);
});
afterEach(() => setSystemTime());

/** Moves the clock on, running what falls due on the way, in order. */
export const pass = async (ms: number) => {
  const until = now + ms;
  for (;;) {
    const due = [...waits].filter(([, wait]) => wait.at <= until).sort(([, a], [, b]) => a.at - b.at)[0];
    if (!due) break;
    const [id, wait] = due;
    now = wait.at;
    setSystemTime(now);
    if (wait.every) wait.at += wait.every;
    else waits.delete(id);
    await settle(wait.run);
  }
  now = until;
  setSystemTime(now);
};

/** Holds waits this long or longer, for the rest of the file. */
export const holdWaitsFrom = (ms: number) => { shortest = ms; };

/** How many long waits are still pending. */
export const pendingWaits = () => waits.size;
