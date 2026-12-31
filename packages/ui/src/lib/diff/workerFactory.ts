import WorkerUrl from '@pierre/diffs/worker/worker.js?worker&url';
import { createModuleWorker } from '@/lib/moduleWorker';

export function workerFactory(): Worker {
  return createModuleWorker(WorkerUrl);
}
