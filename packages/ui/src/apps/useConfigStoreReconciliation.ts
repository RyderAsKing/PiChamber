import React from 'react';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { recordMobileDiagnostic } from '@/lib/mobile-error-log';

const FIRST_WAIT_MS = 2_000;
const LONGEST_WAIT_MS = 30_000;

type Status = {
  connection: string;
  isInitialized: boolean;
  isConnected: boolean;
  initializeApp: () => Promise<void>;
};

/**
 * Starts the app again when Pi's connection is ready but the app thinks it is
 * not, as after a sleep whose first health checks failed. Tries again at
 * growing intervals until the two agree, not while hidden, and at once when the
 * app comes back into view, the network returns, or another server is opened.
 */
export function useConfigStoreReconciliation(status: Status): void {
  const statusRef = React.useRef(status);
  statusRef.current = status;
  const checkRef = React.useRef<() => Promise<void>>(undefined);

  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let nextWait = FIRST_WAIT_MS;
    let isRunning = false;
    let hasEnded = false;

    const stopWaiting = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const isNeeded = () => {
      const { connection, isInitialized, isConnected } = statusRef.current;
      return connection === 'ready' && !(isInitialized && isConnected);
    };

    const check = async () => {
      if (!isNeeded()) {
        stopWaiting();
        nextWait = FIRST_WAIT_MS;
        return;
      }
      if (document.visibilityState === 'hidden') {
        stopWaiting();
        return;
      }
      if (isRunning || timer !== undefined) return;
      isRunning = true;
      recordMobileDiagnostic('config-reconcile', { code: 'attempt' });
      // It reports its own errors; here a throw is only an attempt that failed.
      await statusRef.current.initializeApp().catch(() => undefined);
      isRunning = false;
      if (hasEnded) return;
      if (!isNeeded()) {
        recordMobileDiagnostic('config-reconcile', { code: 'success' });
        nextWait = FIRST_WAIT_MS;
        return;
      }
      recordMobileDiagnostic('config-reconcile', { code: 'failure' });
      timer = setTimeout(() => {
        timer = undefined;
        void check();
      }, nextWait);
      nextWait = Math.min(nextWait * 2, LONGEST_WAIT_MS);
    };
    checkRef.current = check;

    const checkNow = () => {
      stopWaiting();
      void check();
    };
    document.addEventListener('visibilitychange', checkNow);
    window.addEventListener('online', checkNow);
    const unsubscribe = subscribeRuntimeEndpointChanged(() => {
      nextWait = FIRST_WAIT_MS;
      checkNow();
    });
    return () => {
      hasEnded = true;
      stopWaiting();
      document.removeEventListener('visibilitychange', checkNow);
      window.removeEventListener('online', checkNow);
      unsubscribe();
    };
  }, []);

  React.useEffect(() => {
    void checkRef.current?.();
  }, [status.connection, status.isInitialized, status.isConnected]);
}
