import type { SidebarSection } from '@/constants/sidebar';
import type { IconName } from '@/components/icon/icons';

export type SettingsPageSlug =
  | 'home'
  | 'general'
  | 'projects'
  | 'remote-access'
  | 'servers'
  | 'remote-instances'
  | 'providers'
  | 'behavior'
  | 'skills.installed'
  | 'plugins'
  | 'git'
  | 'appearance'
  | 'chat'
  | 'dictation'
  | 'language-servers'
  | 'shortcuts'
  | 'sessions'
  | 'snippets'
  | 'prompt-templates'
  | 'notifications'
  | 'tunnel'
  | 'about';

type SettingsPageGroup =
  | 'general'
  | 'projects'
  | 'agent';

export interface SettingsRuntimeContext {
  isWeb: boolean;
  isDesktop: boolean;
  isMobile: boolean;
  /** Native Capacitor shell (iOS/Android app); absent/false elsewhere. */
  isCapacitor?: boolean;
}

export interface SettingsPageMeta {
  slug: SettingsPageSlug;
  title: string;
  group: SettingsPageGroup;
  kind: 'single' | 'split';
  description?: string;
  keywords?: string[];
  isAvailable?: (ctx: SettingsRuntimeContext) => boolean;
}

export const SETTINGS_PAGE_METADATA: readonly SettingsPageMeta[] = [
  {
    slug: 'home',
    title: 'Settings',
    group: 'general',
    kind: 'single',
    description: 'Search and jump to common pages.',
    keywords: ['search', 'settings'],
  },
  {
    slug: 'general',
    title: 'General',
    group: 'general',
    kind: 'single',
    keywords: ['general', 'startup', 'launch at login', 'autostart', 'tray', 'password', 'passkey', 'security', 'privacy', 'telemetry', 'transport', 'network', 'lan', 'binary', 'cli', 'diagnostics', 'performance'],
  },
  {
    slug: 'projects',
    title: 'Projects',
    group: 'projects',
    kind: 'single',
    keywords: ['project', 'projects', 'worktree', 'worktrees', 'repo', 'repository', 'directory'],
  },
  {
    slug: 'remote-access',
    title: 'Remote access',
    group: 'projects',
    kind: 'single',
    description: 'How other devices reach this computer.',
    keywords: ['remote', 'access', 'mobile', 'phone', 'pair', 'qr', 'device', 'devices', 'tailscale', 'funnel', 'lan', 'network', 'wifi', 'password', 'passkey'],
    isAvailable: (ctx) => !ctx.isMobile && (ctx.isDesktop || ctx.isWeb),
  },
  {
    slug: 'servers',
    title: 'Servers',
    group: 'projects',
    kind: 'single',
    description: 'Which PiChamber server this app uses.',
    keywords: ['server', 'servers', 'instance', 'switch', 'connect', 'import link', 'host'],
    // Desktop shell plus the native Capacitor app (which manages its saved
    // servers here too). Hosted mobile web and plain web stay hidden.
    isAvailable: (ctx) => (!ctx.isMobile && ctx.isDesktop) || (ctx.isMobile && ctx.isCapacitor === true),
  },
  {
    slug: 'remote-instances',
    title: 'Remote instances',
    group: 'projects',
    kind: 'single',
    keywords: ['ssh', 'remote', 'instances', 'tunnels', 'forwarding', 'connection'],
    isAvailable: () => false,
  },
  {
    slug: 'providers',
    title: 'Providers',
    group: 'agent',
    kind: 'single',
    keywords: ['provider', 'providers', 'models', 'model', 'api key', 'api keys', 'openai', 'anthropic', 'ollama', 'credentials'],
  },
  {
    slug: 'behavior',
    title: 'Behavior',
    group: 'agent',
    kind: 'single',
    keywords: ['behavior', 'agents.md', 'system prompt', 'global rules', 'instructions', 'override'],
  },
  {
    slug: 'skills.installed',
    title: 'Skills',
    group: 'agent',
    kind: 'single',
    keywords: ['skill', 'skills', 'instructions', 'install', 'catalog'],
  },
  {
    slug: 'plugins',
    title: 'Extensions & Plugins',
    group: 'agent',
    kind: 'single',
    description: 'PiChamber plugins, and the extensions and packages Pi loads.',
    keywords: ['plugin', 'plugins', 'extension', 'extensions', 'package', 'packages', 'pi config', 'pi list', 'pi remove', 'add-ons', 'visuals', 'html', 'render', 'chart', 'diagram', 'tools', 'sub-agents', 'subagents', 'composer', 'toggles'],
  },
  {
    slug: 'git',
    title: 'Git',
    group: 'projects',
    kind: 'single',
    keywords: ['git', 'github', 'ssh', 'commit', 'oauth', 'prs', 'issues'],
  },
  {
    slug: 'appearance',
    title: 'Appearance',
    group: 'general',
    kind: 'single',
    keywords: ['theme', 'font', 'spacing', 'padding', 'corner radius', 'radius', 'input bar', 'keyboard', 'viewport', 'mobile', 'terminal', 'pwa', 'install name', 'app shortcuts'],
  },
  {
    slug: 'chat',
    title: 'Chat',
    group: 'general',
    kind: 'single',
    keywords: ['tools', 'diff', 'reasoning', 'dotfiles', 'draft', 'queue', 'output', 'copy', 'image', 'split messages', 'message actions'],
  },
  {
    slug: 'dictation',
    title: 'Dictation',
    group: 'general',
    kind: 'single',
    description: 'Record speech and insert a final transcript into the composer.',
    keywords: ['voice', 'speech', 'microphone', 'transcription', 'stt', 'whisper', 'parakeet'],
  },
  {
    slug: 'language-servers',
    title: 'Language servers',
    group: 'general',
    kind: 'single',
    description: 'Code intelligence from language servers in the file editor.',
    keywords: ['lsp', 'language server', 'code intelligence', 'completion', 'diagnostics', 'hover', 'definition'],
  },
  {
    slug: 'shortcuts',
    title: 'Shortcuts',
    group: 'general',
    kind: 'single',
    keywords: ['keyboard', 'hotkeys', 'shortcuts', 'bindings'],
  },
  {
    slug: 'sessions',
    title: 'Sessions',
    group: 'general',
    kind: 'single',
    keywords: ['defaults', 'default agent', 'default model', 'retention', 'memory', 'limits', 'zen'],
  },
  {
    slug: 'snippets',
    title: 'Snippets',
    group: 'agent',
    kind: 'single',
    keywords: ['snippet', 'snippets', 'text expansion'],
  },
  {
    slug: 'prompt-templates',
    title: 'Prompt templates',
    group: 'agent',
    kind: 'single',
    keywords: ['prompt template', 'prompt templates', 'slash command', 'slash commands'],
  },

  { slug: 'notifications', title: 'Notifications', group: 'general', kind: 'single', keywords: ['alerts', 'native', 'summary', 'summarization'], },
  { slug: 'tunnel', title: 'External tunnel', group: 'projects', kind: 'single', keywords: ['tunnel', 'external', 'cloudflare', 'qr', 'remote', 'mobile', 'share'], isAvailable: () => false, },
  { slug: 'about', title: 'About', group: 'general', kind: 'single', keywords: ['about', 'version', 'updates', 'release', 'changelog', 'pi', 'pichamber', 'open source'] },
] as const;

