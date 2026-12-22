import { getSafeStorage } from '@/stores/utils/safeStorage';
import { errorMessage } from '@/lib/errorMessage';

type StartupTraceEvent = {
  t: number;
  name: string;
  data?: Record<string, unknown>;
};

declare global {
  interface Window {
    __PICHAMBER_STARTUP_TRACE__?: StartupTraceEvent[];
    __PICHAMBER_STARTUP_TRACE_START__?: number;
  }
}

const MAX_STARTUP_TRACE_EVENTS = 500;

const enabled = () => typeof window !== 'undefined' && (
  new URLSearchParams(window.location?.search).get('startupTrace') === '1'
  || getSafeStorage().getItem('PICHAMBER_STARTUP_TRACE') === '1'
);

/** Notes a startup step in `window.__PICHAMBER_STARTUP_TRACE__`, when `?startupTrace=1` or its storage flag asks for it. */
export const markStartupTrace = (name: string, data?: Record<string, unknown>) => {
  if (!enabled()) return;
  const now = performance.now();
  window.__PICHAMBER_STARTUP_TRACE_START__ ??= now;
  const trace = (window.__PICHAMBER_STARTUP_TRACE__ ??= []);
  trace.push({
    t: Math.round(now - window.__PICHAMBER_STARTUP_TRACE_START__),
    name,
    ...(data ? { data } : {}),
  });
  if (trace.length > MAX_STARTUP_TRACE_EVENTS) trace.shift();
};

export const measureStartupTrace = async <T>(
  name: string,
  fn: () => Promise<T>,
  data?: Record<string, unknown>,
): Promise<T> => {
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  markStartupTrace(`${name}:start`, data);
  try {
    const result = await fn();
    markStartupTrace(`${name}:end`, { durationMs: durationMs() });
    return result;
  } catch (error) {
    markStartupTrace(`${name}:error`, {
      durationMs: durationMs(),
      error: errorMessage(error),
    });
    throw error;
  }
};
