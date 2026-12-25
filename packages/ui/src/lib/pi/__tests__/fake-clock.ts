const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };

/** Let every promise that can finish without a timer finish. */
export const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => real.setTimeout(resolve, 0));
};

/** Replaces timers and `Date.now`, so time passes only through `advance`. */
export class FakeClock {
  now = 1_000_000;
  private timers = new Map<number, { at: number; run: () => void }>();
  private nextId = 1;

  install(): void {
    globalThis.setTimeout = ((run: () => void, delay = 0) => {
      const id = this.nextId;
      this.nextId += 1;
      this.timers.set(id, { at: this.now + delay, run });
      return id;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((id: number) => { this.timers.delete(id); }) as unknown as typeof clearTimeout;
    Date.now = () => this.now;
  }

  uninstall(): void {
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
    Date.now = real.now;
  }

  /** Timers still waiting to run. */
  get pending(): number {
    return this.timers.size;
  }

  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    await settle();
    for (;;) {
      const [id, timer] = [...this.timers].sort(([, a], [, b]) => a.at - b.at)[0] ?? [];
      if (id === undefined || !timer || timer.at > end) break;
      this.timers.delete(id);
      this.now = timer.at;
      timer.run();
      await settle();
    }
    this.now = end;
  }
}
