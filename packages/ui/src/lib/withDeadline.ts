/** Runs work that stops when its signal aborts, and aborts it once the time is up. */
export const withDeadline = async <T,>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), ms);
  try {
    return await work(controller.signal);
  } finally {
    window.clearTimeout(timer);
  }
};
