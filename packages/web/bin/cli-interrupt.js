/**
 * What Ctrl+C does besides ending the CLI. A command sets `cleanup` while it
 * has something to undo, and `taken` once it handles the signal itself.
 */
export const interrupt = { cleanup: null, taken: false };
