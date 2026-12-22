import type { Message } from '@/lib/chat/types';
import {
  isLikelyProviderAuthFailure,
  PROVIDER_AUTH_FAILURE_MESSAGE,
} from '@/lib/messages/providerAuthError';

interface AssistantError {
  /** Markdown. */
  text: string;
  /** `plain` is a line of small print, for what the user did on purpose. */
  variant: 'error' | 'info' | 'plain';
}

const info = (text: string): AssistantError => ({ text, variant: 'info' });
const error = (text: string): AssistantError => ({ text, variant: 'error' });

const numberOf = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);
const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const describeCompaction = (data: Record<string, unknown>): AssistantError => {
  const detail = textOf(data.message) ? `\n\`${textOf(data.message)}\`` : '';
  switch (data.phase) {
    case 'running':
      return info(data.reason === 'threshold'
        ? 'Context is nearly full. Compacting automatically...'
        : data.reason === 'overflow'
          ? 'Context limit reached. Compacting before retrying...'
          : 'Compacting session context...');
    case 'retrying': {
      const [attempt, attempts] = [numberOf(data.attempt), numberOf(data.maxAttempts)];
      return info(`Compaction failed temporarily. Retrying${attempt && attempts ? ` (${attempt}/${attempts})` : ''}...${detail}`);
    }
    case 'completed': {
      const [before, after] = [numberOf(data.tokensBefore), numberOf(data.estimatedTokensAfter)];
      const reduction = before !== undefined && after !== undefined
        ? `\n${before.toLocaleString()} → approximately ${after.toLocaleString()} tokens`
        : '';
      return info(`Session compacted${reduction}${data.willRetry === true ? '\nRetrying the interrupted turn.' : ''}`);
    }
    case 'aborted':
      return info('Compaction stopped.');
    default:
      return error(`Compaction failed.${detail}`);
  }
};

/** What an answer says when it failed, is retried, or stands for a compaction. */
export const getAssistantError = (message: Message): AssistantError | undefined => {
  const raw = message.error as { name?: unknown; message?: unknown; data?: Record<string, unknown> } | undefined;
  const detail = textOf(raw?.data?.message) || textOf(raw?.message) || textOf(raw?.name);
  if (!detail) return undefined;

  if (raw?.name === 'SessionRetry') return info(`Retrying after an error:\n\`${detail}\``);
  if (raw?.name === 'SessionCompaction') return describeCompaction(raw.data ?? {});
  if (raw?.name === 'TURN_STOPPED') return { text: 'Stopped', variant: 'plain' };
  if (raw?.name === 'SESSION_INTERRUPTED') return error('Pi quit before this answer was finished.');
  if (isLikelyProviderAuthFailure(detail)) return error(PROVIDER_AUTH_FAILURE_MESSAGE);
  return error(`Failed to send message with error:\n\`${detail}\``);
};
