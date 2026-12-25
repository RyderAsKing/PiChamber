/** What a person configures: providers, Pi's settings, resources, snippets, and commands. */

import type { PiModel, PiModelRef, PiProvider, PiResource, PiThinkingLevel } from '../types';
import type { PiError } from './runtime';

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export interface PiProviderListResponse {
  providers: PiProvider[];
  /** Default model for new sessions (PiChamber or Pi fallback). */
  default?: PiModelRef;
}

export interface PiProviderLoginInput {
  providerId: string;
  type: 'api_key' | 'oauth';
  /** API key submission. The browser POSTs the value once; the server writes
   * it through Pi's credential runtime and never returns it. */
  apiKey?: string;
}

export interface PiProviderLoginState {
  id: string;
  providerId: string;
  state: 'pending' | 'complete' | 'failed';
  prompt?: {
    type: 'text' | 'secret' | 'select' | 'manual_code';
    message?: string;
    placeholder?: string;
    options?: Array<{ id: string; label: string; description?: string }>;
  };
  authUrl?: { url: string; instructions?: string };
  deviceCode?: { userCode: string; verificationUri: string; intervalSeconds?: number; expiresInSeconds?: number };
  error?: PiError;
}

export interface PiProviderLoginResponse {
  login: PiProviderLoginState;
}

type PiProviderApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';

/** Model fields configurable through PiChamber. Omitted values use Pi defaults. */
export interface PiProviderAddModelDetails {
  id: string;
  name?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<PiThinkingLevel, string | null>>;
  input?: Array<'text' | 'image'>;
  contextWindow?: number;
  maxTokens?: number;
}

export interface PiProviderModelsConfig {
  providerId: string;
  label: string;
  baseUrl: string;
  api: PiProviderApi;
  models: Array<PiModel & PiProviderAddModelDetails>;
}

export interface PiProviderConfigResponse {
  config: PiProviderModelsConfig | null;
  /** True when the file is saved but active Pi runtimes await an idle edge. */
  deferred?: boolean;
}

export interface PiProviderSetModelsInput extends PiProviderModelsConfig {
  /** Optional non-secret Pi models.json environment reference, e.g. `{env:API_KEY}`. */
  apiKeyReference?: string;
  /** Optional per-provider headers. Values are write-only and never returned. */
  headers?: Record<string, string>;
}

/** Single-model append to Pi `models.json` without replacing the provider. */
export interface PiProviderAddModelInput {
  providerId: string;
  model: PiProviderAddModelDetails;
}

// ---------------------------------------------------------------------------
// Pi settings
// ---------------------------------------------------------------------------

export interface PiSettingsSnapshot {
  pi: {
    global: { defaultProvider?: string; defaultModel?: string; defaultThinking?: PiThinkingLevel; defaultProjectTrust?: 'ask' | 'always' | 'never' };
    project: { trusted: boolean; denied?: boolean; requiresTrust?: boolean; defaultProvider?: string; defaultModel?: string; defaultThinking?: PiThinkingLevel };
  };
  pichamber: {
    version: 1;
    defaultModel?: PiModelRef;
    defaultThinking?: PiThinkingLevel;
    defaultThinkingByModel?: Record<string, PiThinkingLevel>;
    smallModel?: PiModelRef;
    defaultRetryLimit?: number;
    /** How extensions draw their UI; unset means `terminal`. */
    extensionUi?: PiExtensionUiMode;
    /** Whether a new session's first prompt is titled by a model; unset means on. */
    autoGenerateTitles?: boolean;
  };
}

/**
 * `terminal`: extensions see Pi's TUI mode and may draw `ctx.ui.custom()`
 * components. `dialogs`: they see RPC mode, so those that branch on the mode
 * use Pi's standard dialogs. Applies to sessions started after a change.
 */
export type PiExtensionUiMode = 'terminal' | 'dialogs';

/** A terminal's colours as `#rrggbb`: background, foreground and the 16-colour palette. */
export interface PiTerminalColors {
  background: string;
  foreground: string;
  palette: string[];
}

/**
 * Pi's colours for extension surfaces: Pi theme token names (`accent`,
 * `border`, `selectedBg`, ...) to `#rrggbb`. Tokens Pi leaves to the
 * terminal's default are absent. `background` is the theme's own page
 * background, for named themes that have one.
 */
export interface PiExtensionPalette {
  theme: string;
  appearance: 'light' | 'dark';
  background?: string;
  colors: Record<string, string>;
}

export interface PiSettingsUpdateInput {
  scope: 'global' | 'project';
  defaultModel?: PiModelRef | null;
  defaultThinking?: PiThinkingLevel | null;
  trust?: boolean | null;
}

export interface PiSettingsUpdateResponse extends Pick<PiSettingsSnapshot, 'pi'> {
  /** True when the file is saved but active Pi runtimes await an idle edge. */
  deferred?: boolean;
}

export interface PiChamberDefaultsUpdateInput {
  defaultModel?: PiModelRef | null;
  defaultThinking?: PiThinkingLevel | null;
  /** Per-model thinking. `null` clears the map; a per-key `null` deletes that model. */
  defaultThinkingByModel?: Record<string, PiThinkingLevel | null> | null;
  smallModel?: PiModelRef | null;
  defaultRetryLimit?: number | null;
  extensionUi?: PiExtensionUiMode | null;
  /** Title a new session's first prompt with a model; unset means on. */
  autoGenerateTitles?: boolean | null;
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

export interface PiResourceListResponse {
  skills: PiResource[];
  prompts: PiResource[];
  agents: PiResource[];
  /** True when the file is saved but active Pi runtimes await an idle edge. */
  deferred?: boolean;
}

export interface PiResourceUpdateInput {
  resourceId: string;
  content: string;
  directory?: string;
}

export interface PiPromptTemplateCreateInput {
  name: string;
  description: string;
  content: string;
  location: 'global' | 'project';
  directory?: string;
}

export type PiPromptTemplateUpdateInput = Partial<PiPromptTemplateCreateInput>;

// ---------------------------------------------------------------------------
// PiChamber snippets (PiChamber-owned `#name` text expansion)
// ---------------------------------------------------------------------------

export interface PiSnippet {
  id: string;
  name: string;
  content: string;
  description?: string;
  aliases: string[];
  scope: 'global' | 'project';
  directory?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface PiSnippetListResponse {
  snippets: PiSnippet[];
  /** Absolute path of the server file holding global and project snippets; absent from older servers. */
  file?: string;
}

export interface PiSnippetCreateInput {
  name: string;
  content: string;
  description?: string;
  aliases?: string[];
  scope: 'global' | 'project';
  directory?: string;
}

export type PiSnippetUpdateInput = Partial<PiSnippetCreateInput>;

// ---------------------------------------------------------------------------
// Pi native commands (`/name` resolved by the Pi session runtime)
// ---------------------------------------------------------------------------

export interface PiCommand {
  name: string;
  description?: string;
  source: 'prompt' | 'extension' | 'skill';
  scope?: string;
}

export interface PiCommandListResponse {
  directory?: string;
  commands: PiCommand[];
}
