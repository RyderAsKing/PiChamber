import { recordMobileDiagnostic } from '@/lib/mobile-error-log';
import { reprobeActiveConnection } from '../mobileConnections';
import type { ReprobeOutcome } from './mobileConnectionTypes';

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000];
/** Once the retries above are used up, and while the phone is offline or the app is in the background. */
const SLOW_RETRY_MS = 60_000;

/** 'unreachable' once a retry has failed; until then a lost connection may still be a hiccup. */
export type RecoveryStatus = 'idle' | 'reconnecting' | 'unreachable';

/** How the server answered when that ends the recovery. */
export type RecoveryResult = Exclude<ReprobeOutcome, 'unreachable' | 'superseded'>;

const canAsk = (): boolean => navigator.onLine !== false && document.visibilityState !== 'hidden';

/**
 * Asks the open server whether it still answers, one question at a time, and
 * keeps asking while it is out of reach. The server stays selected and what is
 * on screen stays there; only an answer, `cancel`, or another server ends it.
 * `reprobeActiveConnection` verifies the server and picks the route.
 */
export class MobileConnectionRecovery {
  /** Goes up whenever an answer that is still pending stops counting. */
  private generation = 0;
  /** Retries that failed since the server was lost; null while nothing is being recovered. */
  private failures: number | null = null;
  private isAsking = false;
  private stopWaiting = (): void => {};

  constructor(
    private readonly on: { status: (status: RecoveryStatus) => void; end: (result: RecoveryResult) => void },
  ) {}

  /** One question outside a recovery, or null when another one already owns the answer. */
  async check(): Promise<ReprobeOutcome | null> {
    if (this.failures !== null || this.isAsking) return null;
    return canAsk() ? this.ask() : 'unreachable';
  }

  start(): void {
    recordMobileDiagnostic('recovery', { code: 'start' });
    this.begin();
    this.waitForRetry();
  }

  /** The app came back or found a network. False when nothing is being recovered. */
  wake(): boolean {
    if (this.failures === null) return false;
    if (!this.isSlow()) void this.retry();
    else if (canAsk()) this.start();
    return true;
  }

  /** The person asks for a try now. */
  retryNow(): void {
    if (this.isSlow()) {
      if (!canAsk()) return;
      this.begin();
    }
    this.on.status('reconnecting');
    void this.retry();
  }

  cancel(): void {
    recordMobileDiagnostic('recovery', { code: 'cancel' });
    this.reset(null);
    this.on.status('idle');
  }

  private isSlow(): boolean {
    return this.failures !== null && this.failures >= RETRY_DELAYS_MS.length;
  }

  private begin(): void {
    this.reset(0);
    this.on.status('reconnecting');
  }

  private reset(failures: number | null): void {
    this.generation += 1;
    this.isAsking = false;
    this.failures = failures;
    this.stopWaiting();
  }

  /** Null when the recovery moved on before the answer came. */
  private async ask(): Promise<ReprobeOutcome | null> {
    const { generation } = this;
    this.isAsking = true;
    const outcome = await reprobeActiveConnection().catch((): ReprobeOutcome => 'unreachable');
    if (generation !== this.generation) return null;
    this.isAsking = false;
    return outcome;
  }

  private async retry(): Promise<void> {
    if (this.isAsking) return;
    this.stopWaiting();
    if (!canAsk()) return this.waitForRetry();
    const outcome = await this.ask();
    if (outcome === null || this.failures === null) return;
    if (outcome === 'unreachable') {
      this.failures += 1;
      if (this.failures === RETRY_DELAYS_MS.length) recordMobileDiagnostic('recovery', { code: 'exhausted' });
    }
    if (outcome === 'unreachable' || outcome === 'superseded') return this.waitForRetry();
    recordMobileDiagnostic('recovery', { code: 'end', detail: outcome });
    this.reset(null);
    this.on.status('idle');
    this.on.end(outcome);
  }

  private waitForRetry(): void {
    const failures = this.failures ?? 0;
    const isSlow = this.isSlow();
    this.on.status(failures === 0 ? 'reconnecting' : 'unreachable');
    if (!isSlow) recordMobileDiagnostic('recovery', { code: 'attempt', detail: String(failures + 1) });

    const retry = () => void this.retry();
    const wake = () => { if (canAsk()) retry(); };
    const timer = window.setTimeout(retry, isSlow || !canAsk() ? SLOW_RETRY_MS : RETRY_DELAYS_MS[failures]);
    // Slow retries keep to their minute; `wake` starts the quick ones over.
    if (!isSlow) {
      window.addEventListener('online', wake);
      document.addEventListener('visibilitychange', wake);
    }
    this.stopWaiting = () => {
      window.clearTimeout(timer);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
      this.stopWaiting = () => {};
    };
  }
}
