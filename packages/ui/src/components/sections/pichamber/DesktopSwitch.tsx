import React from 'react';

import { SettingsCheckboxRow } from '@/components/sections/shared/SettingsSection';
import type { DesktopSwitchOption, DesktopSwitchStatus } from './useDesktopSwitches';

/** One setting the desktop app keeps itself. It turns at once, and back if the app refuses. */
export const DesktopSwitch: React.FC<{ option: DesktopSwitchOption; initial: DesktopSwitchStatus }> = ({ option, initial }) => {
  const [status, setStatus] = React.useState(initial);
  const [saving, setSaving] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const { read, write, inactive } = option;

  const change = async (enabled: boolean) => {
    if (saving || enabled === status.enabled) return;
    const before = status;
    setStatus({ ...status, enabled, active: undefined });
    setSaving(true);
    setFailed(false);
    const answer = await write(enabled).catch(() => null);
    setStatus(answer?.supported ? answer : before);
    setFailed(answer?.supported !== true || answer.enabled !== enabled);
    setSaving(false);
  };

  // It can stop by itself, so it is asked again while it is on.
  const watched = inactive !== undefined && status.enabled && !saving;
  React.useEffect(() => {
    if (!watched) return;
    const timer = window.setInterval(() => {
      void read().then((answer) => { if (answer?.supported) setStatus(answer); });
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [watched, read]);

  const problem = failed ? 'This could not be changed.' : status.enabled && status.active === false ? inactive : undefined;
  return (
    <SettingsCheckboxRow
      settingsItem={option.settingsItem}
      checked={status.enabled}
      onChange={(enabled) => void change(enabled)}
      disabled={saving}
      label={option.label}
      ariaLabel={option.ariaLabel ?? option.label}
      info={option.info}
      description={problem ? <span role="status" className="text-[var(--status-error)]">{problem}</span> : undefined}
    />
  );
};
