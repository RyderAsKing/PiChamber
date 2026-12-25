/** Readers for JSON an extension wrote: a value of the wrong kind reads as missing. */

export const asRecord = (value: unknown): Record<string, unknown> | undefined => (
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
);

export const asString = (value: unknown): string | undefined => (
  typeof value === 'string' ? value : undefined
);

export const asFiniteNumber = (value: unknown): number | undefined => (
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
);

export const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined => (
  allowed.find((candidate) => candidate === value)
);
