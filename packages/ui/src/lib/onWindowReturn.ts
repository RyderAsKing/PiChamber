/** Calls back when the window comes back into view or focus. Returns the stop. */
export const onWindowReturn = (callback: () => void): (() => void) => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  const check = () => {
    if (document.visibilityState !== 'hidden') callback();
  };
  document.addEventListener('visibilitychange', check);
  window.addEventListener('focus', check);
  return () => {
    document.removeEventListener('visibilitychange', check);
    window.removeEventListener('focus', check);
  };
};
