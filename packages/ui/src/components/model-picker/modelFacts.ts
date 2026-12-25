import type { IconName } from '@/components/icon/icons';
import { formatTokens } from '@/lib/contextUsage';
import type { ModelMetadata } from '@/types';

type LabelledIcon = { icon: IconName; label: string };
type Fact = { label: string; value: string | LabelledIcon[] };

const MODALITIES: Record<string, LabelledIcon> = {
  text: { icon: 'text', label: 'Text' },
  image: { icon: 'file-image', label: 'Image' },
  video: { icon: 'file-video', label: 'Video' },
  audio: { icon: 'file-music', label: 'Audio' },
  pdf: { icon: 'file-pdf', label: 'PDF' },
};

const capabilities = (metadata: ModelMetadata | undefined): LabelledIcon[] => [
  ...(metadata?.tool_call ? [{ icon: 'tools', label: 'Tool calling' } as const] : []),
  ...(metadata?.reasoning ? [{ icon: 'brain-ai-3', label: 'Reasoning' } as const] : []),
];

const modalities = (names?: string[]) => [...new Set(names?.map((name) => name.trim().toLowerCase()))].flatMap((name) => MODALITIES[name] ?? []);

/** What the model can do and read or make, each once. */
export const modelIcons = (metadata: ModelMetadata | undefined): LabelledIcon[] => [
  ...capabilities(metadata),
  ...modalities([...(metadata?.modalities?.input ?? []), ...(metadata?.modalities?.output ?? [])]),
];

const cost = (dollars?: number) => dollars?.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });

/** Reads "2026-01" and "2026-01-15" as they are written, not in the reader's time zone. */
const date = (text?: string) => {
  const time = Date.parse(text ?? '');
  if (!text || Number.isNaN(time)) return text;
  return new Date(time).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', ...(/^\d{4}-\d{2}$/.test(text) ? {} : { day: 'numeric' }) });
};

/** What is known about a model, in the order a person asks. */
export const modelFacts = (metadata: ModelMetadata | undefined): Fact[] => [
  { label: 'Capabilities', value: capabilities(metadata) },
  { label: 'Input', value: modalities(metadata?.modalities?.input) },
  { label: 'Output', value: modalities(metadata?.modalities?.output) },
  { label: 'Context limit', value: metadata?.limit?.context ? formatTokens(metadata.limit.context) : '' },
  { label: 'Output limit', value: metadata?.limit?.output ? formatTokens(metadata.limit.output) : '' },
  { label: 'Input, per 1M tokens', value: cost(metadata?.cost?.input) ?? '' },
  { label: 'Output, per 1M tokens', value: cost(metadata?.cost?.output) ?? '' },
  { label: 'Cache read, per 1M tokens', value: cost(metadata?.cost?.cache_read) ?? '' },
  { label: 'Cache write, per 1M tokens', value: cost(metadata?.cost?.cache_write) ?? '' },
  { label: 'Knowledge', value: date(metadata?.knowledge) ?? '' },
  { label: 'Released', value: date(metadata?.release_date) ?? '' },
].filter(({ value }) => value.length > 0);
