/**
 * Plugins (`/api/pi/plugins`) and the marketplace (`/api/pi/marketplace/*`).
 *
 * A plugin is a Pi package with a `pichamber` block. Its agent half loads only
 * while it is enabled; its UI half is compiled into the app (native plugins).
 */

import type { PiExtensionConfigResponse } from './extensions';

export type PiPluginStateValue = boolean | string;

export interface PiPluginStateField {
  type: 'boolean' | 'enum';
  /** `global` applies everywhere; `project` is set per project directory. */
  scope: 'global' | 'project';
  default: PiPluginStateValue;
  label: string;
  description?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface PiPluginComposerToggle {
  id: string;
  /** Boolean state key the toggle flips. */
  state: string;
  label: string;
  /** Sprite icon name; unknown names fall back to a neutral mark. */
  icon?: string;
  description?: string;
}

export interface PiPluginImpact {
  tools: Array<{ name: string; exposure: string; tokens: number }>;
  /** Events the agent half hooks that can change the prompt or the request. */
  hooks: string[];
  commands: string[];
}

export interface PiPluginView {
  id: string;
  name: string;
  description: string;
  icon?: string;
  version: string;
  /** What the plugin is about (package keywords), to match a marketplace search. */
  keywords?: string[];
  bundled: boolean;
  enabled: boolean;
  /** Values resolved for the requested directory: project over global over default. */
  state: Record<string, PiPluginStateValue>;
  stateSchema: Record<string, PiPluginStateField>;
  contributes: {
    composerToggles?: PiPluginComposerToggle[];
    /** Order of state fields on the Settings page. */
    settings?: string[];
    /** Id of the native UI half compiled into the app. */
    ui?: string;
  };
  /** Measured agent cost; `null` when the plugin has no agent half. */
  impact: PiPluginImpact | null;
  impactError?: string;
}

export interface PiPluginListResponse {
  plugins: PiPluginView[];
}

/**
 * One session's own plugin values, set from the composer: `{ [pluginId]:
 * { [key]: value } }`, only for plugins that have any. Every other value
 * follows the plugin's settings.
 */
export interface PiPluginSessionStateResponse {
  sessionId: string;
  overrides: Record<string, Record<string, PiPluginStateValue>>;
}

/** `value: null` clears the session's own value. */
export interface PiPluginSessionStateInput {
  key: string;
  value: PiPluginStateValue | null;
}

export interface PiPluginSessionStateUpdate {
  id: string;
  sessionId: string;
  overrides: Record<string, PiPluginStateValue>;
}

export interface PiPluginStateInput {
  key: string;
  value: PiPluginStateValue;
  /** Required for `project`-scoped keys. */
  directory?: string;
}

// ----- Marketplace (server routes /api/pi/marketplace/*) --------------------

/** One npm package as the marketplace lists it. */
export interface PiMarketplacePackage {
  name: string;
  version?: string;
  description?: string;
  keywords: string[];
  /** The first maintainer's npm name. */
  publisher?: string;
  /** When the latest version was published (ISO). */
  date?: string;
  weeklyDownloads?: number;
  /** The package's keywords say it supports PiChamber. Confirmed on its page. */
  pichamberKeyword: boolean;
  links: { npm: string; repository?: string; homepage?: string };
  /** Featured only: why it is picked. */
  note?: string;
  /** Featured only: npm did not answer for it, so only its name and note are known. */
  unavailable?: boolean;
}

export interface PiMarketplaceSearchResponse {
  packages: PiMarketplacePackage[];
  /** How many Pi packages there are; only without search text. */
  total?: number;
  /** Offset of the next page, `null` at the end. */
  nextFrom: number | null;
}

export interface PiMarketplaceFeaturedResponse {
  packages: PiMarketplacePackage[];
  updated: string | null;
  source: 'remote' | 'builtin';
  /** True when the server is running with `PICHAMBER_OFFLINE=1` and skipped npm. */
  offline?: boolean;
}

/** A package's own page: what its latest manifest says. */
export interface PiMarketplacePackageDetail extends PiMarketplacePackage {
  license?: string;
  /** Resource types its `pi` block adds. */
  contains: Array<'extensions' | 'skills' | 'prompts' | 'themes'>;
  /** It has a `pichamber` block: confirmed PiChamber support. */
  pichamber: boolean;
  /** It carries Pi's `pi-package` keyword. */
  isPiPackage: boolean;
}

export interface PiMarketplaceVersionsResponse {
  /** Latest version per name; a name npm did not answer for is left out. */
  versions: Record<string, string>;
}

export interface PiExtensionPackageInstall {
  /** An npm package name, no version. */
  name: string;
  scope: 'user' | 'project';
  directory?: string;
}

export interface PiExtensionPackageInstallResponse extends PiExtensionConfigResponse {
  /** List id of the package just installed. */
  installedId?: string;
}
