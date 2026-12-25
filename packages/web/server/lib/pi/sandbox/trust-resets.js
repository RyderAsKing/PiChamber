/**
 * Sets Pi's trust of a folder that left its sandbox back to "ask", so project
 * extensions written in the sandbox do not run outside it unasked. What could
 * not be done (the main daemon was unavailable, a write failed) is kept. `trustAsk` (trust-ask.js) is the list that outlives this process;
 * without one nothing is recorded.
 */
export const createTrustResets = ({ trustAsk, getMainDaemon, log }) => {
  // Folders whose trust still has to be reset.
  const resets = new Set();
  // Folders still missing from the trust-ask list. Kept apart from `resets`:
  // retrying the mark must not unset a trust the user gave since.
  const marks = new Set();
  // A folder still on the list has had no trust decision since its sandbox
  // was turned off (a decision removes it), so a stored "trusted" is from
  // before and is reset again. Read once per process.
  let isListRead = !trustAsk;

  const mark = async () => {
    if (marks.size === 0) return;
    const directories = [...marks];
    try {
      await trustAsk.add(directories);
      for (const directory of directories) marks.delete(directory);
    } catch (error) {
      log('Could not record the trust reset', error?.code);
    }
  };

  const reset = async () => {
    const main = getMainDaemon();
    if (!main) return;
    for (const directory of [...resets]) {
      try {
        await main.request('settings.set', { scope: 'project', directory, trust: null });
        resets.delete(directory);
      } catch (error) {
        // A folder removed since then has no trust to reset.
        if (error?.code === 'INVALID_ARGUMENT' || error?.code === 'INVALID_DIRECTORY') resets.delete(directory);
        else log('Could not reset project trust', error?.code);
      }
    }
  };

  const resume = async () => {
    if (!isListRead) {
      try {
        for (const directory of await trustAsk.list()) resets.add(directory);
        isListRead = true;
      } catch (error) {
        log('Could not read the trust resets', error?.code);
      }
    }
    await reset();
  };

  return {
    async add(directories) {
      for (const directory of directories) {
        resets.add(directory);
        if (trustAsk) marks.add(directory);
      }
      await mark();
      await reset();
    },
    /** Reset what is left, also from an earlier process. */
    resume,
    /** `resume`, and try again to record what the list is missing. */
    async retry() {
      await mark();
      await resume();
    },
    get isPending() { return resets.size > 0 || marks.size > 0 || !isListRead; },
  };
};
