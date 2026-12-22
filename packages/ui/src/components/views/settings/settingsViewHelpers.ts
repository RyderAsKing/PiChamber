import { isWebRuntime } from '@/lib/desktop';
import { getPWADisplayMode } from '@/lib/pwa';
import {
  type SettingsPageMeta,
  type SettingsPageSlug,
  type SettingsRuntimeContext,
} from '@/lib/settings/metadata';

export const SETTINGS_NAV_WIDTH = 256;
export const SETTINGS_SPLIT_SIDEBAR_WIDTH = 280;

export type MobileStage = 'nav' | 'page-sidebar' | 'page-content';
export const pageOrder: SettingsPageSlug[] = [
  'general',
  'appearance',
  'chat',
  'dictation',
  'notifications',
  'sessions',
  'shortcuts',
  'about',
  'projects',
  'remote-access',
  'servers',
  'tunnel',
  'git',
  'providers',
  'behavior',
  'snippets',
  'prompt-templates',
  'skills.installed',
  'plugins',
];

export function isPageAvailable(
  page: SettingsPageMeta,
  context: SettingsRuntimeContext,
): boolean {
  return page.isAvailable?.(context) ?? true;
}

export function buildRuntimeContext(isDesktop: boolean, isMobile: boolean, isCapacitor = false): SettingsRuntimeContext {
  const isWeb = !isDesktop && isWebRuntime();
  return { isWeb, isDesktop, isMobile, isCapacitor, isInstalled: getPWADisplayMode() !== 'browser' };
}

export function nextUniqueName(baseName: string, existingNames: Iterable<string>): string {
  const existing = new Set(existingNames);
  let name = baseName;
  let counter = 1;
  while (existing.has(name)) {
    name = `${baseName}-${counter}`;
    counter += 1;
  }
  return name;
}
