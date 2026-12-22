import React from 'react';

import {
  SETTINGS_CLUSTER_CONTROL_CLASS,
  SETTINGS_CONTROL_CLUSTER_CLASS,
  SETTINGS_FIELDS_STACK_CLASS,
  SETTINGS_HELPER_CLASS,
  SettingsDisclosure,
  SettingsFieldRow,
  SettingsSection,
} from '@/components/sections/shared/SettingsSection';
import { Input } from '@/components/ui/input';
import { usePwaDetection } from '@/hooks/usePwaDetection';
import { updateDesktopSettings } from '@/lib/persistence';
import { PWA_NAME_MAX_LENGTH, normalizePwaName, normalizePwaOrientation, type PwaOrientation } from '@/lib/pwaKeys';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { useUIStore } from '@/stores/useUIStore';
import { ChoiceSelect, ResetButton } from './fields';

const DEFAULT_NAME = 'PiChamber - AI Coding Assistant';

const ORIENTATIONS = [
  { id: 'system', label: 'Follow system' },
  { id: 'portrait', label: 'Portrait lock' },
  { id: 'landscape', label: 'Landscape lock' },
] as const;

const KEYBOARD_MODES = [
  { id: 'native', label: 'Follow browser' },
  { id: 'resize-content', label: 'Resize content' },
] as const;

/** `index.html` keeps the install manifest; it takes a change through these. */
type ManifestWindow = Window & {
  __PICHAMBER_SET_PWA_INSTALL_NAME__?: (value: string) => string;
  __PICHAMBER_SET_PWA_ORIENTATION__?: (value: PwaOrientation) => PwaOrientation;
};

/** Settings → Appearance in a browser: how the installed web app is named and turned, and what the phone keyboard does. */
export const AppInstallSection: React.FC = () => {
  const { browserTab } = usePwaDetection();
  const keyboardMode = useUIStore((state) => state.mobileKeyboardMode);
  const setKeyboardMode = useUIStore((state) => state.setMobileKeyboardMode);
  const [saved, setSaved] = React.useState<{ name: string; orientation: PwaOrientation } | null>(null);
  const [name, setName] = React.useState('');
  const [unreadable, setUnreadable] = React.useState(false);

  React.useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const response = await runtimeFetch('/api/pi/ui-settings', { headers: { Accept: 'application/json' }, cache: 'no-store' });
        if (!response.ok) throw new Error('The server refused');
        const settings = await response.json() as { pwaAppName?: unknown; pwaOrientation?: unknown };
        if (!current) return;
        const read = { name: normalizePwaName(settings.pwaAppName, DEFAULT_NAME), orientation: normalizePwaOrientation(settings.pwaOrientation) ?? 'system' };
        setSaved(read);
        setName(read.name);
      } catch {
        // Nothing can be changed then: saving would write defaults over what the server has.
        if (current) setUnreadable(true);
      }
    })();
    return () => { current = false; };
  }, []);

  const saveName = (value: string) => {
    const next = normalizePwaName(value, DEFAULT_NAME);
    setName(next);
    if (!saved || next === saved.name) return;
    setSaved({ ...saved, name: next });
    const stored = next === DEFAULT_NAME ? '' : next;
    void updateDesktopSettings({ pwaAppName: stored });
    (window as ManifestWindow).__PICHAMBER_SET_PWA_INSTALL_NAME__?.(stored);
  };
  const saveOrientation = (orientation: PwaOrientation) => {
    if (!saved) return;
    setSaved({ ...saved, orientation });
    void updateDesktopSettings({ pwaOrientation: orientation });
    (window as ManifestWindow).__PICHAMBER_SET_PWA_ORIENTATION__?.(orientation);
  };

  return (
    <SettingsDisclosure label={'Show legacy options'}>
      <SettingsSection title={'App install'} divider={false} className="pb-0" contentClassName={SETTINGS_FIELDS_STACK_CLASS}>
        {unreadable ? <p role="status" className={SETTINGS_HELPER_CLASS}>{'The install name and orientation could not be read.'}</p> : null}
        {saved && browserTab ? (
          <SettingsFieldRow
            label={'Install app name'}
            info={'Used by PWA installation process.'}
            settingsItem="appearance.pwa-install-name"
            alignEnd={false}
            controlClassName={SETTINGS_CONTROL_CLUSTER_CLASS}
          >
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              onBlur={() => saveName(name)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                saveName(name);
              }}
              className="min-w-0 flex-1"
              maxLength={PWA_NAME_MAX_LENGTH}
              aria-label={'Install app name'}
            />
            <ResetButton of={'install app name'} onReset={() => saveName('')} disabled={saved.name === DEFAULT_NAME} />
          </SettingsFieldRow>
        ) : null}
        {saved ? (
          <SettingsFieldRow
            label={'Install orientation'}
            description={'Used by the installed web app. Reinstall the PWA after changing this.'}
            settingsItem="appearance.pwa-orientation"
            alignEnd={false}
            controlClassName={SETTINGS_CONTROL_CLUSTER_CLASS}
          >
            <ChoiceSelect value={saved.orientation} choices={ORIENTATIONS} onChange={saveOrientation} ariaLabel={'Install orientation'} className={SETTINGS_CLUSTER_CONTROL_CLASS} />
            <ResetButton of={'install orientation'} onReset={() => saveOrientation('system')} disabled={saved.orientation === 'system'} />
          </SettingsFieldRow>
        ) : null}
        <SettingsFieldRow
          label={'Mobile keyboard behavior'}
          info={'Resize content asks supported browsers to shrink the app when the on-screen keyboard opens. Follow browser leaves it to the browser.'}
          settingsItem="appearance.mobile-keyboard-mode"
          alignEnd={false}
          controlClassName={SETTINGS_CONTROL_CLUSTER_CLASS}
        >
          <ChoiceSelect value={keyboardMode} choices={KEYBOARD_MODES} onChange={setKeyboardMode} ariaLabel={'Mobile keyboard behavior'} className={SETTINGS_CLUSTER_CONTROL_CLASS} />
          <ResetButton of={'mobile keyboard behavior'} onReset={() => setKeyboardMode('resize-content')} disabled={keyboardMode === 'resize-content'} />
        </SettingsFieldRow>
      </SettingsSection>
    </SettingsDisclosure>
  );
};
