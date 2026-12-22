import { getStreamPerfSnapshot, resetStreamPerf } from '@/stores/utils/streamDebug';
import {
  getSessionLoadPerformanceEventCount,
  resetSessionLoadPerformanceEvents,
} from '@/sync/session-load-performance';
import {
  createFrameStats,
  heapBytesToMb,
  selectTopCounters,
  type PerfHudSnapshot,
} from './perfHudStats';

const PERF_HUD_UPDATE_MS = 250;

const readHeapUsedBytes = (): number | undefined =>
  (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;

const observeLongTasks = (onLongTask: (durationMs: number) => void): (() => void) => {
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) onLongTask(entry.duration);
    });
    observer.observe({ type: 'longtask', buffered: true });
    return () => observer.disconnect();
  } catch {
    // Only Chromium reports long tasks.
    return () => undefined;
  }
};

/** Measures frames until stopped and publishes a snapshot four times a second. It holds counts only, never session ids. */
export const startPerfHudRuntime = (
  onUpdate: (snapshot: PerfHudSnapshot) => void,
): { stop: () => void; reset: () => void } => {
  const frames = createFrameStats();
  let longTasks = { count: 0, lastMs: 0, totalMs: 0 };
  let lastPublishAt = 0;
  let stopped = false;

  const stopLongTasks = observeLongTasks((lastMs) => {
    longTasks = { count: longTasks.count + 1, lastMs, totalMs: longTasks.totalMs + lastMs };
  });

  const publish = (at: number): void => {
    lastPublishAt = at;
    const frame = frames.snapshot();
    onUpdate({
      fps: frame.fps,
      frameMs: { last: frame.lastMs, p95: frame.p95Ms },
      longTasks,
      heapUsedMb: heapBytesToMb(readHeapUsedBytes()),
      capturedAt: Date.now(),
      stream: selectTopCounters(getStreamPerfSnapshot().entries.map(({ metric, count }) => ({ metric, value: count }))),
      sessionLoadEvents: getSessionLoadPerformanceEventCount(),
    });
  };

  const tick = (at: number): void => {
    if (stopped) return;
    frames.sample(at);
    if (lastPublishAt === 0 || at - lastPublishAt >= PERF_HUD_UPDATE_MS) publish(at);
    frameId = window.requestAnimationFrame(tick);
  };
  let frameId = window.requestAnimationFrame(tick);

  return {
    stop: () => {
      stopped = true;
      window.cancelAnimationFrame(frameId);
      stopLongTasks();
    },
    reset: () => {
      frames.reset();
      longTasks = { count: 0, lastMs: 0, totalMs: 0 };
      resetStreamPerf();
      resetSessionLoadPerformanceEvents();
      publish(performance.now());
    },
  };
};
