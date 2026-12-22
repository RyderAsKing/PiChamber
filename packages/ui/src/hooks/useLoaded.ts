import React from 'react';
import { errorMessage } from '@/lib/errorMessage';

/**
 * What `load` answers, asked again when `load` changes, so it has to be stable;
 * null asks nothing. The last answer stays while a new one loads, and one that
 * comes too late is dropped.
 */
export function useLoaded<T>(load: (() => Promise<T>) | null) {
  const [attempt, setAttempt] = React.useState(0);
  const [answer, setAnswer] = React.useState<{ to: unknown; data: T | null; error: string | null }>({ to: null, data: null, error: null });
  // Each attempt is a request of its own, also with the same `load`.
  const request = React.useMemo(() => load && { load, attempt }, [load, attempt]);

  React.useEffect(() => {
    if (!request) return;
    let isWanted = true;
    request.load().then(
      (data) => { if (isWanted) setAnswer({ to: request, data, error: null }); },
      (error) => { if (isWanted) setAnswer((last) => ({ to: request, data: last.data, error: errorMessage(error) })); },
    );
    return () => { isWanted = false; };
  }, [request]);

  const isLoading = request !== null && answer.to !== request;
  return {
    data: answer.data,
    error: isLoading ? null : answer.error,
    isLoading,
    reload: React.useCallback(() => setAttempt((last) => last + 1), []),
  };
}
