import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';

import type { MobilePendingConnection, UseMobileConnection } from './mobile/mobileConnectionTypes';
import { connectionDisplayUrl } from './mobileConnections';
import { mobileConnectionInputClass, mobileInputKeyboardProps } from './mobileConnectionUi';

/** Unlocks the server that asked for a password. */
export const MobilePasswordForm: React.FC<{
  conn: Pick<UseMobileConnection, 'error' | 'isPasswordBusy' | 'submitPassword' | 'cancelPassword'>;
  pendingConnection: MobilePendingConnection;
}> = ({ conn, pendingConnection }) => {
  const [password, setPassword] = React.useState('');
  const isDirect = pendingConnection.candidates.some(({ kind }) => kind === 'direct');
  return (
    <form
      className="flex w-full flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void conn.submitPassword(password);
      }}
    >
      <div className="flex items-center gap-3 rounded-[18px] border border-border/70 bg-surface-elevated px-3.5 py-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-[12px] bg-interactive-hover text-foreground">
          <Icon name="lock" className="size-[18px]" />
        </span>
        <div className="min-w-0 text-left">
          <p className="truncate typography-ui-label text-foreground">{pendingConnection.label}</p>
          <p className="truncate typography-small text-muted-foreground">
            {isDirect ? connectionDisplayUrl(pendingConnection) : 'via PiChamber Relay'}
          </p>
        </div>
      </div>
      <input
        {...mobileInputKeyboardProps}
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        placeholder={'PiChamber password'}
        aria-label={'Password'}
        type="password"
        autoFocus
        className={mobileConnectionInputClass}
      />
      {conn.error ? <p className="px-1 text-center typography-small text-[var(--status-error)]">{conn.error}</p> : null}
      <Button type="submit" size="lg" className="mt-1 h-12 w-full" disabled={conn.isPasswordBusy || !password.trim()}>
        {conn.isPasswordBusy ? 'Connecting...' : 'Unlock and connect'}
      </Button>
      <Button type="button" variant="ghost" size="sm" className="w-full" onClick={conn.cancelPassword}>
        {'Use another server'}
      </Button>
    </form>
  );
};
