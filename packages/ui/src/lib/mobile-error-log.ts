import { isCapacitorApp } from '@/lib/platform';
import { getSafeStorage } from '@/stores/utils/safeStorage';

const STORAGE_KEY = 'pichamber.mobile.diagnostics.v1';
const MAX_ENTRIES = 300;
const MAX_DETAIL_LENGTH = 240;
const PERSIST_DEBOUNCE_MS = 1000;
const EXPORT_FILE_NAME = 'pichamber-mobile-diagnostics.json';

type MobileDiagnosticEntry = {
  at: string;
  category: string;
  code?: string;
  status?: number;
  detail?: string;
};

let entries: MobileDiagnosticEntry[] = [];
let loadedFromStorage = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let captureInstalled = false;

const redactDetail = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  const text = String(value)
    .replace(/(?:authorization|proxy-authorization)\s*:\s*bearer\s+[^\s,;]+/gi, 'authorization=[redacted]')
    .replace(
      /\b(bearer|token|password|secret|api[-_]?key)\b(?:\s*[:=]\s*|\s+)[^\s,;]+/gi,
      '$1=[redacted]',
    )
    .replace(/(?:https?|wss?):\/\/[^\s"'`]+/gi, '[url]')
    .replace(/(?:[A-Za-z]:[\\/]|\/(?:home|Users|data|storage|private|var)\/)[^\s"'`]+/g, '[path]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DETAIL_LENGTH);
  return text || undefined;
};

const errorFields = (error: unknown): Pick<MobileDiagnosticEntry, 'code' | 'status' | 'detail'> => {
  if (!error || typeof error !== 'object') return { detail: redactDetail(error) };
  const { name, message, code, status } = error as Record<string, unknown>;
  return {
    code: typeof code === 'string' ? code : undefined,
    status: typeof status === 'number' ? status : undefined,
    detail: redactDetail(message ?? name),
  };
};

const isEntry = (value: unknown): value is MobileDiagnosticEntry => {
  const entry = value as Partial<MobileDiagnosticEntry> | null;
  return typeof entry?.at === 'string' && typeof entry.category === 'string';
};

const ensureLoaded = (): void => {
  if (loadedFromStorage) return;
  loadedFromStorage = true;
  try {
    const saved: unknown = JSON.parse(getSafeStorage().getItem(STORAGE_KEY) ?? '[]');
    if (Array.isArray(saved)) entries = saved.filter(isEntry).slice(-MAX_ENTRIES);
  } catch {
    // Malformed JSON: start empty.
  }
};

export const flushMobileDiagnostics = (): void => {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  ensureLoaded();
  getSafeStorage().setItem(STORAGE_KEY, JSON.stringify(entries));
};

export const recordMobileDiagnostic = (
  category: string,
  fields: { code?: string; status?: number; detail?: unknown } = {},
): void => {
  if (!isCapacitorApp()) return;
  ensureLoaded();
  const entry: MobileDiagnosticEntry = {
    at: new Date().toISOString(),
    category: category.slice(0, 80),
    code: redactDetail(fields.code),
    status: Number.isFinite(fields.status) ? fields.status : undefined,
    detail: redactDetail(fields.detail),
  };
  entries = [...entries, entry].slice(-MAX_ENTRIES);
  saveTimer ??= setTimeout(flushMobileDiagnostics, PERSIST_DEBOUNCE_MS);
};

export const recordMobileDiagnosticError = (category: string, error: unknown): void => {
  recordMobileDiagnostic(category, errorFields(error));
};

export const buildMobileErrorLog = (): string => {
  ensureLoaded();
  return JSON.stringify({
    format: 'pichamber-mobile-diagnostics-v1',
    generatedAt: new Date().toISOString(),
    platform: navigator.userAgent,
    entries,
  }, null, 2);
};

export type MobileErrorLogExportResult = 'shared' | 'downloaded' | 'copied';

export const exportMobileErrorLog = async (): Promise<MobileErrorLogExportResult> => {
  const text = buildMobileErrorLog();
  // Loaded lazily so this always-imported module stays free of Capacitor plugins.
  const { isShareCancelledError, saveOrShareFile } = await import('@/lib/nativeFileSave');
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({
        title: 'PiChamber mobile diagnostics',
        text,
      });
      return 'shared';
    } catch (error) {
      if (isShareCancelledError(error)) {
        throw new Error('Diagnostics export was cancelled');
      }
    }
  }

  // Android WebView has no navigator.share; use the native share sheet.
  const capacitor = (window as typeof window & { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  if (capacitor?.getPlatform?.() === 'android') {
    try {
      await saveOrShareFile({
        filename: EXPORT_FILE_NAME,
        mimeType: 'application/json',
        data: text,
        intent: 'share',
      });
      return 'shared';
    } catch {
      // Older native build without the plugin: fall back to the clipboard.
    }
  }

  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return 'copied';
  }

  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = EXPORT_FILE_NAME;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
  return 'downloaded';
};

export const startMobileErrorLogCapture = (): (() => void) => {
  if (!isCapacitorApp() || captureInstalled) return () => {};
  captureInstalled = true;
  recordMobileDiagnostic('app-launch', { code: 'start' });

  const handleError = (event: ErrorEvent) => {
    recordMobileDiagnostic('window-error', {
      code: event.error?.name,
      detail: event.message,
    });
  };
  const handleRejection = (event: PromiseRejectionEvent) => {
    recordMobileDiagnosticError('unhandled-rejection', event.reason);
  };
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      flushMobileDiagnostics();
    }
  };

  window.addEventListener('error', handleError);
  window.addEventListener('unhandledrejection', handleRejection);
  window.addEventListener('pagehide', flushMobileDiagnostics);
  document.addEventListener('visibilitychange', handleVisibilityChange);

  return () => {
    window.removeEventListener('error', handleError);
    window.removeEventListener('unhandledrejection', handleRejection);
    window.removeEventListener('pagehide', flushMobileDiagnostics);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    flushMobileDiagnostics();
    captureInstalled = false;
  };
};

export const __resetMobileErrorLogForTests = (): void => {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  entries = [];
  loadedFromStorage = false;
  captureInstalled = false;
};
