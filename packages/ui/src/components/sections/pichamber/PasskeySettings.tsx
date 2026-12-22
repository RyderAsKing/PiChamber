import React from 'react';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import {
  cancelPasskeyCeremony,
  fetchPasskeyStatus,
  fetchStoredPasskeys,
  getPasskeySupportState,
  isPasskeyCeremonyAbort,
  registerCurrentDevicePasskey,
  resetAllAuth,
  revokeStoredPasskey,
  type StoredPasskey,
} from '@/lib/passkeys';
import { SettingsSection, SettingsFieldRow } from '@/components/sections/shared/SettingsSection';
import { useUIStore } from '@/stores/useUIStore';
import { errorMessage } from '@/lib/errorMessage';

const RowButton: React.FC<React.ComponentProps<typeof Button>> = (props) => (
  <Button type="button" variant="ghost" size="xs" className="!font-normal text-muted-foreground hover:text-foreground" {...props} />
);

/** The passkeys this server accepts for browser sign-in. They need a UI password and a secure page. */
export const PasskeySettings: React.FC = () => {
  const timeFormat = useUIStore((state) => state.timeFormatPreference);
  const support = getPasskeySupportState();
  /** Null until the server has answered. */
  const [saved, setSaved] = React.useState<{ isEnabled: boolean; passkeys: StoredPasskey[] } | null>(null);
  /** `add`, `sign-out`, or the passkey being deleted. */
  const [busyWith, setBusyWith] = React.useState<string | null>(null);
  const [error, setError] = React.useState('');

  const load = React.useCallback(async () => {
    const { enabled } = await fetchPasskeyStatus();
    setSaved({ isEnabled: enabled, passkeys: enabled ? await fetchStoredPasskeys() : [] });
  }, []);
  const run = React.useCallback(async (what: string | null, work: () => Promise<unknown>) => {
    setBusyWith(what);
    setError('');
    try {
      await work();
    } catch (cause) {
      if (isPasskeyCeremonyAbort(cause)) toast.message('Passkey setup canceled');
      else setError(errorMessage(cause));
    } finally {
      setBusyWith(null);
    }
  }, []);
  React.useEffect(() => {
    void run(null, load);
    return cancelPasskeyCeremony;
  }, [run, load]);

  const add = () => {
    if (busyWith === 'add') return cancelPasskeyCeremony();
    void run('add', async () => {
      await registerCurrentDevicePasskey();
      await load();
      toast.success('Passkey added');
    });
  };
  const remove = (id: string) => void run(id, async () => {
    await revokeStoredPasskey(id);
    await load();
    toast.success('Passkey removed');
  });
  const signOutEverywhere = () => void run('sign-out', async () => {
    await resetAllAuth();
    window.location.reload();
  });

  const format = (timestamp: number) => new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    hour12: timeFormat === 'auto' ? undefined : timeFormat === '12h',
  }).format(timestamp);
  const note = !support.supported ? support.reason
    : !saved ? (error ? '' : 'Loading passkeys…')
      : !saved.isEnabled ? 'Passkeys are available only when the UI password lock is enabled.'
        : saved.passkeys.length === 0 ? 'No passkeys saved for this host yet.' : '';

  return (
    <SettingsSection title="Passkeys" settingsItem="remote-access.passkeys">
      <div className="space-y-2">
        <SettingsFieldRow label="Current device">
          <Button
            type="button"
            variant={busyWith === 'add' ? 'secondary' : 'outline'}
            size="xs"
            className="!font-normal"
            onClick={add}
            disabled={!support.supported || !saved?.isEnabled || (busyWith !== null && busyWith !== 'add')}
          >
            {busyWith === 'add' ? 'Cancel passkey setup' : 'Add passkey'}
          </Button>
          <RowButton onClick={signOutEverywhere} disabled={busyWith !== null}>
            {busyWith === 'sign-out' ? 'Signing out…' : 'Sign out everywhere'}
          </RowButton>
        </SettingsFieldRow>
        {note ? <p className="typography-meta text-muted-foreground">{note}</p> : null}
        {saved && saved.passkeys.length > 0 ? (
          <div className="space-y-1 pt-1">
            {saved.passkeys.map(({ id, label, createdAt, lastUsedAt }) => (
              <SettingsFieldRow
                key={id}
                label={<span className="truncate">{label}</span>}
                alignEnd={false}
                controlClassName="justify-between sm:flex-1"
              >
                <span className="typography-meta text-muted-foreground truncate">
                  {lastUsedAt ? `Last used ${format(lastUsedAt)}` : `Added ${format(createdAt)}`}
                </span>
                <RowButton onClick={() => remove(id)} disabled={busyWith !== null} aria-label={`Delete ${label}`}>
                  {busyWith === id ? 'Removing…' : 'Delete'}
                </RowButton>
              </SettingsFieldRow>
            ))}
          </div>
        ) : null}
      </div>
      {error ? <p className="mt-1 py-1.5 typography-meta text-[var(--status-error)]" role="alert">{error}</p> : null}
    </SettingsSection>
  );
};
