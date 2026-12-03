import React from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DesktopHostSwitcherInline } from '@/components/desktop/DesktopHostSwitcher';
import { PiChamberLogo } from '@/components/ui/PiChamberLogo';
import { Icon } from '@/components/icon/Icon';
import type { PasskeyStatus } from '@/lib/passkeys';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { getRuntimeApiBaseUrl } from '@/lib/runtime-switch';
import { isDesktopShell } from '@/lib/desktop';
import { cn } from '@/lib/utils';

// The server this screen unlocks, as a host name. The desktop app names its
// server in the switcher instead, and an address that is not http(s) (the
// mobile shell's own origin) names nothing useful.
const resolveServerLabel = (): string => {
  if (typeof window === 'undefined' || isDesktopShell()) return '';
  const pageUrl = window.location?.href ?? '';
  for (const candidate of [getRuntimeApiBaseUrl(), pageUrl]) {
    if (!candidate) continue;
    try {
      const url = new URL(candidate, pageUrl || undefined);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.host;
    } catch {
      // Try the next candidate.
    }
  }
  return '';
};

export const AuthShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const titlebarDragStyle = React.useMemo<React.CSSProperties>(() => {
    return {
      height: 'var(--oc-wco-titlebar-height, 0px)',
      right: 'var(--oc-wco-right-inset, 0px)',
    };
  }, []);

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background text-foreground">
      <div className="app-region-drag fixed left-0 top-0 z-20" style={titlebarDragStyle} aria-hidden />
      <main className="app-region-no-drag relative z-10 flex w-full max-w-[22rem] flex-col px-5 py-12">
        {children}
      </main>
    </div>
  );
};

const AuthHeader: React.FC<{ title: string; children?: React.ReactNode; tone?: 'default' | 'error' }> = ({
  title,
  children,
  tone = 'default',
}) => (
  <div className="flex flex-col">
    <PiChamberLogo width={36} height={36} className="-ml-1" />
    <h1
      className={cn(
        'mt-6 text-xl font-semibold [text-wrap:balance]',
        tone === 'error' ? 'text-destructive' : 'text-foreground',
      )}
    >
      {title}
    </h1>
    {children && (
      <p className="mt-1.5 typography-ui-label text-muted-foreground [text-wrap:pretty]">{children}</p>
    )}
  </div>
);

const ServerName: React.FC<{ label: string }> = ({ label }) => (
  <span className="break-all font-medium text-foreground">{label}</span>
);

export const HostSwitcherFooter: React.FC = () => (
  <div className="mt-10 border-t border-border/60 pt-4">
    <DesktopHostSwitcherInline />
  </div>
);

export const LoadingScreen: React.FC = () => (
  <div className="flex h-full min-h-screen w-full items-center justify-center overflow-hidden bg-background text-foreground">
    <PiChamberLogo width={120} height={120} isAnimated />
  </div>
);

export interface ErrorScreenProps {
  onRetry: () => void;
  errorType?: 'network' | 'rate-limit';
  retryAfter?: number;
  children?: React.ReactNode;
}

export const ErrorScreen: React.FC<ErrorScreenProps> = ({ onRetry, errorType = 'network', retryAfter, children }) => {
  const isRateLimit = errorType === 'rate-limit';
  const minutes = retryAfter ? Math.ceil(retryAfter / 60) : 1;
  const serverLabel = resolveServerLabel();

  return (
    <AuthShell>
      {isRateLimit ? (
        <AuthHeader title="Too many attempts">
          {minutes === 1 ? 'Wait a minute, then try again.' : `Wait ${minutes} minutes, then try again.`}
        </AuthHeader>
      ) : (
        <AuthHeader title="Unable to reach server">
          {serverLabel ? (
            <>
              <ServerName label={serverLabel} /> did not answer. Check that PiChamber is running there and that this
              device can reach it.
            </>
          ) : (
            'The server did not answer. Check that PiChamber is running and that this device can reach it.'
          )}
        </AuthHeader>
      )}
      <Button type="button" variant="outline" onClick={onRetry} className="mt-6 w-full">
        {'Try again'}
      </Button>
      {children}
    </AuthShell>
  );
};

export interface AuthLockCardProps {
  isTunnelLocked: boolean;
  password: string;
  setPassword: (password: string) => void;
  passwordInputRef: React.RefObject<HTMLInputElement | null>;
  isSubmitting: boolean;
  errorMessage: string;
  setErrorMessage: (msg: string) => void;
  trustDevice: boolean;
  setTrustDevice: (checked: boolean) => void;
  addPasskey: boolean;
  setAddPasskey: (checked: boolean) => void;
  canAddPasskeyAfterUnlock: boolean;
  supportsPasskeys: boolean;
  passkeyStatus: PasskeyStatus;
  isPasskeyBusy: boolean;
  activePasskeyAction: 'auth' | 'register' | null;
  showHostSwitcher: boolean;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => Promise<void>;
  onPasskeyUnlock: () => Promise<void>;
}

const OptionRow: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
  label: string;
}> = ({ checked, onChange, disabled, label }) => (
  <label className="flex cursor-pointer items-center gap-2.5 typography-ui-label text-muted-foreground has-[:disabled]:cursor-default">
    <Checkbox checked={checked} onChange={onChange} disabled={disabled} ariaLabel={label} className="size-4" iconClassName="size-4" />
    <span>{label}</span>
  </label>
);

