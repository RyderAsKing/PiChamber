import React from 'react';
import { toast } from '@/components/ui';
import type { GitStatus } from '@/lib/api/types';
import { errorMessage } from '@/lib/errorMessage';
import { useGitStore } from '@/stores/useGitStore';
import type { GitRepository } from './useGitRepository';

export type MoveDirection = 'stage' | 'unstage';

/**
 * Stages and unstages files. The list shows a move at once; git hears of them
 * one after another, in order, since it holds one lock on the index. Moves made
 * while one runs, or in the same moment, go together. What was asked for is
 * finished also after the panel closes.
 */
export function useGitIndexMoves({ git, directory }: GitRepository) {
  const queue = React.useRef<Array<{ direction: MoveDirection; paths: Set<string>; before: GitStatus | null }>>([]);
  const isRunning = React.useRef(false);
  const [isMoving, setIsMoving] = React.useState(false);

  const drain = async () => {
    const { dropRunningStatus, restoreStatus, fetchStatus } = useGitStore.getState();
    // Lets the rest of this moment's moves in.
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let next = queue.current.shift(); next; next = queue.current.shift()) {
      const { direction, paths, before } = next;
      try {
        await (direction === 'stage' ? git.stageGitFiles(directory, [...paths]) : git.unstageGitFiles(directory, [...paths]));
        dropRunningStatus(directory);
      } catch (error) {
        restoreStatus(directory, before);
        toast.error(errorMessage(error));
      }
    }
    isRunning.current = false;
    setIsMoving(false);
    await fetchStatus(directory, git, { silent: true });
  };

  const move = (paths: string[], direction: MoveDirection) => {
    const before = useGitStore.getState().moveStatusPathsOptimistically(directory, paths, direction);
    const last = queue.current.at(-1);
    // The first one's status from before takes them all back.
    if (last?.direction === direction) paths.forEach((path) => last.paths.add(path));
    else queue.current.push({ direction, paths: new Set(paths), before });
    if (isRunning.current) return;
    isRunning.current = true;
    setIsMoving(true);
    void drain();
  };

  return { move, isMoving };
}
