import type { SettingsPageSlug, SettingsRuntimeContext } from './metadata';
import { getSettingsPageMeta } from './metadata';

interface SettingsSearchItem {
  id: string;
  page: SettingsPageSlug;
  title: string;
  description?: string;
  keywords?: string[];
  isAvailable?: (ctx: SettingsSearchAvailabilityContext) => boolean;
}

export interface SettingsSearchResult extends Omit<SettingsSearchItem, 'description'> {
  title: string;
  description: string | null;
  pageTitle: string;
}

interface SettingsSearchAvailabilityContext extends SettingsRuntimeContext {
  isMobile: boolean;
  isDesktopLocalOrigin: boolean;
  // macOS desktop shell — for controls that only render on darwin (e.g. dock badge).
  isMac: boolean;
  // Windows desktop shell — for controls that only render on win32.
  isWindows: boolean;
  // Linux desktop shell — for controls that only render on linux.
  isLinux: boolean;
  // Windows ARM64 uses a reduced settings surface.
  isWindowsArm64: boolean;
}

const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  {
    id: 'appearance.time-format',
    page: 'appearance',
    title: "Time format",
    keywords: ['clock', '12h', '24h'],
  },
  {
    id: 'appearance.week-start',
    page: 'appearance',
    title: "Week starts on",
    keywords: ['calendar', 'monday', 'sunday'],
  },
  {
    id: 'appearance.sidebar-view',
    page: 'appearance',
    title: "Sidebar view",
    keywords: ['sidebar', 'sessions', 'folders', 'workspace', 'timeline', 'threads', 'layout', 'group'],
  },
  {
    id: 'appearance.color-mode',
    page: 'appearance',
    title: "Mode",
    description: "Follow the system, or stay light or dark.",
    keywords: ['color mode', 'colour mode', 'light mode', 'dark mode', 'system theme', 'appearance'],
  },
  {
    id: 'appearance.theme',
    page: 'appearance',
    title: "Theme",
    description: "Pick a theme; it has a light and a dark version, used by the mode.",
    keywords: ['theme', 'color', 'colour', 'palette', 'light theme', 'dark theme', 'custom themes', 'reload themes'],
  },
  {
    id: 'appearance.wallpaper',
    page: 'appearance',
    title: "Wallpaper",
    description: "A pattern or your own picture behind the new-session screen.",
    keywords: ['background', 'dither', 'ascii', 'halftone', 'strands', 'grain', 'pattern', 'new session', 'texture'],
  },
  {
    id: 'appearance.wallpaper-picture',
    page: 'appearance',
    title: "Wallpaper picture",
    description: "Upload a picture to show behind the pattern, which takes its colours.",
    keywords: ['image', 'photo', 'upload', 'background', 'wallpaper', 'custom', 'show behind the pattern'],
  },
  {
    id: 'appearance.wallpaper-sessions',
    page: 'appearance',
    title: "Show in open sessions",
    description: "Also show the wallpaper at the top of open sessions, fainter and still.",
    keywords: ['wallpaper', 'background', 'session', 'chat', 'picture', 'everywhere'],
  },
  {
    id: 'appearance.wallpaper-motion',
    page: 'appearance',
    title: "Moving wallpaper",
    description: "The wallpaper's pattern drifts slowly.",
    keywords: ['animate', 'animation', 'motion', 'wallpaper', 'dither', 'ascii', 'halftone', 'strands'],
  },
  {
    id: 'appearance.dock-badge',
    page: 'appearance',
    title: "Dock badge",
    description: "Show a count of chats with unseen activity on the macOS dock icon.",
    keywords: ['dock', 'badge', 'unread', 'unseen', 'counter', 'count', 'notification', 'macos'],
    // Exactly matches the render guard in PiChamberVisualSettings: any darwin
    // Electron shell (isMac already implies isDesktopShell), local or remote host.
    isAvailable: (ctx) => ctx.isMac,
  },
  {
    id: 'appearance.pwa-install-name',
    page: 'appearance',
    title: "Install app name",
    description: "Used by PWA installation process.",
    keywords: ['pwa', 'installed app'],
    isAvailable: (ctx) => ctx.isWeb && !ctx.isDesktop,
  },
  {
    id: 'appearance.pwa-orientation',
    page: 'appearance',
    title: "Install orientation",
    description: "Used by the installed web app. Reinstall the PWA after changing this.",
    keywords: ['pwa', 'portrait', 'landscape'],
    isAvailable: (ctx) => ctx.isWeb && !ctx.isDesktop,
  },
  {
    id: 'appearance.mobile-keyboard-mode',
    page: 'appearance',
    title: "Mobile keyboard behavior",
    description: "Default browser behavior is safest. Resize content asks supported browsers to shrink the app when the on-screen keyboard opens.",
    keywords: ['mobile', 'keyboard', 'resize'],
    isAvailable: (ctx) => ctx.isMobile && ctx.isWeb && !ctx.isDesktop,
  },
  {
    id: 'appearance.interface-font-size',
    page: 'appearance',
    title: "Interface font size",
    keywords: ['font', 'text size', 'ui scale'],
  },
  {
    id: 'appearance.terminal-font-size',
    page: 'appearance',
    title: "Terminal font size",
    keywords: ['terminal', 'font', 'text size'],
  },
  {
    id: 'appearance.terminal-shell',
    page: 'general',
    title: "Terminal shell",
    description: "Restart the terminal to apply this change to the current session.",
    keywords: ['terminal', 'shell', 'bash', 'zsh', 'fish', 'pwsh', 'powershell'],
  },
  {
    id: 'appearance.editor-font-size',
    page: 'appearance',
    title: "Editor font size",
    keywords: ['editor', 'font', 'text size', 'code'],
  },
  {
    id: 'appearance.spacing-density',
    page: 'appearance',
    title: "Spacing density",
    keywords: ['density', 'compact', 'comfortable', 'spacing'],
  },
  {
    id: 'appearance.input-bar-offset',
    page: 'appearance',
    title: "Input bar offset",
    description: "Raise input bar to avoid OS-level screen obstructions like home bars.",
    keywords: ['input', 'home bar', 'offset'],
    // Only the mobile composer applies this offset (ChatInput gates on isMobile).
    isAvailable: (ctx) => ctx.isMobile,
  },
  {
    id: 'appearance.auto-save-enabled',
    page: 'general',
    title: "Auto-save files",
    description: "Automatically save file edits after you stop typing. Disable to require manual save.",
    keywords: ['editor', 'autosave', 'auto-save', 'files', 'save'],
  },
  {
    id: 'appearance.expanded-editor-toolbar',
    page: 'general',
    title: "Always show editor toolbar (docked under the file tabs)",
    keywords: ['editor', 'toolbar', 'tabs', 'docked', 'files'],
  },
  {
    id: 'appearance.wrap-lines-by-default',
    page: 'appearance',
    title: "Wrap long lines in files and diffs",
    description: "Applies to the file viewer and diffs. The wrap toggle in each view overrides it until reload.",
    keywords: ['word wrap', 'wrap', 'line wrap', 'soft wrap', 'wrap lines', 'diff', 'editor'],
  },
  {
    id: 'appearance.file-editor-keymap',
    page: 'general',
    title: "File editor keymap",
    keywords: ['editor', 'vim', 'keymap'],
  },
  {
    id: 'appearance.terminal-quick-keys',
    page: 'general',
    title: "Terminal quick keys",
    description: "Show Esc, Ctrl, Arrows in terminal view",
    keywords: ['terminal', 'keyboard', 'esc', 'ctrl', 'arrows'],
  },
  {
    id: 'dictation.enabled',
    page: 'dictation',
    title: "Enable dictation",
    description: "Record speech and insert the final transcript at the composer caret.",
    keywords: ['voice', 'speech', 'microphone', 'stt'],
  },
  {
    id: 'dictation.provider',
    page: 'dictation',
    title: "Transcription provider",
    keywords: ['local', 'remote', 'openai', 'whisper', 'parakeet'],
  },
  {
    id: 'dictation.language',
    page: 'dictation',
    title: "Dictation language",
    keywords: ['language', 'locale', 'auto-detect'],
  },
  {
    id: 'dictation.models',
    page: 'dictation',
    title: "Local speech models",
    keywords: ['download', 'delete', 'whisper', 'parakeet'],
  },
  {
    id: 'dictation.remote',
    page: 'dictation',
    title: "OpenAI-compatible transcription",
    keywords: ['api key', 'server url', 'audio transcriptions'],
  },
  {
    id: 'language-servers.servers',
    page: 'language-servers',
    title: "Language servers",
    description: "Enable or disable the language servers the editor can use.",
    keywords: ['lsp', 'language server', 'code intelligence', 'completion', 'diagnostics', 'hover', 'definition'],
  },
  {
    id: 'language-servers.trusted-folders',
    page: 'language-servers',
    title: "Trusted folders",
    description: "Folders where language servers may start.",
    keywords: ['lsp', 'trust', 'trusted', 'folder', 'directory'],
  },
  {
    id: 'about.desktop-update-channel',
    page: 'about',
    title: "Desktop app channel",
    description: "Choose stable desktop releases only, or check stable releases before desktop release candidates. Switching channels does not downgrade the installed app.",
    keywords: ['updates', 'update channel', 'release candidate', 'rc', 'electron', 'prerelease'],
    isAvailable: (ctx) => ctx.isDesktop,
  },
  {
    id: 'about.server-update-channel',
    page: 'about',
    title: "Server channel",
    description: "Choose stable server releases only, or check stable releases before server release candidates. Switching channels does not downgrade the installed server.",
    keywords: ['updates', 'update channel', 'release candidate', 'rc', 'server', 'remote', 'prerelease'],
    // Everywhere but the desktop app's built-in server, which updates with the app.
    isAvailable: (ctx) => !(ctx.isDesktop && ctx.isDesktopLocalOrigin),
  },
  {
    id: 'about.app-update-channel',
    page: 'about',
    title: "App channel",
    description: "Choose stable app releases only, or include release candidates. Switching channels does not downgrade the installed app.",
    keywords: ['updates', 'update channel', 'release candidate', 'rc', 'android', 'ios', 'mobile', 'prerelease'],
    isAvailable: (ctx) => ctx.isCapacitor === true,
  },
  {
    id: 'about.diagnostics',
    page: 'about',
    title: "Diagnostics",
    description: "Run read-only checks for runtime versions, tools, daemons, and platform settings, and copy a sanitized report.",
    keywords: ['diagnostics', 'health', 'bug report', 'node', 'bun', 'git', 'npm', 'gh', 'nono', 'windows', 'longpaths', 'autocrlf', 'pathext', 'sandbox'],
  },
  {
    id: 'general.chat-link-target',
    page: 'general',
    title: "Open chat links in",
    description: "Open web links clicked in chat in the PiChamber browser or the system browser.",
    keywords: ['browser', 'links', 'url', 'web', 'open', 'external', 'system browser'],
  },
  {
    id: 'general.browser-data',
    page: 'general',
    title: "Clear browsing data",
    description: "Sign out of every site in the server browser by deleting its cookies and site data.",
    keywords: ['browser', 'cookies', 'logins', 'sign in', 'saved', 'clear', 'cache', 'web'],
  },
  {
    id: 'general.performance-overlay',
    page: 'general',
    title: "Performance overlay",
    description: "Show a live frame-time overlay for debugging jank. Adds overhead and stays on this device only.",
    keywords: ['fps', 'performance', 'hud', 'diagnostics', 'debug', 'jank', 'frame'],
  },
  {
    id: 'general.process-performance-recording',
    page: 'general',
    title: "Record Electron process performance",
    description: "Record Electron process CPU and memory samples to a local diagnostics file.",
    keywords: ['performance', 'diagnostics', 'memory', 'cpu', 'electron', 'process', 'recording'],
    isAvailable: (ctx) => ctx.isDesktop,
  },
  {
    id: 'chat.draft-starters-visible',
    page: 'chat',
    title: "Show starters on new session screen",
    keywords: ['starter', 'starters', 'new session', 'welcome', 'suggestions'],
  },
  {
    id: 'chat.follow-up-behavior',
    page: 'chat',
    title: "Follow-up behavior",
    description: "Choose what happens when you send a follow-up while the agent is still responding. Follow-up waits until the agent finishes; Steering is delivered at the next supported tool or turn boundary. Follow-ups stay on this device.",
    keywords: ['follow up', 'follow-up', 'queue', 'steer', 'steering', 'send immediately', 'send now'],
  },
  {
    id: 'chat.show-all-agent-responses',
    page: 'chat',
    title: "Show all agent responses",
    description: "Show the agent's mid-turn responses above its final reply, in a quieter color. They stay in the activity list too. On long turns, earlier responses load on request.",
    keywords: ['responses', 'mid-turn', 'activity', 'rail', 'toggle'],
  },
  {
    id: 'sessions.default-model',
    page: 'sessions',
    title: "Default model",
    keywords: ['model', 'provider', 'new sessions', 'picker'],
  },
  {
    id: 'sessions.default-thinking',
    page: 'sessions',
    title: "Default thinking",
    keywords: ['thinking', 'reasoning', 'variant', 'new sessions', 'per model'],
  },
  {
    id: 'sessions.default-retry-limit',
    page: 'sessions',
    title: "Default retry limit",
    description: "How many times Pi automatically retries a failed agent turn for new sessions.",
    keywords: ['retry', 'retries', 'retry limit', 'auto retry', 'max retries', 'agent run'],
  },
  {
    id: 'sessions.extension-interface',
    page: 'sessions',
    title: "Extension interface",
    description: "Let extensions draw their terminal UI, or ask them for standard dialogs.",
    keywords: ['extension', 'extensions', 'terminal', 'tui', 'custom ui', 'dialogs', 'permission prompts', 'keyboard'],
  },
  {
    id: 'sessions.thinking-defaults',
    page: 'sessions',
    title: "Thinking defaults",
    description: "Per-model thinking for new sessions and composer model changes.",
    keywords: ['thinking', 'reasoning', 'per model', 'default thinking'],
  },
  {
    id: 'sessions.deletion-dialog',
    page: 'sessions',
    title: "Show deletion dialog",
    keywords: ['delete', 'confirmation'],
  },
  {
    id: 'sessions.small-model',
    page: 'sessions',
    title: "Small model",
    description: "A cheap model for quick tasks like session titles and worktree names.",
    keywords: ['small model', 'utility', 'summary', 'recap', 'cheap', 'override', 'picker'],
  },
  {
    id: 'sessions.auto-generate-titles',
    page: 'sessions',
    title: "Generate session titles",
    description: "Name a new session from your first message with the small model, or the session's own model, and save that name.",
    keywords: ['title', 'titles', 'session name', 'naming', 'rename', 'auto title', 'small model', 'generate'],
  },
  {
    id: 'sessions.auto-archive',
    page: 'sessions',
    title: "Archive idle sessions after",
    description: "Archives sessions after this many days without activity. Sending a message brings one back.",
    keywords: ['archive', 'auto-archive', 'idle', 'settle', 'retention', 'cleanup', 'inactive', 'days'],
  },
  {
    id: 'sessions.auto-delete',
    page: 'sessions',
    title: "Delete archived sessions",
    description: "Deletes archived sessions this many days after they were archived.",
    keywords: ['delete', 'auto-delete', 'retention', 'cleanup', 'expire', 'days'],
  },
  {
    id: 'sessions.auto-cleanup',
    page: 'sessions',
    title: "Archive and delete now",
    keywords: ['cleanup', 'retention', 'archive', 'delete', 'run'],
  },
  {
    id: 'sessions.desktop-launch-at-login',
    page: 'general',
    title: "Start PiChamber when you log in",
    description: "Starts the app in the background without opening a window. Use the desktop status icon to open it.",
    keywords: ['desktop', 'startup', 'login', 'launch', 'background', 'autostart'],
    isAvailable: (ctx) => ctx.isDesktop,
  },
  {
    id: 'sessions.desktop-mac-menu-bar',
    page: 'general',
    title: "Show PiChamber in the menu bar",
    description: "Requires an app restart. When off, PiChamber does not create the menu bar item or run its session, approval, and usage updates.",
    keywords: ['desktop', 'menu bar', 'tray', 'status item', 'macos', 'background'],
    isAvailable: (ctx) => ctx.isDesktopLocalOrigin && ctx.isMac,
  },
  {
    id: 'sessions.desktop-minimize-to-tray',
    page: 'general',
    title: "Minimize to the system tray",
    description: "Hides PiChamber in the system tray instead of leaving it in the taskbar when you minimize the window.",
    keywords: ['desktop', 'tray', 'system tray', 'minimize', 'taskbar', 'background', 'windows', 'linux'],
    isAvailable: (ctx) => ctx.isDesktop && (ctx.isWindows || ctx.isLinux),
  },
  {
    id: 'sessions.desktop-close-to-tray',
    page: 'general',
    title: "Close to the system tray",
    description: "Keeps PiChamber running in the system tray when you close the main window. Turn this off to quit the app when the window closes.",
    keywords: ['desktop', 'tray', 'system tray', 'close', 'quit', 'exit', 'background', 'windows', 'linux'],
    isAvailable: (ctx) => ctx.isDesktop && (ctx.isWindows || ctx.isLinux),
  },
  {
    id: 'sessions.desktop-keep-awake',
    page: 'general',
    title: "Keep computer awake while PiChamber is running",
    description: "Prevents system sleep so phones can keep reaching this app. The screen can still turn off.",
    keywords: ['desktop', 'sleep', 'awake', 'server', 'mobile', 'phone'],
    isAvailable: (ctx) => ctx.isDesktop,
  },
  {
    id: 'sessions.desktop-ui-password',
    page: 'remote-access',
    title: "Desktop UI password",
    description: "PiChamber asks after restart, then when the login session expires: after 12 hours, or 7 days with Trust this device. Leave empty to disable login.",
    keywords: ['desktop', 'password', 'auth', 'login', 'remote access', 'security'],
    isAvailable: (ctx) => ctx.isDesktopLocalOrigin,
  },
  {
    id: 'sessions.desktop-lan-access',
    page: 'remote-access',
    title: "Let other devices on your local network open this app",
    description: "Restarts the app so phones, tablets, and other computers on your Wi-Fi can open it. On Windows, allow PiChamber through the firewall if a phone still cannot connect.",
    keywords: ['desktop', 'lan', 'network', 'phone', 'tablet', 'wifi', 'firewall', 'remote access', 'local network'],
    isAvailable: (ctx) => ctx.isDesktopLocalOrigin,
  },
  {
    id: 'git.github-status',
    page: 'git',
    title: "GitHub CLI status",
    description: "Installed version and signed-in hosts.",
    keywords: ['github', 'gh', 'cli', 'version', 'installed'],
  },
  {
    id: 'git.github-account',
    page: 'git',
    title: "GitHub account",
    description: "Signed-in account per host from the GitHub CLI (read-only).",
    keywords: ['github', 'account', 'login', 'gh auth', 'prs', 'issues'],
  },
  {
    id: 'git.github-scopes',
    page: 'git',
    title: "GitHub token scopes",
    description: "Missing scopes with the gh auth refresh command.",
    keywords: ['github', 'scopes', 'token', 'permissions', 'gh auth refresh'],
  },
  {
    id: 'git.github-check-again',
    page: 'git',
    title: "Check GitHub again",
    keywords: ['github', 'refresh', 'retry', 'check again'],
  },
  {
    id: 'git.changes-view',
    page: 'git',
    title: "Changes view",
    keywords: ['changes', 'flat list', 'tree view'],
  },
  {
    id: 'git.gitignored-files',
    page: 'git',
    title: "Display gitignored files",
    keywords: ['ignored', 'files', 'gitignore'],
  },
  {
    id: 'projects.name',
    page: 'projects',
    title: "Name",
    keywords: ['label', 'display name', 'project metadata', 'project name'],
  },
  {
    id: 'projects.default-model',
    page: 'projects',
    title: "Default model",
    keywords: ['model', 'provider', 'new chat', 'session default', 'project metadata'],
  },
  {
    id: 'projects.worktree',
    page: 'projects',
    title: "Worktree",
    keywords: ['worktree', 'branch', 'repository'],
  },
  {
    id: 'projects.worktree.setup.wait',
    page: 'projects',
    title: "Wait for setup commands before creating or sending a session",
    keywords: ['worktree', 'setup commands', 'bootstrap', 'wait'],
  },
  {
    id: 'projects.sandbox',
    page: 'projects',
    title: "Sandbox",
    description: "Run a project's sessions inside nono, with allowed hosts, local ports and extra folders.",
    keywords: ['sandbox', 'nono', 'isolation', 'landlock', 'allowed hosts', 'ports', 'extra folders'],
  },
  {
    id: 'projects.default-folder',
    page: 'projects',
    title: "Default projects folder",
    description: "Folder that Add folder starts in, on every device.",
    keywords: ['default', 'folder', 'directory', 'root', 'source', 'repos', 'browse', 'add folder', 'add project'],
  },
  {
    id: 'projects.sandboxing',
    page: 'projects',
    title: "Sandboxing",
    description: "Whether nono can run on the server machine, what it cannot enforce there, and the sandbox profile.",
    keywords: ['sandbox', 'nono', 'landlock', 'seatbelt', 'macos', 'wsl', 'wsl2', 'check again', 'isolation', 'profile', 'policy', 'custom profile'],
  },
  {
    id: 'projects.sandbox-default',
    page: 'projects',
    title: "Sandbox projects by default",
    description: "Sandbox every project set to Default, including folders you add later.",
    keywords: ['sandbox', 'nono', 'default', 'all projects', 'isolation'],
  },
  {
    id: 'projects.sandbox-default-hosts',
    page: 'projects',
    title: "Allowed hosts for all projects",
    description: "Hosts every sandboxed project's agent may reach, with GitHub and package registry presets.",
    keywords: ['sandbox', 'nono', 'allowed hosts', 'network', 'github', 'npm', 'registry', 'domains'],
  },
  {
    id: 'remote-access.client-auth',
    page: 'remote-access',
    title: "Add a device",
    description: "Create a one-time QR code so the PiChamber app on another device can connect to this server.",
    keywords: ['pairing link', 'pair', 'qr', 'device', 'devices', 'mobile', 'phone', 'remote access', 'relay', 'connect from anywhere'],
  },
  {
    id: 'remote-access.ways',
    page: 'remote-access',
    title: "Ways to connect",
    description: "Local network and Tailscale routes other devices can use to reach this computer.",
    keywords: ['connect', 'route', 'routes', 'remote access', 'lan', 'tailscale'],
  },
  {
    id: 'remote-access.lan',
    page: 'remote-access',
    title: "Local network",
    description: "Phones and computers on your Wi-Fi reach this computer directly.",
    keywords: ['lan', 'network', 'wifi', 'local network', 'remote access'],
  },
  {
    id: 'remote-access.tailscale',
    page: 'remote-access',
    title: "Tailscale",
    description: "Private tailnet or public Funnel address for this computer.",
    keywords: ['tailscale', 'funnel', 'vpn', 'tailnet', 'private', 'public', 'remote access', 'serve'],
  },
  {
    id: 'remote-access.tailscale-port',
    page: 'remote-access',
    title: "Tailscale HTTPS port",
    description: "HTTPS port for the Tailscale address.",
    keywords: ['port', '443', '8443', '10000', 'https', 'conflict'],
  },
  {
    id: 'remote-access.devices',
    page: 'remote-access',
    title: "Devices with access",
    description: "Paired devices and pending pairings. Revoking removes a device immediately.",
    keywords: ['device', 'devices', 'paired', 'revoke', 'remove device', 'remote access'],
  },
  {
    id: 'remote-access.security',
    page: 'remote-access',
    title: "Remote access security",
    description: "The password protects browser sign-in and is required for Local network and Tailscale access.",
    keywords: ['security', 'password', 'passkey', 'remote access', 'sign-in', 'login'],
  },
  {
    id: 'remote-access.passkeys',
    page: 'remote-access',
    title: "Passkeys",
    description: "Sign in with a passkey instead of the UI password.",
    keywords: ['passkey', 'passkeys', 'webauthn', 'password', 'remote access', 'security'],
    isAvailable: (ctx) => ctx.isWeb && !ctx.isDesktop && !ctx.isMobile,
  },
  {
    id: 'servers.direct-hosts',
    page: 'servers',
    title: "Saved servers",
    description: "Servers this app can switch to. Import a pairing link from the other server, or add one by address.",
    keywords: ['server', 'servers', 'saved servers', 'other servers', 'instance', 'server url', 'connection token', 'import link', 'host switcher', 'switch', 'connect', 'additional headers', 'request headers', 'cloudflare access', 'service token'],
    isAvailable: (ctx) => ctx.isDesktop || (ctx.isMobile && ctx.isCapacitor === true),
  },
  {
    id: 'behavior.system-prompt',
    page: 'behavior',
    title: "Global AGENTS.md",
    description: "Global rules are combined with project rules",
    keywords: ['agents.md', 'global instructions', 'system prompt'],
  },
  {
    id: 'behavior.response-style',
    page: 'behavior',
    title: "Response style",
    description: "When enabled, these instructions guide how the assistant responds in each new conversation. They are sent with your first message and do not change your global AGENTS.md rules.",
    keywords: ['tone', 'concise', 'detailed', 'custom instructions'],
  },
  {
    id: 'snippets.create',
    page: 'snippets',
    title: "Create snippet",
    keywords: ['add', 'new snippet'],
  },
  {
    id: 'snippets.content',
    page: 'snippets',
    title: "Content",
    keywords: ['markdown', 'text expansion'],
  },
  {
    id: 'prompt-templates.create',
    page: 'prompt-templates',
    title: "Create prompt template",
    keywords: ['add', 'new prompt', 'slash command'],
  },
  {
    id: 'prompt-templates.content',
    page: 'prompt-templates',
    title: "Content",
    keywords: ['markdown', 'prompt', 'template', 'arguments'],
  },
  {
    id: 'providers.connect',
    page: 'providers',
    title: "Connect provider",
    keywords: ['add provider', 'connect provider', 'credentials'],
  },
  {
    id: 'providers.custom',
    page: 'providers',
    title: "Custom provider",
    description: "Add an OpenAI-compatible provider with a base URL, credentials, and model list. Saved to Pi so it is available in chat like any other provider.",
    keywords: ['other', 'custom', 'openai-compatible', 'base url', 'api key'],
  },
  {
    id: 'providers.auth',
    page: 'providers',
    title: "Authentication",
    keywords: ['api key', 'oauth', 'credentials'],
  },
  {
    id: 'providers.connection-details',
    page: 'providers',
    title: "Connection details",
    keywords: ['config', 'source', 'disconnect'],
  },
  {
    id: 'providers.models',
    page: 'providers',
    title: "Available models",
    description: "Hide models you do not want in the composer or session default pickers.",
    keywords: ['models', 'hide', 'show'],
  },
  {
    id: 'plugins.visuals',
    page: 'plugins',
    title: "Visuals",
    description: "Let the agent draw HTML pages in the chat",
    keywords: ['html', 'render', 'chart', 'diagram', 'page', 'mockup', 'plugin'],
  },
  {
    id: 'plugins.subagents',
    page: 'plugins',
    title: "Sub-agents",
    description: "Let the agent hand tasks to other agents with their own context",
    keywords: ['subagent', 'sub-agent', 'agents', 'delegate', 'parallel', 'chain', 'scout', 'reviewer', 'plugin'],
  },
  {
    id: 'plugins.browse',
    page: 'plugins',
    title: "Browse Pi packages",
    description: "Find and install Pi packages from npm, and see which work with PiChamber",
    keywords: ['marketplace', 'browse', 'install', 'npm', 'gallery', 'store', 'find', 'search', 'pi install', 'update'],
  },
  {
    id: 'plugins.extensions',
    page: 'plugins',
    title: "Pi extensions",
    description: "Turn Pi's extensions on or off, globally or for this project",
    keywords: ['extension', 'extensions', 'pi config', 'global', 'project', 'override', 'enable', 'disable', 'load'],
  },
  {
    id: 'plugins.extensions.packages',
    page: 'plugins',
    title: "Pi packages",
    description: "See the packages Pi has installed, update one, or remove it",
    keywords: ['package', 'packages', 'npm', 'git', 'pi list', 'pi remove', 'uninstall', 'remove', 'installed'],
  },
  {
    id: 'plugins.extensions.builtin',
    page: 'plugins',
    title: "Built into Pi",
    description: "Extensions that ship with Pi",
    keywords: ['built-in', 'builtin', 'mcp', 'codemode', 'tool-search', 'tool search'],
  },
  {
    id: 'skills.discovery',
    page: 'skills.installed',
    title: "Skills",
    keywords: ['skills', 'agent skills', 'project resources'],
  },
  {
    id: 'shortcuts.keyboard-shortcuts',
    page: 'shortcuts',
    title: "Keyboard shortcuts",
    description: "Capture a new key combo, save it, and bindings will update immediately.",
    keywords: ['keyboard', 'hotkeys', 'bindings'],
  },
  {
    id: 'shortcuts.command-triggers',
    page: 'shortcuts',
    title: "Command triggers",
    description: "Quick-action buttons above the composer and optional keybindings that run slash commands.",
    keywords: ['quick actions', 'slash commands', 'toolbar buttons', 'triggers'],
  },
  {
    id: 'tunnel.provider',
    page: 'tunnel',
    title: "Provider",
    description: "Configure secure remote access with your own managed Cloudflare tunnel.",
    keywords: ['managed remote', 'managed local', 'cloudflare'],
  },
  {
    id: 'tunnel.type',
    page: 'tunnel',
    title: "Tunnel type",
    keywords: ['managed remote', 'managed local'],
  },
  {
    id: 'tunnel.ttl',
    page: 'tunnel',
    title: "Connect link TTL",
    description: "Tunnel session TTL",
    keywords: ['expiry', 'expiration', 'session ttl', 'connect link ttl'],
  },
  {
    id: 'tunnel.managed-remote',
    page: 'tunnel',
    title: "Saved managed remote tunnels",
    keywords: ['cloudflare', 'hostname', 'token', 'managed remote'],
  },
  {
    id: 'tunnel.managed-local-config',
    page: 'tunnel',
    title: "Configuration file",
    description: "Managed local tunnels use your local cloudflared configuration file.",
    keywords: ['cloudflared', 'config', 'yaml', 'json', 'managed local'],
  },
  {
    id: 'tunnel.start',
    page: 'tunnel',
    title: "Start tunnel",
    description: "Connect links are one-time and are revoked when tunnel stops or connect-link TTL expires.",
    keywords: ['connect link', 'qr code', 'public url', 'remote access'],
  },
  {
    id: 'notifications.delivery',
    page: 'notifications',
    title: "Notification delivery",
    keywords: ['desktop notifications', 'mobile notifications', 'system notifications'],
  },
  {
    id: 'notifications.events',
    page: 'notifications',
    title: "Notification events",
    keywords: ['completion', 'finished', 'errors', 'failed', 'input needed', 'approval', 'waiting', 'extension'],
  },
] as const;

