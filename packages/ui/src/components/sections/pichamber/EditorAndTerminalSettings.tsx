import React from 'react';

import {
  SETTINGS_OPTION_STACK_CLASS,
  SettingsCheckboxRow,
  SettingsControlGroup,
  SettingsRadioGroup,
  SettingsRadioOption,
  SettingsSection,
  SettingsStackedField,
} from '@/components/sections/shared/SettingsSection';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import type { TerminalShellOption } from '@/lib/api/types';
import { subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { useUIStore } from '@/stores/useUIStore';
import { ChoiceSelect } from './visual/fields';

const KEYMAPS = [
  { id: 'default', label: 'Default' },
  { id: 'vim', label: 'Vim' },
] as const;

/** The shells on the server machine, read again when the app moves to another server. */
const useServerShells = (): TerminalShellOption[] => {
  const { terminal } = useRuntimeAPIs();
  const [shells, setShells] = React.useState<TerminalShellOption[]>([]);
  const [endpoint, setEndpoint] = React.useState(0);
  React.useEffect(() => subscribeRuntimeEndpointChanged(() => {
    setShells([]);
    setEndpoint((current) => current + 1);
  }), []);
  React.useEffect(() => {
    let current = true;
    terminal.listShells?.().then(
      (found) => { if (current) setShells(found); },
      () => { if (current) setShells([]); },
    );
    return () => { current = false; };
  }, [terminal, endpoint]);
  return shells;
};

/** Settings → General: the file editor and the terminal. */
export const EditorAndTerminalSettings: React.FC<{ divider?: boolean }> = ({ divider }) => {
  const keymap = useUIStore((state) => state.fileEditorKeymap);
  const setKeymap = useUIStore((state) => state.setFileEditorKeymap);
  const autoSave = useUIStore((state) => state.autoSaveEnabled);
  const setAutoSave = useUIStore((state) => state.setAutoSaveEnabled);
  const toolbar = useUIStore((state) => state.expandedEditorToolbar);
  const setToolbar = useUIStore((state) => state.setExpandedEditorToolbar);
  const quickKeys = useUIStore((state) => state.showTerminalQuickKeysOnDesktop);
  const setQuickKeys = useUIStore((state) => state.setShowTerminalQuickKeysOnDesktop);
  const shell = useUIStore((state) => state.terminalShell);
  const setShell = useUIStore((state) => state.setTerminalShell);
  const loginShells = useUIStore((state) => state.terminalLoginShells);
  const setLoginShells = useUIStore((state) => state.setTerminalLoginShells);
  const shells = useServerShells();

  const choices = [
    { id: 'auto' as const, label: 'Auto' },
    ...shells.filter(({ id }) => id !== 'auto').map(({ id, name }) => ({ id, label: name })),
  ];
  // The chosen shell stays listed while the server has not said what it has, or lost it.
  if (!choices.some(({ id }) => id === shell)) choices.push({ id: shell, label: shell });

  return (
    <SettingsSection title={'Editor & terminal'} divider={divider} contentClassName="space-y-4">
      <SettingsControlGroup title={'File editor keymap'} settingsItem="appearance.file-editor-keymap">
        <SettingsRadioGroup aria-label={'File editor keymap'}>
          {KEYMAPS.map(({ id, label }) => (
            <SettingsRadioOption key={id} selected={keymap === id} onSelect={() => setKeymap(id)} label={label} ariaLabel={label} />
          ))}
        </SettingsRadioGroup>
      </SettingsControlGroup>
      <div className={SETTINGS_OPTION_STACK_CLASS}>
        <SettingsCheckboxRow
          checked={autoSave}
          onChange={setAutoSave}
          label={'Auto-save files'}
          ariaLabel={'Auto-save files'}
          info={'Automatically save file edits after you stop typing. Disable to require manual save.'}
          settingsItem="appearance.auto-save-enabled"
        />
        <SettingsCheckboxRow
          checked={toolbar}
          onChange={setToolbar}
          label={'Always show editor toolbar (docked under the file tabs)'}
          ariaLabel={'Always show editor toolbar'}
          settingsItem="appearance.expanded-editor-toolbar"
        />
        <SettingsCheckboxRow
          checked={quickKeys}
          onChange={setQuickKeys}
          label={'Terminal quick keys'}
          ariaLabel={'Terminal quick keys'}
          settingsItem="appearance.terminal-quick-keys"
          info={'Show Esc, Ctrl, Arrows in terminal view'}
        />
        <SettingsStackedField
          label={'Terminal shell'}
          info={'Restart the terminal to apply this change to the current session.'}
          settingsItem="appearance.terminal-shell"
          className="pt-2"
        >
          <ChoiceSelect value={shell} choices={choices} onChange={setShell} ariaLabel={'Terminal shell'} />
        </SettingsStackedField>
        {shells.some(({ id, supportsLogin }) => id === shell && supportsLogin) ? (
          <SettingsCheckboxRow
            checked={loginShells.includes(shell)}
            onChange={(on) => {
              const others = loginShells.filter((id) => id !== shell);
              setLoginShells(on ? [...others, shell] : others);
            }}
            label={'Start as login shell'}
            ariaLabel={'Start as login shell'}
            settingsItem="appearance.terminal-login-shell"
          />
        ) : null}
      </div>
    </SettingsSection>
  );
};
