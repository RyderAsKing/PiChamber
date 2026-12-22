const inFlight = new Map<string, Promise<unknown>>();

/** Runs the work, or joins the run already going under this name. */
export const shareInFlight = <T,>(key: string, run: () => Promise<T>): Promise<T> => {
  const existing = inFlight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const task = run().finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
};
