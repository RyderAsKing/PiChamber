import React from 'react';

import { SETTINGS_FIELDS_STACK_CLASS, SettingsSection, SettingsStackedField, SettingsTwoColumn } from '@/components/sections/shared/SettingsSection';
import { useDeviceInfo } from '@/lib/device';
import { CODE_FONT_OPTIONS, UI_FONT_OPTIONS } from '@/lib/fontOptions';
import { useUIStore } from '@/stores/useUIStore';
import { ChoiceSelect, NumberField, ResetButton } from './fields';

const DEFAULTS = useUIStore.getInitialState();

/** Settings → Appearance: fonts, their sizes, and how tightly things sit. */
export const DensityAndTypeSection: React.FC = () => {
  const { isMobile } = useDeviceInfo();
  const uiFont = useUIStore((state) => state.uiFont);
  const setUiFont = useUIStore((state) => state.setUiFont);
  const monoFont = useUIStore((state) => state.monoFont);
  const setMonoFont = useUIStore((state) => state.setMonoFont);
  const fontSize = useUIStore((state) => state.fontSize);
  const setFontSize = useUIStore((state) => state.setFontSize);
  const terminalFontSize = useUIStore((state) => state.terminalFontSize);
  const setTerminalFontSize = useUIStore((state) => state.setTerminalFontSize);
  const editorFontSize = useUIStore((state) => state.editorFontSize);
  const setEditorFontSize = useUIStore((state) => state.setEditorFontSize);
  const padding = useUIStore((state) => state.padding);
  const setPadding = useUIStore((state) => state.setPadding);
  const inputBarOffset = useUIStore((state) => state.inputBarOffset);
  const setInputBarOffset = useUIStore((state) => state.setInputBarOffset);

  return (
    <SettingsSection title={'Density & type'} contentClassName={SETTINGS_FIELDS_STACK_CLASS}>
      <SettingsTwoColumn>
        <SettingsStackedField label={'Interface font'} controlClassName="w-full">
          <ChoiceSelect value={uiFont} choices={UI_FONT_OPTIONS} onChange={setUiFont} ariaLabel={'Interface font'} />
          <ResetButton of={'interface font'} onReset={() => setUiFont(DEFAULTS.uiFont)} disabled={uiFont === DEFAULTS.uiFont} />
        </SettingsStackedField>
        <SettingsStackedField label={'Code font'} controlClassName="w-full">
          <ChoiceSelect value={monoFont} choices={CODE_FONT_OPTIONS} onChange={setMonoFont} ariaLabel={'Code font'} />
          <ResetButton of={'code font'} onReset={() => setMonoFont(DEFAULTS.monoFont)} disabled={monoFont === DEFAULTS.monoFont} />
        </SettingsStackedField>
      </SettingsTwoColumn>

      <SettingsTwoColumn>
        <NumberField label={'Interface font size'} settingsItem="appearance.interface-font-size" value={fontSize} defaultValue={DEFAULTS.fontSize} onChange={setFontSize} unit="%" min={50} max={200} step={5} />
        <NumberField label={'Terminal font size'} settingsItem="appearance.terminal-font-size" value={terminalFontSize} defaultValue={DEFAULTS.terminalFontSize} onChange={setTerminalFontSize} unit="px" min={9} max={52} step={1} />
        <NumberField label={'Editor font size'} settingsItem="appearance.editor-font-size" value={editorFontSize} defaultValue={DEFAULTS.editorFontSize} onChange={setEditorFontSize} unit="px" min={9} max={32} step={1} />
      </SettingsTwoColumn>

      <SettingsTwoColumn>
        <NumberField label={'Spacing density'} settingsItem="appearance.spacing-density" value={padding} defaultValue={DEFAULTS.padding} onChange={setPadding} unit="%" min={50} max={200} step={5} />
        {/* Only the phone composer applies it. */}
        {isMobile ? (
          <NumberField
            label={'Input bar offset'}
            info={'Raise input bar to avoid OS-level screen obstructions like home bars.'}
            settingsItem="appearance.input-bar-offset"
            value={inputBarOffset}
            defaultValue={DEFAULTS.inputBarOffset}
            onChange={setInputBarOffset}
            unit="px"
            min={0}
            max={100}
            step={5}
          />
        ) : null}
      </SettingsTwoColumn>
    </SettingsSection>
  );
};
