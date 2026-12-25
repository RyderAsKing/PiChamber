import type { TerminalAPI, TerminalError, TerminalHandlers, TerminalStreamEvent } from '@/lib/api/types';
import { settle } from '@/test-kit/page';

/** A server's shells: each session has a sequence of output and whoever is listening to it. */
export class FakeShells implements TerminalAPI {
  listeners = new Map<string, TerminalHandlers>();
  open: string[] = [];
  log: string[] = [];
  failing: string | null = null;
  /** What the server says of every shell. */
  atPrompt: boolean | null = false;
  held: Promise<void> | undefined;
  private started = 0;

  private async start() {
    await this.held;
    if (this.failing) throw new Error(this.failing);
    const sessionId = `shell-${(this.started += 1)}`;
    this.open.push(sessionId);
    return { sessionId, cols: 80, rows: 24, status: 'running' as const };
  }
  createSession = async ({ cwd }: { cwd: string }) => { this.log.push(`start in ${cwd}`); return this.start(); };
  restartSession = async (old: string) => { const next = await this.start(); await this.close(old); return next; };
  connect = (sessionId: string, handlers: TerminalHandlers) => {
    this.listeners.set(sessionId, handlers);
    return { close: () => { if (this.listeners.get(sessionId) === handlers) this.listeners.delete(sessionId); } };
  };
  sendInput = async (sessionId: string, data: string) => { this.log.push(`${sessionId} < ${JSON.stringify(data)}`); };
  isAtPrompt = async () => this.atPrompt;
  resize = async ({ sessionId, cols, rows }: { sessionId: string; cols: number; rows: number }) => { this.log.push(`${sessionId} ${cols}x${rows}`); };
  listShells = async () => [];
  updateAppearance = async () => undefined;
  forceKill = async ({ sessionId }: { sessionId?: string }) => { this.log.push(`${sessionId} killed`); };
  close = async (sessionId: string) => { this.open = this.open.filter((open) => open !== sessionId); };

  send = (sessionId: string, event: TerminalStreamEvent) => settle(() => this.listeners.get(sessionId)!.onEvent(event));
  fail = (sessionId: string, message: string, code?: string) =>
    settle(() => this.listeners.get(sessionId)!.onError!(Object.assign(new Error(message), { code }) as TerminalError, true));
  /** What was asked since the last look. */
  asked = () => this.log.splice(0);
}
