export type GitIndexMutationDirection = 'stage' | 'unstage';

type GitIndexMutation = {
  directory: string;
  direction: GitIndexMutationDirection;
  paths: string[];
  rollback?: () => void;
};

type GitIndexMutationQueueOptions = {
  runMutation: (mutation: GitIndexMutation) => Promise<void>;
  onMutationComplete: (mutation: GitIndexMutation) => void;
  onMutationError: (mutation: GitIndexMutation, error: unknown) => void;
  onPathsComplete: (paths: string[]) => void;
};

export type GitIndexMutationQueue = {
  enqueue: (mutation: GitIndexMutation) => void;
  isRunning: () => boolean;
};

/**
 * Sends stage and unstage requests one after another, in the order they were
 * made: git holds one lock on the index. Requests made while one runs, or in the
 * same moment, go together. It finishes what it was given, also after the panel closes.
 */
export const createGitIndexMutationQueue = ({
  runMutation,
  onMutationComplete,
  onMutationError,
  onPathsComplete,
}: GitIndexMutationQueueOptions): GitIndexMutationQueue => {
  const queued: GitIndexMutation[] = [];
  let running = false;

  const drain = async () => {
    // Lets the rest of this moment's requests in.
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let mutation = queued.shift(); mutation; mutation = queued.shift()) {
      try {
        await runMutation(mutation);
        onMutationComplete(mutation);
      } catch (error) {
        onMutationError(mutation, error);
      } finally {
        onPathsComplete(mutation.paths);
      }
    }
    running = false;
  };

  return {
    enqueue: (mutation) => {
      const last = queued.at(-1);
      if (last?.directory === mutation.directory && last.direction === mutation.direction) {
        // The first one's rollback undoes them all.
        last.paths = [...new Set([...last.paths, ...mutation.paths])];
        return;
      }
      queued.push(mutation);
      if (running) return;
      running = true;
      void drain();
    },
    isRunning: () => running,
  };
};
