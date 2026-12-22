import React from 'react';

import { Icon } from '@/components/icon/Icon';
import {
  SettingsCheckboxRow,
  SettingsChipGroup,
  SettingsControlGroup,
  SettingsInset,
  SettingsRadioGroup,
  SettingsSection,
  SettingsStackedField,
} from '@/components/sections/shared/SettingsSection';
import { SettingsInfoHint } from '@/components/sections/shared/SettingsInfoHint';
import { cn } from '@/lib/utils';
import { useThemeSystem } from '@/contexts/useThemeSystem';
import { isDesktopShell, isWebRuntime } from '@/lib/desktop';
import { useDeviceInfo } from '@/lib/device';
import { getStoredMobileLayoutPreference, setStoredMobileLayoutPreference, type MobileLayoutPreference } from '@/lib/mobileLayoutPreference';
import { useUIStore } from '@/stores/useUIStore';
import type { ThemeMode } from '@/types/theme';
import { COLLAPSED_THEME_COUNT, type ThemeFamily, collapsedFamilies, familyOf, themeFamilies } from './themeFamilies';
import { WallpaperSettings } from './WallpaperSettings';
import { ThemeSwatch } from './ThemeSwatch';
import { WorkingMark } from '@/components/ui/WorkingMark';

const MODES: Array<{ value: ThemeMode; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

const MOBILE_LAYOUTS: Array<{ value: MobileLayoutPreference; label: string }> = [
  { value: 'default', label: 'Old' },
  { value: 'new', label: 'New' },
];

/** One theme family as a radio pill: its swatch, in the half the mode shows, and its name. */
const ThemePill: React.FC<{
  family: ThemeFamily;
  variant: 'light' | 'dark';
  selected: boolean;
  onSelect: () => void;
}> = ({ family, variant, selected, onSelect }) => {
  const swatch = family[variant] ?? family.light ?? family.dark;
  const only = !family.light ? 'Dark only' : !family.dark ? 'Light only' : undefined;
  return (
    <div
      role="radio"
      tabIndex={0}
      aria-checked={selected}
      aria-label={only ? `${family.name}, ${only.toLowerCase()}` : family.name}
      title={family.name}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === ' ' || event.key === 'Enter') {
          event.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        'flex min-w-0 max-w-full cursor-pointer items-center gap-2.5 rounded-lg border py-1.5 pl-1.5 pr-3 transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--primary-base)]',
        // Border and ring share one colour and neither changes the box, so selecting never shifts the pill.
        selected
          ? 'border-[var(--primary-base)] ring-1 ring-[var(--primary-base)]'
          : 'border-[var(--interactive-border)] hover:border-foreground/30',
      )}
    >
      {swatch ? <ThemeSwatch theme={swatch} /> : null}
      <span className="flex min-w-0 flex-col">
        <span className="truncate typography-settings-field-label font-normal text-foreground">{family.name}</span>
        {only ? <span className="truncate typography-meta text-muted-foreground">{only}</span> : null}
      </span>
    </div>
  );
};

/**
 * Settings → Appearance: System, Light or Dark, then the theme, picked from
 * one pill per family (PiChamber covers PiChamber Light and Dark), then the
 * wallpaper. Each pill shows the half the current mode uses.
 */
export const ThemeSection: React.FC = () => {
  const {
    availableThemes: themes,
    currentTheme,
    themeMode,
    setThemeMode,
    setThemeFamily,
    customThemesLoading,
    reloadCustomThemes,
  } = useThemeSystem();
  const { isMobile } = useDeviceInfo();
  const dockBadge = useUIStore((state) => state.dockBadgeEnabled);
  const setDockBadge = useUIStore((state) => state.setDockBadgeEnabled);
  const [themesReloading, setThemesReloading] = React.useState(false);
  const [showAll, setShowAll] = React.useState(false);
  const families = React.useMemo(() => themeFamilies(themes), [themes]);
  const currentFamily = familyOf(families, currentTheme.metadata.id);
  const shown = showAll ? families : collapsedFamilies(families, currentFamily?.key);
  const variant = currentTheme.metadata.variant;

  const reload = () => {
    const startedAt = Date.now();
    setThemesReloading(true);
    void reloadCustomThemes().finally(() => {
      // Long enough to see that something happened.
      const wait = Math.max(0, 500 - (Date.now() - startedAt));
      window.setTimeout(() => setThemesReloading(false), wait);
    });
  };

  return (
    <SettingsSection title={'Theme & wallpaper'} divider={false} contentClassName="space-y-6">
      <SettingsStackedField label={'Mode'} settingsItem="appearance.color-mode">
        <SettingsChipGroup
          value={themeMode}
          options={MODES}
          onChange={setThemeMode}
          aria-label={'Mode'}
        />
      </SettingsStackedField>

      <SettingsControlGroup title={'Theme'} settingsItem="appearance.theme">
        <SettingsRadioGroup
          aria-label={'Theme'}
          className="flex max-w-[48rem] flex-wrap gap-2 space-y-0"
        >
          {shown.map((family) => (
            <ThemePill
              key={family.key}
              family={family}
              variant={variant}
              selected={family.key === currentFamily?.key}
              onSelect={() => setThemeFamily(family.light?.metadata.id, family.dark?.metadata.id)}
            />
          ))}
        </SettingsRadioGroup>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-3">
          {families.length > COLLAPSED_THEME_COUNT ? (
            <button
              type="button"
              aria-expanded={showAll}
              onClick={() => setShowAll((value) => !value)}
              className="typography-settings-link"
            >
              {showAll ? 'Show fewer' : `Show all ${families.length} themes`}
            </button>
          ) : null}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={customThemesLoading || themesReloading}
              onClick={reload}
              className="typography-settings-link inline-flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
            >
              {themesReloading ? <WorkingMark size="sm" className="h-3.5 w-3.5" /> : <Icon name="restart" className="h-3.5 w-3.5" />}
              {themesReloading ? 'Reloading themes...' : 'Reload themes'}
            </button>
            <SettingsInfoHint>{'Import custom themes from ~/.config/pichamber/themes/'}</SettingsInfoHint>
          </div>
        </div>
      </SettingsControlGroup>

      {isMobile && isWebRuntime() && !isDesktopShell() && (
        <SettingsStackedField label={'Mobile layout'}>
          <SettingsChipGroup
            value={getStoredMobileLayoutPreference()}
            options={MOBILE_LAYOUTS}
            onChange={(layout) => {
              if (layout === getStoredMobileLayoutPreference()) return;
              setStoredMobileLayoutPreference(layout);
              window.location.reload();
            }}
            aria-label={'Mobile layout'}
          />
        </SettingsStackedField>
      )}

      <WallpaperSettings />

      {/* The app counts unseen chats for its menu bar item, which only macOS has. */}
      {isDesktopShell() && window.__PICHAMBER_PLATFORM__ === 'darwin' && (
        <SettingsInset settingsItem="appearance.dock-badge">
          <SettingsCheckboxRow
            checked={dockBadge}
            onChange={setDockBadge}
            label={'Dock badge'}
            info={'Show a count of chats with unseen activity on the macOS dock icon.'}
            ariaLabel={'Dock badge'}
          />
        </SettingsInset>
      )}
    </SettingsSection>
  );
};
