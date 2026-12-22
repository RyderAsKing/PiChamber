import type { PiModelRef, PiThinkingLevel } from './types';

/** Pi thinking-level order. Keep in sync with `packages/web/server/lib/pi/thinking-levels.js`. */
const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly PiThinkingLevel[];

export const PI_THINKING_LEVEL_LABELS: Record<PiThinkingLevel, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

export const isPiThinkingLevel = (value: unknown): value is PiThinkingLevel => (
  (PI_THINKING_LEVELS as readonly unknown[]).includes(value)
);

export const parsePiThinkingLevel = (value: unknown): PiThinkingLevel | null => (
  isPiThinkingLevel(value) ? value : null
);

/** `requested`, or the next level above it that the model has, or else the next below. */
const clampThinkingLevel = (supported: readonly PiThinkingLevel[], requested: PiThinkingLevel): PiThinkingLevel => {
  const index = PI_THINKING_LEVELS.indexOf(requested);
  const nearest = [...PI_THINKING_LEVELS.slice(index), ...PI_THINKING_LEVELS.slice(0, index).reverse()];
  return nearest.find((level) => supported.includes(level)) ?? 'off';
};

export const catalogThinkingLevels = (model: {
  thinkingLevels?: unknown;
  reasoning?: unknown;
} | null | undefined): PiThinkingLevel[] => {
  if (Array.isArray(model?.thinkingLevels) && model.thinkingLevels.length > 0) {
    const catalog = model.thinkingLevels;
    const levels = PI_THINKING_LEVELS.filter((level) => catalog.includes(level));
    return levels.length > 0 ? levels : ['off'];
  }
  if (model?.reasoning === true) {
    return PI_THINKING_LEVELS.filter((level) => level !== 'xhigh' && level !== 'max');
  }
  return ['off'];
};

export const modelHasConfigurableThinking = (levels: readonly string[]): boolean => (
  levels.some((level) => level !== 'off' && isPiThinkingLevel(level))
);

export const configurableThinkingLevels = (
  model: Parameters<typeof catalogThinkingLevels>[0],
): PiThinkingLevel[] => {
  const levels = catalogThinkingLevels(model);
  return modelHasConfigurableThinking(levels) ? levels : [];
};

export const thinkingLevelLabel = (level: string | undefined): string => {
  if (!level) return 'Default';
  if (isPiThinkingLevel(level)) return PI_THINKING_LEVEL_LABELS[level];
  return `${level.charAt(0).toUpperCase()}${level.slice(1)}`;
};

/** Snap a 0–1 track ratio onto a discrete tick. */
export const nearestDiscreteIndex = (ratio: number, count: number): number => {
  if (count <= 1) return 0;
  if (!Number.isFinite(ratio)) return 0;
  return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
};

/**
 * Cycle Default plus the model's thinking levels.
 * Unknown/unset current values start at Default.
 */
export const cycleThinkingLevel = (
  levels: readonly string[],
  current: string | undefined,
  direction: 1 | -1,
): PiThinkingLevel | undefined => {
  const available = levels.filter(isPiThinkingLevel);
  if (!modelHasConfigurableThinking(available)) return undefined;
  const options: Array<PiThinkingLevel | undefined> = [undefined, ...available];
  const currentLevel = isPiThinkingLevel(current) && available.includes(current) ? current : undefined;
  const index = options.indexOf(currentLevel);
  return options[(index + direction + options.length) % options.length];
};

const asModelRef = (model?: PiModelRef | null): PiModelRef | undefined => {
  const providerId = model?.providerId.trim();
  const modelId = model?.modelId.trim();
  return providerId && modelId ? { providerId, modelId } : undefined;
};

export const thinkingModelKey = (model?: PiModelRef | null): string | undefined => {
  const ref = asModelRef(model);
  return ref && `${ref.providerId}/${ref.modelId}`;
};

interface ThinkingDefaults {
  defaultThinkingByModel?: Record<string, string>;
  defaultThinking?: string;
}

const modelDefault = (model: PiModelRef | null | undefined, { defaultThinkingByModel }: ThinkingDefaults) => (
  parsePiThinkingLevel(defaultThinkingByModel?.[thinkingModelKey(model) ?? ''])
);

export const resolveCreateThinking = (options: ThinkingDefaults & {
  thinking?: PiThinkingLevel;
  model?: PiModelRef | null;
}): PiThinkingLevel | undefined => (
  options.thinking ?? modelDefault(options.model, options) ?? parsePiThinkingLevel(options.defaultThinking) ?? undefined
);

export const resolveComposerThinkingForModel = (options: ThinkingDefaults & PiModelRef & {
  thinkingLevels?: unknown;
  reasoning?: unknown;
  previousThinking?: string;
}): PiThinkingLevel | undefined => {
  const levels = configurableThinkingLevels(options);
  const requested = modelDefault(options, options)
    ?? parsePiThinkingLevel(options.previousThinking)
    ?? parsePiThinkingLevel(options.defaultThinking);
  return levels.length > 0 && requested ? clampThinkingLevel(levels, requested) : undefined;
};

/**
 * Model/thinking an existing Pi session is on. The daemon's live
 * `session.model` / `session.thinking` win: they are what the next prompt
 * runs on, and Pi restores them from the branch when a chat is reopened.
 * The latest assistant turn only fills gaps. It can name a model the session
 * has left (a revert, a failed turn, a switch not yet prompted on), and a
 * send that compared the composer against it would skip the model switch.
 */
export const resolveExistingSessionComposerSelection = (session: {
  model?: PiModelRef | null;
  thinking?: unknown;
  messages?: Iterable<{
    role?: string;
    createdAt?: number;
    model?: PiModelRef | null;
    thinkingLevel?: unknown;
  }>;
}): { model?: PiModelRef; thinking?: PiThinkingLevel } => {
  let model: PiModelRef | undefined;
  let thinking: PiThinkingLevel | undefined;
  let newest = -Infinity;
  for (const message of session.messages ?? []) {
    if (message.role !== 'assistant') continue;
    const messageModel = asModelRef(message.model);
    const messageThinking = parsePiThinkingLevel(message.thinkingLevel) ?? undefined;
    const createdAt = message.createdAt ?? 0;
    if ((!messageModel && !messageThinking) || createdAt < newest) continue;
    [model, thinking, newest] = [messageModel, messageThinking, createdAt];
  }
  return {
    model: asModelRef(session.model) ?? model,
    thinking: parsePiThinkingLevel(session.thinking) ?? thinking,
  };
};
