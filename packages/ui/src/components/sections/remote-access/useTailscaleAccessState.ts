import * as React from 'react';

import {
  getTailscaleStatus,
  retryTailscale,
  updateTailscaleConfig,
  type TailscaleConfig,
  type TailscaleHttpsPort,
  type TailscaleStatus,
} from '@/lib/tailscale';
import { getTailscaleModeValue, getTailscalePollIntervalMs, type TailscaleModeValue } from './tailscaleViewModel';

const messageOf = (cause: unknown, fallback: string): string => {
  if (!(cause instanceof Error)) return fallback;
  const { code } = cause as { code?: unknown };
  if (typeof code === 'string') return `${cause.message} (${code})`;
  return /fetch|network|load failed/i.test(cause.message) ? `${cause.message} Check your connection and try again.` : cause.message;
};

/**
 * Tailscale's status on the server, read on opening and polled while the page
 * is visible. A read that fails keeps the last status, or reports `loadError`
 * when there is none: it is never shown as Off. Only the newest request may
 * change what is shown, so a slow read cannot undo a change made after it.
 */
export const useTailscaleAccessState = () => {
  const [status, setStatus] = React.useState<TailscaleStatus | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [isSaving, setIsSaving] = React.useState(false);
  const [pendingMode, setPendingMode] = React.useState<TailscaleModeValue | null>(null);
  const [confirmPublicOpen, setConfirmPublicOpen] = React.useState(false);
  const newestRef = React.useRef(0);

  const ask = React.useCallback(async (request: () => Promise<TailscaleStatus>, onError: (cause: unknown) => void) => {
    const ticket = ++newestRef.current;
    const isNewest = () => newestRef.current === ticket;
    try {
      const next = await request();
      if (isNewest()) {
        setStatus(next);
        setLoadError(null);
      }
    } catch (cause) {
      if (isNewest()) onError(cause);
    }
    return isNewest();
  }, []);

  const load = React.useCallback(
    () => ask(getTailscaleStatus, (cause) => setLoadError(messageOf(cause, 'Failed to load Tailscale status'))),
    [ask],
  );

  React.useEffect(() => {
    void load();
    return () => {
      newestRef.current += 1;
    };
  }, [load]);

  const interval = getTailscalePollIntervalMs(status);
  React.useEffect(() => {
    if (isSaving) return;
    const loadIfVisible = () => {
      if (document.visibilityState !== 'hidden') void load();
    };
    const timer = window.setInterval(loadIfVisible, interval);
    document.addEventListener('visibilitychange', loadIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', loadIfVisible);
    };
  }, [load, interval, isSaving]);

  const change = async (request: () => Promise<TailscaleStatus>, mode: TailscaleModeValue | null = null) => {
    if (isSaving) return;
    setIsSaving(true);
    setPendingMode(mode);
    setActionError(null);
    if (!(await ask(request, (cause) => setActionError(messageOf(cause, 'Failed to update Tailscale'))))) return;
    setIsSaving(false);
    setPendingMode(null);
  };
  const save = (patch: Partial<TailscaleConfig>, mode?: TailscaleModeValue) => void change(() => updateTailscaleConfig(patch), mode);

  return {
    status,
    loadError,
    actionError,
    isSaving,
    pendingMode,
    confirmPublicOpen,
    /** Public asks first, each time it is switched on. */
    setMode: (mode: TailscaleModeValue) => {
      if (!status || mode === getTailscaleModeValue(status)) return;
      if (mode === 'public') setConfirmPublicOpen(true);
      else save(mode === 'off' ? { enabled: false } : { enabled: true, mode }, mode);
    },
    confirmPublic: () => {
      setConfirmPublicOpen(false);
      save({ enabled: true, mode: 'public' }, 'public');
    },
    cancelPublicConfirm: () => setConfirmPublicOpen(false),
    setPort: (httpsPort: TailscaleHttpsPort) => {
      if (status?.config.httpsPort !== httpsPort) save({ httpsPort });
    },
    retryNow: () => void change(retryTailscale),
    reload: () => {
      setLoadError(null);
      void load();
    },
  };
};
