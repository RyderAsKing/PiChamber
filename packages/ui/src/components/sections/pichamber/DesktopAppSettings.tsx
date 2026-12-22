import React from 'react';

import { SETTINGS_OPTION_STACK_CLASS, SettingsCheckboxRow, SettingsSection } from '@/components/sections/shared/SettingsSection';
import { Button } from '@/components/ui/button';
import {
  getDesktopCloseToTray,
  getDesktopKeepAwake,
  getDesktopLaunchAtLogin,
  getDesktopMinimizeToTray,
  isDesktopLocalOriginActive,
  restartDesktopApp,
  setDesktopCloseToTray,
  setDesktopKeepAwake,
  setDesktopLaunchAtLogin,
  setDesktopMinimizeToTray,
} from '@/lib/desktop';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { DesktopSwitch } from './DesktopSwitch';
import { useDesktopSwitches, type DesktopSwitchOption } from './useDesktopSwitches';

const SWITCHES: DesktopSwitchOption[] = [
  {
    settingsItem: 'sessions.desktop-launch-at-login',
    label: 'Start PiChamber when you log in',
    info: 'Starts the app in the background without opening a window. Use the desktop status icon to open it.',
    read: getDesktopLaunchAtLogin,
    write: setDesktopLaunchAtLogin,
  },
  {
    settingsItem: 'sessions.desktop-minimize-to-tray',
    label: 'Minimize to the system tray',
    info: 'Hides PiChamber in the system tray instead of leaving it in the taskbar when you minimize the window.',
    read: getDesktopMinimizeToTray,
    write: setDesktopMinimizeToTray,
  },
  {
    settingsItem: 'sessions.desktop-close-to-tray',
    label: 'Close to the system tray',
    info: 'Keeps PiChamber running in the system tray when you close the main window. Turn this off to quit the app when the window closes.',
    read: getDesktopCloseToTray,
    write: setDesktopCloseToTray,
  },
  {
    settingsItem: 'sessions.desktop-keep-awake',
    label: 'Keep computer awake while PiChamber is running',
    info: 'Prevents system sleep so phones can keep reaching this app. The screen can still turn off.',
    read: getDesktopKeepAwake,
    write: setDesktopKeepAwake,
  },
];

/**
 * Settings → General on the desktop app: login item, tray, menu bar, sleep.
 * Reaching this app from other devices is set on the Remote Access page.
 */
export const DesktopAppSettings: React.FC = () => {
  const statuses = useDesktopSwitches(SWITCHES, true);
  const hasMenuBar = isDesktopLocalOriginActive() && window.__PICHAMBER_PLATFORM__ === 'darwin';
  if (!hasMenuBar && !statuses?.some(Boolean)) return null;
  return (
    <SettingsSection title={'Desktop'} divider={false} contentClassName={SETTINGS_OPTION_STACK_CLASS}>
      {SWITCHES.map((option, index) => {
        const initial = statuses?.[index];
        return initial ? <DesktopSwitch key={option.settingsItem} option={option} initial={initial} /> : null;
      })}
      {hasMenuBar ? <MenuBarSwitch /> : null}
    </SettingsSection>
  );
};

const askSettings = async (change?: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const response = await runtimeFetch('/api/pi/ui-settings', change
    ? { method: 'PUT', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(change) }
    : { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error('The server refused');
  return await response.json() as Record<string, unknown>;
};

/** The app reads this one only when it starts, so a change is saved together with a restart. */
const MenuBarSwitch: React.FC = () => {
  const [saved, setSaved] = React.useState<boolean | null>(null);
  const [draft, setDraft] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);

  React.useEffect(() => {
    let current = true;
    askSettings().then(({ desktopMacMenuBarEnabled }) => {
      if (!current) return;
      setSaved(desktopMacMenuBarEnabled !== false);
      setDraft(desktopMacMenuBarEnabled !== false);
    }, () => { if (current) setProblem('This setting could not be read.'); });
    return () => { current = false; };
  }, []);

  const save = async () => {
    setSaving(true);
    setProblem(null);
    try {
      await askSettings({ desktopMacMenuBarEnabled: draft });
      setSaved(draft);
      if (!await restartDesktopApp()) setProblem('Saved. Restart PiChamber yourself to apply it.');
    } catch {
      setProblem('This could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col items-start gap-2">
      <SettingsCheckboxRow
        settingsItem="sessions.desktop-mac-menu-bar"
        checked={draft}
        onChange={setDraft}
        disabled={saved === null || saving}
        label={'Show PiChamber in the menu bar'}
        ariaLabel={'Show PiChamber in the menu bar'}
        info={'Requires an app restart. When off, PiChamber does not create the menu bar item or run its session, approval, and usage updates.'}
        description={problem ? <span role="status" className="text-[var(--status-error)]">{problem}</span> : undefined}
      />
      {saved !== null && draft !== saved ? (
        <Button type="button" size="xs" onClick={() => void save()} disabled={saving} className="!font-normal">
          {saving ? 'Saving...' : 'Save and restart'}
        </Button>
      ) : null}
    </div>
  );
};