export const AuthLockCard: React.FC<AuthLockCardProps> = ({
  isTunnelLocked,
  password,
  setPassword,
  passwordInputRef,
  isSubmitting,
  errorMessage,
  setErrorMessage,
  trustDevice,
  setTrustDevice,
  addPasskey,
  setAddPasskey,
  canAddPasskeyAfterUnlock,
  supportsPasskeys,
  passkeyStatus,
  isPasskeyBusy,
  activePasskeyAction,
  showHostSwitcher,
  onSubmit,
  onPasskeyUnlock,
}) => {
  const [showPassword, setShowPassword] = React.useState(false);
  const serverLabel = resolveServerLabel();
  const canUsePasskey = supportsPasskeys && passkeyStatus.hasPasskeys;
  const canOfferPasskeySetup = canAddPasskeyAfterUnlock && !passkeyStatus.hasPasskeys;
  const isPasskeyAuthRunning = isPasskeyBusy && activePasskeyAction === 'auth';

  if (isTunnelLocked) {
    return (
      <AuthShell>
        <AuthHeader title="Open the connect link">
          This tunnel opens only from a one-time connect link. Make one in the desktop app and open it on this device.
        </AuthHeader>
        {showHostSwitcher && <HostSwitcherFooter />}
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <AuthHeader title="Unlock PiChamber">
        {serverLabel ? (
          <>
            Enter the password for <ServerName label={serverLabel} />.
          </>
        ) : (
          'Enter the password for this server.'
        )}
      </AuthHeader>

      {canUsePasskey && (
        <div className="mt-6 flex flex-col gap-4">
          <Button
            type="button"
            variant="solid"
            size="lg"
            className="w-full"
            onClick={() => void onPasskeyUnlock()}
            disabled={isSubmitting || (isPasskeyBusy && !isPasskeyAuthRunning)}
          >
            {isPasskeyAuthRunning && <WorkingMark className="h-4 w-4" />}
            <span>{isPasskeyAuthRunning ? 'Cancel passkey' : 'Unlock with passkey'}</span>
          </Button>
          <div className="flex items-center gap-3 typography-meta text-subtle-foreground" aria-hidden>
            <span className="h-px flex-1 bg-border/60" />
            <span>{'or use the password'}</span>
            <span className="h-px flex-1 bg-border/60" />
          </div>
        </div>
      )}

      <form onSubmit={onSubmit} className={cn('flex flex-col', canUsePasskey ? 'mt-4' : 'mt-6')}>
        <div
          className={cn(
            'flex items-center gap-1 rounded-xl py-1 pl-3.5 pr-1 transition-shadow',
            'shadow-[0_0_0_1px_rgb(0_0_0_/_0.03),0_6px_20px_-6px_rgb(0_0_0_/_0.16)]',
            'focus-within:ring-1 focus-within:ring-primary/30',
            errorMessage && 'ring-1 ring-[var(--status-error)] focus-within:ring-[var(--status-error)]',
          )}
          style={{ backgroundColor: 'var(--surface-elevated)' }}
        >
          <input
            id="pichamber-ui-password"
            ref={passwordInputRef}
            type={showPassword ? 'text' : 'password'}
            autoComplete="current-password"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="Password"
            aria-label="Password"
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              if (errorMessage) {
                setErrorMessage('');
              }
            }}
            className="h-9 min-w-0 flex-1 bg-transparent typography-markdown text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50 md:typography-ui-label"
            aria-invalid={Boolean(errorMessage) || undefined}
            aria-describedby={errorMessage ? 'oc-ui-auth-error' : undefined}
            disabled={isSubmitting}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0 text-muted-foreground hover:text-foreground"
            onClick={() => setShowPassword((value) => !value)}
            aria-label={showPassword ? 'Hide password' : 'Show password'}
            aria-pressed={showPassword}
          >
            <Icon name={showPassword ? 'eye-off' : 'eye'} className="size-4" />
          </Button>
          <Button
            type="submit"
            variant={canUsePasskey ? 'outline' : 'solid'}
            size="sm"
            className="shrink-0"
            disabled={!password || isSubmitting}
          >
            {isSubmitting && <WorkingMark className="h-4 w-4" />}
            <span>{isSubmitting ? 'Unlocking' : 'Unlock'}</span>
          </Button>
        </div>

        {errorMessage && (
          <p id="oc-ui-auth-error" role="alert" className="mt-2 typography-meta text-destructive">
            {errorMessage}
          </p>
        )}

        <div className="mt-5 flex flex-col gap-3">
          <OptionRow
            checked={trustDevice}
            onChange={setTrustDevice}
            disabled={isSubmitting}
            label="Stay unlocked on this device for 7 days"
          />
          {canOfferPasskeySetup && (
            <OptionRow
              checked={addPasskey}
              onChange={setAddPasskey}
              disabled={isSubmitting}
              label="Add a passkey after unlocking"
            />
          )}
        </div>
      </form>

      {showHostSwitcher && <HostSwitcherFooter />}
    </AuthShell>
  );
};
