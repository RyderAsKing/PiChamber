/** What `promise` resolves with, or `fallback` when it takes longer than `ms`. */
export const within = (promise, ms, fallback) => {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, fallback);
    timer.unref?.();
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};
