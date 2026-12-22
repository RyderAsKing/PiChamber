/** Runs tasks in order once `isReady()`, holding earlier ones until `flush`. */
export const createReadyQueue = (isReady) => {
  const pending = [];
  return {
    run: (task) => {
      if (isReady()) task();
      else pending.push(task);
    },
    flush: () => {
      while (pending.length > 0 && isReady()) pending.shift()();
    },
  };
};
