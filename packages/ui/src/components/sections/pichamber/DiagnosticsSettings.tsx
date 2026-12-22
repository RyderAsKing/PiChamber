import React from 'react';

import { SETTINGS_OPTION_STACK_CLASS, SettingsCheckboxRow, SettingsSection } from '@/components/sections/shared/SettingsSection';
import { getDesktopProcessPerformanceRecording, isDesktopShell, setDesktopProcessPerformanceRecording } from '@/lib/desktop';
import { isPerfHudEnabled, setPerfHudEnabled, subscribePerfHudEnabled } from '@/lib/perf/perfFlags';
import { DesktopSwitch } from './DesktopSwitch';
import { useDesktopSwitches, type DesktopSwitchOption } from './useDesktopSwitches';

const RECORDING: DesktopSwitchOption[] = [{
  settingsItem: 'general.process-performance-recording',
  label: 'Record Electron process performance',
  info: 'Samples CPU and memory for Electron processes every 10 seconds and writes a local diagnostics file. Recording continues after restart until disabled.',
  read: getDesktopProcessPerformanceRecording,
  write: setDesktopProcessPerformanceRecording,
  inactive: 'Not recording: the file could not be written. Turn it off and on to try again.',
}];

/** Settings → General: tools for finding out why the app is slow. */
export const DiagnosticsSettings: React.FC = () => {
  const overlay = React.useSyncExternalStore(subscribePerfHudEnabled, isPerfHudEnabled, () => false);
  const recording = useDesktopSwitches(RECORDING, isDesktopShell())?.[0];
  return (
    <SettingsSection title={'Diagnostics'} contentClassName={SETTINGS_OPTION_STACK_CLASS}>
      <SettingsCheckboxRow
        checked={overlay}
        onChange={setPerfHudEnabled}
        label={'Performance overlay'}
        info={'Shows live frame time, long tasks, and render counters. Adds overhead. Stays on this device only, and is not a substitute for profile:idle or profile:session.'}
        ariaLabel={'Performance overlay'}
        settingsItem="general.performance-overlay"
      />
      {recording ? <DesktopSwitch option={RECORDING[0]} initial={recording} /> : null}
    </SettingsSection>
  );
};