interface BuildSettingsSearchResultsOptions {
  query: string;
  runtimeCtx: SettingsSearchAvailabilityContext;
  visiblePageSlugs?: SettingsPageSlug[];
  getPageTitle: (slug: SettingsPageSlug) => string;
}

function normalizeSearchText(value: string): string {
  return value.trim().toLocaleLowerCase();
}

export function buildSettingsSearchResults({
  query,
  runtimeCtx,
  visiblePageSlugs,
  getPageTitle,
}: BuildSettingsSearchResultsOptions): SettingsSearchResult[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) {
    return [];
  }

  const allowedPages = visiblePageSlugs ? new Set<SettingsPageSlug>(visiblePageSlugs) : null;
  const terms = normalizedQuery.split(/\s+/).filter(Boolean);

  return SETTINGS_SEARCH_ITEMS.flatMap((item) => {
    if (allowedPages && !allowedPages.has(item.page)) {
      return [];
    }

    const pageMeta = getSettingsPageMeta(item.page);
    if (!pageMeta || (pageMeta.isAvailable && !pageMeta.isAvailable(runtimeCtx)) || (item.isAvailable && !item.isAvailable(runtimeCtx))) {
      return [];
    }

    const title = item.title;
    const description = item.description ?? null;
    const haystack = normalizeSearchText([
      title,
      description,
      getPageTitle(item.page),
      ...(item.keywords ?? []),
    ].filter(Boolean).join(' '));

    if (!terms.every((term) => haystack.includes(term))) {
      return [];
    }

    return [{
      ...item,
      title,
      description,
      pageTitle: getPageTitle(item.page),
    }];
  });
}
