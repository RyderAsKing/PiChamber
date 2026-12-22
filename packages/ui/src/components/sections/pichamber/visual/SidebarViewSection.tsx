import React from 'react';

import {
  SettingsCheckboxRow,
  SettingsControlGroup,
  SettingsDisclosure,
  SettingsPreviewOption,
  SettingsRadioGroup,
  SettingsSection,
} from '@/components/sections/shared/SettingsSection';
import type { SidebarViewMode } from '@/lib/sidebarViewMode';
import { useUIStore } from '@/stores/useUIStore';
import { SidebarViewPreview } from './SidebarViewPreview';

interface ViewOption {
  id: SidebarViewMode;
  label: string;
  /** The drawing is too small to say what a view does. */
  description: string;
}
const VIEWS: ViewOption[] = [
  { id: 'workspace', label: 'Workspace', description: 'Pick a folder, see its sessions.' },
  { id: 'folder', label: 'By folder', description: 'Sessions under each folder.' },
  { id: 'threads', label: 'Threads', description: 'By state, with Snoozed below.' },
];
/** Kept for people who use them, behind Legacy views. */
const LEGACY_VIEWS: ViewOption[] = [
  { id: 'timeline', label: 'Timeline', description: 'All sessions by date, archived too.' },
];

const SIDEBAR_VIEW_GRID_CLASS = 'grid max-w-[40rem] grid-cols-2 gap-2 @xl:grid-cols-4 @xl:gap-3';

/** Settings → Appearance: how the sidebar lists sessions, and line wrapping. */
export const SidebarViewSection: React.FC = () => {
  const view = useUIStore((state) => state.sidebarViewMode);
  const setView = useUIStore((state) => state.setSidebarViewMode);
  const wrapLines = useUIStore((state) => state.wrapLinesByDefault);
  const setWrapLines = useUIStore((state) => state.setWrapLinesByDefault);
  const tiles = (options: ViewOption[]) => (
    <div className={SIDEBAR_VIEW_GRID_CLASS}>
      {options.map(({ id, label, description }) => (
        <SettingsPreviewOption
          key={id}
          selected={view === id}
          onSelect={() => setView(id)}
          label={label}
          ariaLabel={label}
          preview={<SidebarViewPreview mode={id} />}
          description={description}
        />
      ))}
    </div>
  );
  return (
    <SettingsSection title={'Navigation'} contentClassName="space-y-4">
      <SettingsControlGroup
        title={'Sidebar view'}
        info={'Applies to every device connected to this server.'}
        settingsItem="appearance.sidebar-view"
      >
        <SettingsRadioGroup aria-label={'Sidebar view'} className="space-y-0">
          {/* Both rows share one grid so legacy tiles match the others in size. */}
          {tiles(VIEWS)}
          <SettingsDisclosure
            label={'Legacy views'}
            divider={false}
            className="pt-4 pb-0"
            defaultOpen={LEGACY_VIEWS.some(({ id }) => id === view)}
          >
            {tiles(LEGACY_VIEWS)}
          </SettingsDisclosure>
        </SettingsRadioGroup>
      </SettingsControlGroup>
      <SettingsCheckboxRow
        checked={wrapLines}
        onChange={setWrapLines}
        label={'Wrap long lines in files and diffs'}
        ariaLabel={'Wrap long lines in files and diffs'}
        info={'Applies to the file viewer and diffs. The wrap toggle in each view overrides it until reload.'}
        settingsItem="appearance.wrap-lines-by-default"
      />
    </SettingsSection>
  );
};
