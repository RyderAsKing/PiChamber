import { createElement, lazy, useState, type ComponentType, type FunctionComponent } from 'react';

declare const __APP_VERSION__: string | undefined;

const RELOAD_STORAGE_KEY = 'pichamber:chunk-import-reload';
const RETRY_DELAY_MS = 250;
const RELOAD_GUARD_MS = 30_000;

const DYNAMIC_IMPORT_ERROR_PATTERNS = [
  /Importing a module script failed/i,
  /Failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /Loading chunk \S+ failed/i,
  /ChunkLoadError/i,
];

function readErrorText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}\n${error.message}\n${error.stack ?? ''}`;
  }

  if (typeof error === 'string') {
    return error;
  }

  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function isDynamicImportError(error: unknown): boolean {
  const text = readErrorText(error);
  return DYNAMIC_IMPORT_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

function reloadMarkerSignature(error: unknown): string {
  const appVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'unknown';
  return `${appVersion || 'unknown'}:${readErrorText(error).slice(0, 500)}`;
}

function scheduleReloadOnce(error: unknown): void {
  if (typeof window === 'undefined') return;

  const now = Date.now();
  const signature = reloadMarkerSignature(error);

  let marker: { signature?: unknown; timestamp?: unknown } | null = null;
  try {
    const rawMarker = window.sessionStorage.getItem(RELOAD_STORAGE_KEY);
    if (rawMarker) {
      try {
        marker = JSON.parse(rawMarker) as { signature?: unknown; timestamp?: unknown };
      } catch {
        marker = null;
      }
    }
  } catch {
    return;
  }

  const markerTimestamp = typeof marker?.timestamp === 'number' ? marker.timestamp : 0;
  if (marker?.signature === signature && now - markerTimestamp < RELOAD_GUARD_MS) {
    return;
  }

  try {
    window.sessionStorage.setItem(RELOAD_STORAGE_KEY, JSON.stringify({ signature, timestamp: now }));
  } catch {
    return;
  }

  window.setTimeout(() => {
    window.location.reload();
  }, 0);
}

export async function importWithChunkRecovery<T>(
  load: () => Promise<T>,
  options: { retries?: number } = {},
): Promise<T> {
  const retries = options.retries ?? 1;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await load();
    } catch (error) {
      lastError = error;
      if (!isDynamicImportError(error) || attempt >= retries) {
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)));
    }
  }

  if (isDynamicImportError(lastError)) {
    scheduleReloadOnce(lastError);
  }

  throw lastError;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- same bound as React.lazy
type AnyComponent = ComponentType<any>;

export type PreloadableComponent<T extends AnyComponent> = T & {
  /** Fetch and evaluate the chunk now. Resolves either way; opening retries a failure. */
  preload: () => Promise<void>;
};

/**
 * `React.lazy` with chunk recovery and a preload.
 *
 * A plain lazy component suspends the first time it renders even when its
 * module is already loaded, and React holds a suspended reveal back for up to
 * 300 ms after the last fallback. Every surface opened for the first time paid
 * that wait. Once the chunk has loaded, this renders the component directly
 * and never suspends.
 */
export const lazyWithChunkRecovery = <T extends AnyComponent>(
  load: () => Promise<{ default: T }>,
): PreloadableComponent<T> => {
  let loaded: T | null = null;
  const remember = (module: { default: T }) => {
    loaded = module.default;
    return module;
  };
  const makeLazy = () => lazy(() => importWithChunkRecovery(load).then(remember, (error: unknown) => {
    // React.lazy caches a rejection; the next mount gets a fresh one.
    LazyComponent = makeLazy();
    throw error;
  })) as unknown as AnyComponent;
  let LazyComponent = makeLazy();
  const Preloadable: FunctionComponent<Record<string, unknown>> = (props) => {
    // Fixed for the life of the instance: switching from the lazy wrapper to
    // the component itself would remount the surface and drop its state.
    const [Component] = useState<AnyComponent>(() => loaded ?? LazyComponent);
    return createElement(Component, props);
  };
  return Object.assign(Preloadable, {
    // No recovery here: it may reload the page, which only an open can justify.
    // The browser shares one import between a preload and an open.
    preload: () => load().then(remember).then(() => undefined, () => undefined),
  }) as unknown as PreloadableComponent<T>;
};
