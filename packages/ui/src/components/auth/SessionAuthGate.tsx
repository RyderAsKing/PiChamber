import React from 'react';
import {
  AuthLockCard,
  ErrorScreen,
  HostSwitcherFooter,
  LoadingScreen,
} from './AuthScreens';
import { useSessionAuthGateController } from './useSessionAuthGateController';

export interface SessionAuthGateProps {
  children: React.ReactNode;
}

export const SessionAuthGate: React.FC<SessionAuthGateProps> = ({
  children,
}) => {
  const {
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
  } = useSessionAuthGateController();

  if (state === 'pending') {
    return <LoadingScreen />;
  }

  if (state === 'error') {
    return (
      <ErrorScreen
        onRetry={() => {
          resetTransientRetry();
          void checkStatus();
        }}
        errorType="network"
      >
        {showHostSwitcher && <HostSwitcherFooter />}
      </ErrorScreen>
    );
  }

  if (state === 'rate-limited') {
    return (
      <ErrorScreen
        onRetry={() => void checkStatus()}
        errorType="rate-limit"
        retryAfter={retryAfter}
      >
        {showHostSwitcher && <HostSwitcherFooter />}
      </ErrorScreen>
    );
  }

  if (state === 'locked') {
    return (
      <AuthLockCard
        isTunnelLocked={isTunnelLocked}
        password={password}
        setPassword={setPassword}
        passwordInputRef={passwordInputRef}
        isSubmitting={isSubmitting}
        errorMessage={errorMessage}
        setErrorMessage={setErrorMessage}
        trustDevice={trustDevice}
        setTrustDevice={setTrustDevice}
        addPasskey={addPasskey}
        setAddPasskey={setAddPasskey}
        canAddPasskeyAfterUnlock={canAddPasskeyAfterUnlock}
        supportsPasskeys={supportsPasskeys}
        passkeyStatus={passkeyStatus}
        isPasskeyBusy={isPasskeyBusy}
        activePasskeyAction={activePasskeyAction}
        showHostSwitcher={showHostSwitcher}
        onSubmit={handleSubmit}
        onPasskeyUnlock={handlePasskeyUnlock}
      />
    );
  }

  return <>{children}</>;
};
