import React from 'react';

import { SettingsSection, SettingsStackedField, SettingsTwoColumn } from '@/components/sections/shared/SettingsSection';
import { useUIStore } from '@/stores/useUIStore';
import { ChoiceSelect } from './fields';

const TIME_FORMATS = [
  { id: 'auto', label: 'Auto' },
  { id: '24h', label: '24-hour' },
  { id: '12h', label: '12-hour' },
] as const;

const WEEK_STARTS = [
  { id: 'auto', label: 'Auto' },
  { id: 'monday', label: 'Monday' },
  { id: 'sunday', label: 'Sunday' },
] as const;

/** Settings → Appearance: how times and weeks are written. */
export const LocalizationSection: React.FC = () => {
  const timeFormat = useUIStore((state) => state.timeFormatPreference);
  const setTimeFormat = useUIStore((state) => state.setTimeFormatPreference);
  const weekStart = useUIStore((state) => state.weekStartPreference);
  const setWeekStart = useUIStore((state) => state.setWeekStartPreference);
  return (
    <SettingsSection title={'Localization'}>
      <SettingsTwoColumn className="gap-4 @md:grid-cols-2 @md:gap-8 @3xl:gap-10">
        <SettingsStackedField label={'Time format'} settingsItem="appearance.time-format">
          <ChoiceSelect value={timeFormat} choices={TIME_FORMATS} onChange={setTimeFormat} ariaLabel={'Time format'} />
        </SettingsStackedField>
        <SettingsStackedField label={'Week starts on'} settingsItem="appearance.week-start">
          <ChoiceSelect value={weekStart} choices={WEEK_STARTS} onChange={setWeekStart} ariaLabel={'Week starts on'} />
        </SettingsStackedField>
      </SettingsTwoColumn>
    </SettingsSection>
  );
};