const LEGACY_SIDEBAR_SECTION_TO_SETTINGS_SLUG: Record<SidebarSection, SettingsPageSlug> = {
  sessions: 'sessions',
  skills: 'skills.installed',
  providers: 'providers',
  'git-identities': 'git',
  settings: 'home',
};

export function getSettingsPageMeta(slug: string): SettingsPageMeta | null {
  const normalized = slug.trim().toLowerCase();
  return (SETTINGS_PAGE_METADATA as readonly SettingsPageMeta[]).find((page) => page.slug === normalized) ?? null;
}

export function resolveSettingsSlug(value: string | null | undefined): SettingsPageSlug {
  const normalized = (value ?? '').trim().toLowerCase();
  if (!normalized) {
    return 'home';
  }

  // Legacy page split: `remote-instances` mixed incoming devices and outgoing
  // servers. It now resolves to `remote-access` (incoming); outgoing servers
  // live on `servers`. The hidden `remote-instances` metadata entry above
  // exists only so old slugs still resolve instead of falling to home.
  if (normalized === 'remote-instances') {
    return 'remote-access';
  }

  const legacy = (LEGACY_SIDEBAR_SECTION_TO_SETTINGS_SLUG as Record<string, SettingsPageSlug>)[normalized];
  if (legacy) {
    return legacy;
  }

  const direct = getSettingsPageMeta(normalized);
  if (direct) {
    return direct.slug;
  }

  return 'home';
}

// Lives here (not in SettingsView) so light consumers such as the command
// palette can render settings entries without statically importing the whole
// settings surface into the eager startup graph.
export function getSettingsNavIcon(slug: SettingsPageSlug): IconName | null {
  switch (slug) {
    case 'general':
      return 'equalizer';
    case 'projects':
      return 'folders';
    case 'remote-access':
      return 'server';
    case 'servers':
      return 'server';
    case 'remote-instances':
      return 'server';
    case 'appearance':
      return 'brush';
    case 'chat':
      return 'chat-1';
    case 'dictation':
      return 'voiceprint';
    case 'language-servers':
      return 'file-code';
    case 'snippets':
      return 'sticky-note';
    case 'prompt-templates':
      return 'terminal-box';
    case 'notifications':
      return 'notification-3';
    case 'shortcuts':
      return 'command';
    case 'sessions':
      return 'history';

    case 'providers':
      return 'cloud';
    case 'behavior':
      return 'brain';

    case 'skills.installed':
      return 'puzzle';
    case 'plugins':
      return 'plug';

    case 'git':
      return 'git-repository';

    case 'tunnel':
      return 'global';
    case 'about':
      return 'pichamber';
    case 'home':
      return null;
    default:
      return 'robot-2';
  }
}
