import React from 'react';
import { browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { toast } from '@/components/ui';
import { getRuntimeExtraHeadersSync, subscribeRuntimeAuthExpired } from '@/lib/runtime-auth';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { isDesktopShell } from '@/lib/desktop';
import {
  authenticateWithPasskey,
  cancelPasskeyCeremony,
  defaultPasskeyStatus,
  fetchPasskeyStatus,
  isPasskeyCeremonyAbort,
  type PasskeyStatus,
  registerCurrentDevicePasskey,
} from '@/lib/passkeys';
import {
  applyDesktopClientToken,
  captureRuntimeIdentity,
  desktopClientAuthMetadata,
  fetchSessionStatus,
  isRuntimeIdentityActive,
  issueDesktopClientToken,
  issueDesktopClientTokenViaShell,
  readStoredTrustDevice,
  shouldIssueDesktopClientToken,
  shouldUseDesktopShellPasswordLogin,
  submitPassword,
  TRANSIENT_RETRY_BASE_DELAY_MS,
  TRANSIENT_RETRY_MAX_ATTEMPTS,
  TRUST_DEVICE_STORAGE_KEY,
  type GateState,
} from './sessionAuthHelpers';
import { errorMessage as describeError } from '@/lib/errorMessage';

export function useSessionAuthGateController() {
  const showHostSwitcher = React.useMemo(() => isDesktopShell(), []);
  const [state, setState] = React.useState<GateState>('pending');
  const [password, setPassword] = React.useState('');
  const [isSubmitting, setIsSubmitting] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState('');
  const [retryAfter, setRetryAfter] = React.useState<number | undefined>(undefined);
  const [isTunnelLocked, setIsTunnelLocked] = React.useState(false);
  const [passkeyStatus, setPasskeyStatus] = React.useState<PasskeyStatus>(defaultPasskeyStatus);
  const [supportsPasskeys] = React.useState(() => window.isSecureContext && browserSupportsWebAuthn());
  const [isPasskeyBusy, setIsPasskeyBusy] = React.useState(false);
  const [trustDevice, setTrustDevice] = React.useState<boolean>(() => readStoredTrustDevice());
  // Unlock with the password, then register a passkey for this device: the
  // server only registers one for a signed-in session.
  const [addPasskey, setAddPasskey] = React.useState(false);
  // A remote desktop host signs in through the shell and returns before
  // enrollment, so it is not offered there.
  const canAddPasskeyAfterUnlock = supportsPasskeys && !shouldUseDesktopShellPasswordLogin();
  const [activePasskeyAction, setActivePasskeyAction] = React.useState<'auth' | 'register' | null>(null);
  const passwordInputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    window.localStorage.setItem(TRUST_DEVICE_STORAGE_KEY, trustDevice ? 'true' : 'false');
  }, [trustDevice]);

  const refreshPasskeyStatus = React.useCallback(async (runtime = captureRuntimeIdentity()) => {
    try {
      const nextStatus = await fetchPasskeyStatus();
      if (isRuntimeIdentityActive(runtime)) {
        setPasskeyStatus(nextStatus);
      }
      return nextStatus;
    } catch {
      if (isRuntimeIdentityActive(runtime)) {
        setPasskeyStatus(defaultPasskeyStatus);
      }
      return defaultPasskeyStatus;
    }
  }, []);

  const transientRetryAttemptRef = React.useRef(0);
  const transientRetryTimerRef = React.useRef<number | null>(null);
  const checkStatusRef = React.useRef<(() => Promise<void>) | null>(null);

  const clearTransientRetry = React.useCallback(() => {
    if (transientRetryTimerRef.current !== null) {
      window.clearTimeout(transientRetryTimerRef.current);
      transientRetryTimerRef.current = null;
    }
  }, []);

  const resetTransientRetry = React.useCallback(() => {
    transientRetryAttemptRef.current = 0;
    clearTransientRetry();
  }, [clearTransientRetry]);

  const scheduleTransientRetry = React.useCallback((): boolean => {
    if (transientRetryAttemptRef.current >= TRANSIENT_RETRY_MAX_ATTEMPTS) return false;
    transientRetryAttemptRef.current += 1;
    clearTransientRetry();
    transientRetryTimerRef.current = window.setTimeout(() => {
      transientRetryTimerRef.current = null;
      void checkStatusRef.current?.();
    }, TRANSIENT_RETRY_BASE_DELAY_MS * transientRetryAttemptRef.current);
    return true;
  }, [clearTransientRetry]);

  React.useEffect(() => clearTransientRetry, [clearTransientRetry]);

  const checkStatus = React.useCallback(async () => {
    const runtime = captureRuntimeIdentity();
    setState((prev) => (prev === 'authenticated' ? prev : 'pending'));
    try {
      const [response, latestPasskeyStatus] = await Promise.all([
        fetchSessionStatus(),
        refreshPasskeyStatus(runtime),
      ]);
      const data = (await response.json().catch(() => null)) as { tunnelLocked?: boolean; retryAfter?: number } | null;

      if (!isRuntimeIdentityActive(runtime)) {
        return;
      }

      if (response.ok) {
        resetTransientRetry();
        setState('authenticated');
        setIsTunnelLocked(false);
        setErrorMessage('');
        setRetryAfter(undefined);
        return;
      }
      if (response.status === 401) {
        resetTransientRetry();
        setIsTunnelLocked(data?.tunnelLocked === true);
        setPasskeyStatus(latestPasskeyStatus);
        setState('locked');
        setRetryAfter(undefined);
        return;
      }
      if (response.status === 429) {
        resetTransientRetry();
        setRetryAfter(data?.retryAfter);
        setIsTunnelLocked(false);
        setState('rate-limited');
        return;
      }
      if (scheduleTransientRetry()) return;
      setState('error');
      setIsTunnelLocked(false);
    } catch (error) {
      if (!isRuntimeIdentityActive(runtime)) {
        return;
      }
      console.warn('Failed to check session status:', error);
      // The app signs in to a remote server itself, which may work where the page's own request did not.
      if (shouldUseDesktopShellPasswordLogin()) {
        setState('locked');
        setRetryAfter(undefined);
        setIsTunnelLocked(false);
        return;
      }
      if (scheduleTransientRetry()) return;
      setState('error');
      setIsTunnelLocked(false);
    }
  }, [refreshPasskeyStatus, resetTransientRetry, scheduleTransientRetry]);

  React.useEffect(() => {
    checkStatusRef.current = checkStatus;
  }, [checkStatus]);

  React.useEffect(() => {
    void checkStatus();
  }, [checkStatus]);

  React.useEffect(() => {
    // Long-lived transports stop retrying on a known authorization failure
    // and notify this gate. Re-check the session status so the mounted flow
    // (password/passkey unlock) takes over; local UI state is preserved.
    return subscribeRuntimeAuthExpired(() => {
      resetTransientRetry();
      void checkStatus();
    });
  }, [checkStatus, resetTransientRetry]);

  React.useEffect(() => {
    return subscribeRuntimeEndpointChanged(() => {
      cancelPasskeyCeremony();
      setPassword('');
      setErrorMessage('');
      setRetryAfter(undefined);
      setIsTunnelLocked(false);
      setIsSubmitting(false);
      setActivePasskeyAction(null);
      setIsPasskeyBusy(false);
      resetTransientRetry();
      setState('pending');
      void checkStatus();
    });
  }, [checkStatus, resetTransientRetry]);

  React.useEffect(() => {
    if (state === 'locked' && passwordInputRef.current) {
      passwordInputRef.current.focus();
      passwordInputRef.current.select();
    }
  }, [state]);

  const registerPasskeyForCurrentSession = React.useCallback(async () => {
    const runtime = captureRuntimeIdentity();
    setActivePasskeyAction('register');
    setIsPasskeyBusy(true);
    try {
      await registerCurrentDevicePasskey();
    } finally {
      if (isRuntimeIdentityActive(runtime)) {
        setActivePasskeyAction(null);
        setIsPasskeyBusy(false);
      }
    }
    if (!isRuntimeIdentityActive(runtime)) return;
    await refreshPasskeyStatus(runtime);
  }, [refreshPasskeyStatus]);

  const cancelActivePasskey = React.useCallback(() => {
    cancelPasskeyCeremony();
    setActivePasskeyAction(null);
    setIsPasskeyBusy(false);
  }, []);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isTunnelLocked || !password || isSubmitting) return;
    if (isPasskeyBusy) cancelActivePasskey();

    const runtime = captureRuntimeIdentity();
    const requestHeaders = getRuntimeExtraHeadersSync();
    const refusePassword = () => {
      setErrorMessage('Incorrect password. Try again.');
      setState('locked');
    };
    const limitAttempts = (seconds?: number) => {
      setRetryAfter(seconds);
      setState('rate-limited');
    };
    const askShell = () => issueDesktopClientTokenViaShell(password, trustDevice, runtime, requestHeaders);
    /** Signs in to a remote server through the desktop app. True once that has an outcome. */
    const signInThroughShell = async (): Promise<boolean> => {
      if (!shouldUseDesktopShellPasswordLogin()) return false;
      const login = await askShell();
      if (!isRuntimeIdentityActive(runtime)) return true;
      if (login?.token) {
        setPassword('');
        if (await applyDesktopClientToken(login.token, runtime, requestHeaders)) setState('authenticated');
        return true;
      }
      if (login?.status === 401) refusePassword();
      else if (login?.status === 429) limitAttempts();
      else return false;
      return true;
    };

    setIsSubmitting(true);
    setErrorMessage('');
    try {
      if (await signInThroughShell()) return;

      const response = await submitPassword(password, trustDevice);
      if (!isRuntimeIdentityActive(runtime)) return;
      if (response.status === 401) return refusePassword();
      if (response.status === 429) {
        const data = await response.json().catch(() => ({}));
        return limitAttempts(data.retryAfter);
      }
      if (!response.ok) {
        setState('error');
        return;
      }

      const payload = (await response.json().catch(() => null)) as { clientToken?: unknown } | null;
      if (!isRuntimeIdentityActive(runtime)) return;
      if (shouldIssueDesktopClientToken()) {
        const granted = typeof payload?.clientToken === 'string' ? payload.clientToken.trim() : '';
        const fromShell = granted ? '' : (await askShell())?.token;
        if (!isRuntimeIdentityActive(runtime)) return;
        const clientToken = granted || fromShell || (await issueDesktopClientToken());
        if (!isRuntimeIdentityActive(runtime)) return;
        if (clientToken && !(await applyDesktopClientToken(clientToken, runtime, requestHeaders))) return;
      }
      setPassword('');
      if (addPasskey && canAddPasskeyAfterUnlock) {
        // One attempt per checked box, whatever its outcome: a later
        // unlock on this screen does not enroll again unless asked.
        setAddPasskey(false);
        try {
          await registerPasskeyForCurrentSession();
          if (!isRuntimeIdentityActive(runtime)) return;
          toast.success('Passkey added');
        } catch (error) {
          // The endpoint changed mid-ceremony; its own reset owns the gate.
          if (!isRuntimeIdentityActive(runtime)) return;
          if (isPasskeyCeremonyAbort(error)) toast.message('Passkey setup canceled');
          else toast.error(describeError(error, 'Passkey setup failed.'));
        }
      }
      setState('authenticated');
    } catch (error) {
      if (!isRuntimeIdentityActive(runtime)) return;
      console.warn('Failed to submit UI password:', error);
      if (!(await signInThroughShell())) setState('error');
    } finally {
      if (isRuntimeIdentityActive(runtime)) {
        setIsSubmitting(false);
      }
    }
  };

  const handlePasskeyUnlock = React.useCallback(async () => {
    if (isSubmitting || !supportsPasskeys) {
      return;
    }

    if (isPasskeyBusy) {
      cancelActivePasskey();
      return;
    }

    setIsPasskeyBusy(true);
    setActivePasskeyAction('auth');
    setErrorMessage('');
    const runtime = captureRuntimeIdentity();
    const requestHeaders = getRuntimeExtraHeadersSync();

    try {
      const payload = await authenticateWithPasskey(trustDevice, {
        issueClientToken: shouldIssueDesktopClientToken(),
        clientLabel: 'PiChamber Desktop',
        ...desktopClientAuthMetadata(),
      });
      if (!isRuntimeIdentityActive(runtime)) return;
      if (typeof payload?.clientToken === 'string' && payload.clientToken.trim()) {
        const clientToken = payload.clientToken.trim();
        if (!(await applyDesktopClientToken(clientToken, runtime, requestHeaders))) return;
      }
      setIsTunnelLocked(false);
      setState('authenticated');
    } catch (error) {
      if (!isRuntimeIdentityActive(runtime)) return;
      if (isPasskeyCeremonyAbort(error)) {
        return;
      }
      const message = describeError(error, 'Passkey sign-in failed.');
      setErrorMessage(message);
    } finally {
      if (isRuntimeIdentityActive(runtime)) {
        setActivePasskeyAction(null);
        setIsPasskeyBusy(false);
      }
    }
  }, [
    cancelActivePasskey,
    isPasskeyBusy,
    isSubmitting,
    supportsPasskeys,
    trustDevice,
  ]);

  return {
    state,
    password,
    setPassword,
    passwordInputRef,
    isSubmitting,
    errorMessage,
    setErrorMessage,
    retryAfter,
    isTunnelLocked,
    passkeyStatus,
    supportsPasskeys,
    isPasskeyBusy,
    trustDevice,
    setTrustDevice,
    addPasskey,
    setAddPasskey,
    canAddPasskeyAfterUnlock,
    activePasskeyAction,
    showHostSwitcher,
    resetTransientRetry,
    checkStatus,
    handleSubmit,
    handlePasskeyUnlock,
  };
}
