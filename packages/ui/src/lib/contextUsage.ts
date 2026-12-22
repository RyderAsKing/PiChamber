import type { SessionMessageRecord } from '@/lib/chat/types';
import type { PiUsage } from '@/lib/pi/types';

export interface ContextUsage {
  /** What the newest answer with a token count reported. */
  usage: PiUsage;
  model: { providerID: string; modelID: string } | null;
  /** Tokens in the model's window: everything it was sent, without its own output. */
  tokens: number;
  /** 0 while the model's limit is unknown. */
  contextLimit: number;
  outputLimit: number;
  /** How full the window is, up to 999; null while the limit is unknown. */
  percentage: number | null;
  /** The share of what was sent that came from the prompt cache. */
  cacheHitPercent: number;
}

/** The newest answer Pi counted tokens for. An interrupted turn has none, so the one before it stands. */
export const latestUsage = (records: readonly SessionMessageRecord[]): Pick<ContextUsage, 'usage' | 'model'> | null => {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const { info } = records[index];
    const usage = info.usage as PiUsage | undefined;
    if (usage && usage.input + usage.cacheRead + usage.cacheWrite > 0) {
      return { usage, model: (info.model as ContextUsage['model'] | undefined) ?? null };
    }
  }
  return null;
};

export const measureContext = (
  { usage, model }: Pick<ContextUsage, 'usage' | 'model'>,
  contextLimit: number,
  outputLimit: number,
): ContextUsage => {
  const tokens = usage.input + usage.cacheRead + usage.cacheWrite;
  return {
    usage,
    model,
    tokens,
    contextLimit,
    outputLimit,
    percentage: contextLimit > 0 ? Math.min(999, (tokens / contextLimit) * 100) : null,
    cacheHitPercent: (usage.cacheRead / tokens) * 100,
  };
};

export const formatTokens = (tokens: number): string => {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
};
