import React from 'react';

import {
  SETTINGS_OPTION_STACK_CLASS,
  SettingsCheckboxRow,
  SettingsControlGroup,
  SettingsRadioGroup,
  SettingsRadioOption,
  SettingsSection,
  SettingsTwoColumn,
} from '@/components/sections/shared/SettingsSection';
import { useMessageQueueStore } from '@/stores/messageQueueStore';
import { useUIStore } from '@/stores/useUIStore';

const DIFF_LAYOUTS = [
  { id: 'dynamic', label: 'Dynamic' },
  { id: 'inline', label: 'Always inline' },
  { id: 'side-by-side', label: 'Always side-by-side' },
] as const;

const FOLLOW_UPS = [
  { id: 'steer', label: 'Steering' },
  { id: 'queue', label: 'Follow-up' },
] as const;

/** Settings → Chat. */
export const ChatSettings: React.FC = () => {
  const diffLayout = useUIStore((state) => state.diffLayoutPreference);
  const setDiffLayout = useUIStore((state) => state.setDiffLayoutPreference);
  const allResponses = useUIStore((state) => state.showAllAgentResponses);
  const setAllResponses = useUIStore((state) => state.setShowAllAgentResponses);
  const starters = useUIStore((state) => state.draftStartersVisible);
  const setStarters = useUIStore((state) => state.setDraftStartersVisible);
  const followUp = useMessageQueueStore((state) => state.followUpBehavior);
  const setFollowUp = useMessageQueueStore((state) => state.setFollowUpBehavior);

  return (
    <>
      <SettingsSection title={'Message options'} divider={false}>
        {/* Flat 2×2 grid so row headers share a baseline (not stacked columns). */}
        <SettingsTwoColumn className="lg:gap-y-6">
          <SettingsControlGroup title={'Diff layout'}>
            <SettingsRadioGroup aria-label={'Diff layout'}>
              {DIFF_LAYOUTS.map(({ id, label }) => (
                <SettingsRadioOption key={id} selected={diffLayout === id} onSelect={() => setDiffLayout(id)} label={label} ariaLabel={`Diff layout: ${label}`} />
              ))}
            </SettingsRadioGroup>
          </SettingsControlGroup>
          <SettingsControlGroup
            title={'Follow-up behavior'}
            info={'Follow-up waits until the agent finishes, then sends. Steering is delivered at the next supported tool or turn boundary. Follow-ups stay on this device.'}
            settingsItem="chat.follow-up-behavior"
          >
            <SettingsRadioGroup aria-label={'Follow-up behavior'}>
              {FOLLOW_UPS.map(({ id, label }) => (
                <SettingsRadioOption key={id} selected={followUp === id} onSelect={() => setFollowUp(id)} label={label} ariaLabel={`Follow-up behavior: ${label}`} />
              ))}
            </SettingsRadioGroup>
          </SettingsControlGroup>
          <SettingsCheckboxRow
            label={'Show all agent responses'}
            ariaLabel={'Show all agent responses'}
            checked={allResponses}
            onChange={setAllResponses}
            info={'Show the agent\'s mid-turn responses above its final reply, in a quieter color. They stay in the activity list too. On long turns, earlier responses load on request.'}
            settingsItem="chat.show-all-agent-responses"
          />
        </SettingsTwoColumn>
      </SettingsSection>

      <SettingsSection title={'Features'} contentClassName={SETTINGS_OPTION_STACK_CLASS}>
        <SettingsCheckboxRow
          checked={starters}
          onChange={setStarters}
          label={'Show starters on new session screen'}
          ariaLabel={'Show starters on the new session screen'}
          settingsItem="chat.draft-starters-visible"
        />
      </SettingsSection>
    </>
  );
};
