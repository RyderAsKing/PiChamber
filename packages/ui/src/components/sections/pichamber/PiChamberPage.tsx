import React from 'react';

import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { isDesktopShell, isWebRuntime } from '@/lib/desktop';
import { useDeviceInfo } from '@/lib/device';
import { BrowserSettings } from './BrowserSettings';
import { ChatSettings } from './ChatSettings';
import { CommandTriggersSettings } from './CommandTriggersSettings';
import { DefaultsSettings } from './DefaultsSettings';
import { DesktopAppSettings } from './DesktopAppSettings';
import { DiagnosticsSettings } from './DiagnosticsSettings';
import { EditorAndTerminalSettings } from './EditorAndTerminalSettings';
import { KeyboardShortcutsSettings } from './KeyboardShortcutsSettings';
import { NotificationSettings } from './NotificationSettings';
import { SessionRetentionSettings } from './SessionRetentionSettings';
import { TunnelSettings } from './TunnelSettings';
import { AppInstallSection } from './visual/AppInstallSection';
import { DensityAndTypeSection } from './visual/DensityAndTypeSection';
import { LocalizationSection } from './visual/LocalizationSection';
import { SidebarViewSection } from './visual/SidebarViewSection';
import { ThemeSection } from './visual/ThemeSection';

/** The settings pages made of plain sections, by page slug. Each section reads and saves its own values. */
const PAGES = {
  general: {
    title: 'General',
    description: 'App startup, security, connection, privacy, and diagnostics.',
    content: () => (
      <>
        {isDesktopShell() ? <DesktopAppSettings /> : null}
        <EditorAndTerminalSettings divider={isDesktopShell()} />
        <DiagnosticsSettings />
        <BrowserSettings />
      </>
    ),
  },
  appearance: {
    title: 'Appearance',
    description: 'Customize how PiChamber looks and feels.',
    content: () => (
      <>
        <ThemeSection />
        <SidebarViewSection />
        <LocalizationSection />
        <DensityAndTypeSection />
        {isWebRuntime() && !isDesktopShell() ? <AppInstallSection /> : null}
      </>
    ),
  },
  chat: {
    title: 'Chat',
    description: 'Configure how messages and tools are displayed.',
    content: () => <ChatSettings />,
  },
  sessions: {
    title: 'Sessions',
    description: 'Set defaults and retention for sessions.',
    content: () => (
      <>
        <DefaultsSettings />
        <SessionRetentionSettings />
      </>
    ),
  },
  shortcuts: {
    title: 'Shortcuts',
    description: 'Customize keyboard shortcuts.',
    content: () => (
      <>
        <KeyboardShortcutsSettings />
        <CommandTriggersSettings />
      </>
    ),
  },
  notifications: {
    title: 'Notifications',
    description: 'Choose when and how you get notified.',
    content: () => <NotificationSettings />,
  },
  tunnel: {
    title: 'External tunnel',
    description: 'Expose this instance over a remote tunnel.',
    content: () => <TunnelSettings />,
  },
};

export const PiChamberPage: React.FC<{ page: keyof typeof PAGES }> = ({ page }) => {
  const { isMobile } = useDeviceInfo();
  const { title, description, content } = PAGES[page];
  return (
    // The mobile header already shows the page title.
    <SettingsPageLayout
      title={isMobile ? undefined : title}
      description={isMobile ? undefined : description}
      className="pichamber-page-body"
    >
      {content()}
    </SettingsPageLayout>
  );
};
