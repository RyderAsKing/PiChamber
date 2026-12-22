import { normalizeDirectoryPathKey } from '@/lib/directoryPathKey';

import { createBrowserPages, sanitizeBrowserPages, type BrowserPages } from './browserPages';

export type MainTab = 'chat' | 'git' | 'diff' | 'terminal' | 'files' | 'context' | 'diagram';
export type PendingDiffScope = 'all' | 'working' | 'staged' | 'turn' | 'branch';
// `extension-panel` tabs show one rail panel (an extension's, or a native
// plugin's); their `targetPath` is the rail id (`ext:<id>`, `plugin:<id>/<id>`).
const CONTEXT_PANEL_MODES = [
  'git',
  'file',
  'diff',
  'context',
  'terminal',
  'browser',
  'preview',
  'pull-requests',
  'issues',
  'extensions',
  'extension-panel',
] as const;
export type ContextPanelMode = (typeof CONTEXT_PANEL_MODES)[number];

/** Where the Sub-agents plugin's Agents panel lived before panels were generic. */
export const LEGACY_AGENTS_MODE = 'agents';
export const AGENTS_PANEL_RAIL_ID = 'plugin:subagents/agents';
// Where a PiChamber browser page runs: in the server's Chrome, streamed to
// the device, or on the device itself (a webview or iframe).
export type BrowserRoute = 'server' | 'device';

export interface ContextPanelTab {
  id: string;
  mode: ContextPanelMode;
  targetPath: string | null;
  dedupeKey: string;
  label: string | null;
  stagedDiff: boolean;
  diffScope: PendingDiffScope | null;
  // Browser tabs only: the pages in the browser's tab strip. Browser tabs
  // keep `targetPath` null; each page has its own address and route.
  browser: BrowserPages | null;
  touchedAt: number;
}

export interface ContextPanelTabDescriptor {
  mode: ContextPanelMode;
  targetPath?: string | null;
  dedupeKey?: string | null;
  label?: string | null;
  stagedDiff?: boolean;
  diffScope?: PendingDiffScope | null;
  // Browser tabs only: the first page's route; `targetPath` is its address.
  browserRoute?: BrowserRoute | null;
}

export interface ContextPanelDirectoryState {
  isOpen: boolean;
  expanded: boolean;
  tabs: ContextPanelTab[];
  activeTabId: string | null;
  // Manual panel width (px) shared by every surface. Missing values fall back
  // to CONTEXT_SURFACE_DEFAULT_WIDTH_FRACTION.
  width?: number;
  touchedAt: number;
}

const CONTEXT_PANEL_MIN_WIDTH = 380;
const CONTEXT_PANEL_MAX_WIDTH = 1400;
const CONTEXT_PANEL_MAX_TABS = 12;
const CONTEXT_PANEL_MAX_ROOTS = 20;
const CONTEXT_PANEL_MAX_LABEL_LENGTH = 120;

// Shared with rail/panel consumers so contextPanelByDirectory lookups agree on keys.
export const normalizeContextPanelDirectoryKey = normalizeDirectoryPathKey;

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object';

export const clampContextPanelWidth = (width: number): number => (Number.isFinite(width)
  ? Math.min(CONTEXT_PANEL_MAX_WIDTH, Math.max(CONTEXT_PANEL_MIN_WIDTH, Math.round(width)))
  : CONTEXT_PANEL_MIN_WIDTH);

/** Widths saved per surface (`widthByMode`) collapse to the first one found. */
export const resolveSharedContextPanelWidth = (candidate: {
  width?: unknown;
  widthByMode?: unknown;
}): number | undefined => {
  const byMode = isRecord(candidate.widthByMode) ? candidate.widthByMode : {};
  const width = [candidate.width, ...CONTEXT_PANEL_MODES.map((mode) => byMode[mode]), ...Object.values(byMode)].find(isNumber);
  return width === undefined ? undefined : clampContextPanelWidth(width);
};

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export const normalizeContextTargetPath = (value: unknown): string | null =>
  trimmed(value).replace(/\\/g, '/') || null;

export const normalizeContextTabLabel = (value: unknown): string | null =>
  trimmed(value).slice(0, CONTEXT_PANEL_MAX_LABEL_LENGTH) || null;

export const normalizeBrowserRoute = (value: unknown): BrowserRoute | null => {
  return value === 'server' || value === 'device' ? value : null;
};

export const normalizePendingDiffScope = (value: unknown): PendingDiffScope | null => {
  return value === 'all' || value === 'working' || value === 'staged' || value === 'turn' || value === 'branch'
    ? value
    : null;
};

const resolveDedupeKey = (mode: ContextPanelMode, targetPath: string | null, dedupeKey: unknown): string => {
  if (mode === 'diff') return mode;
  // One Browser tab per project, however it was opened (the rail or a link).
  if (mode === 'browser') return BROWSER_TAB_DEDUPE_KEY;
  const hasTabPerTarget = mode === 'file' || mode === 'preview' || mode === 'extension-panel';
  return trimmed(dedupeKey) || (hasTabPerTarget && targetPath) || mode;
};

export const buildContextPanelTabID = (mode: ContextPanelMode, dedupeKey: string): string => {
  return dedupeKey === mode ? mode : `${mode}:${dedupeKey}`;
};

// The PiChamber browser is one panel tab per project; its pages are tabs
// inside it.
export const BROWSER_TAB_DEDUPE_KEY = 'desktop-browser';
export const BROWSER_TAB_ID = `browser:${BROWSER_TAB_DEDUPE_KEY}`;

/** Applies `update` to the Browser tab's pages; unchanged when there is none. */
export const updateBrowserTabPages = (
  current: ContextPanelDirectoryState,
  update: (pages: BrowserPages) => BrowserPages,
): ContextPanelDirectoryState => {
  let changed = false;
  const tabs = current.tabs.map((tab) => {
    if (tab.id !== BROWSER_TAB_ID || !tab.browser) return tab;
    const next = update(tab.browser);
    if (next === tab.browser) return tab;
    changed = true;
    return { ...tab, browser: { pages: next.pages, activePageId: next.activePageId } };
  });
  return changed ? { ...current, tabs } : current;
};

export const createContextPanelTab = (descriptor: ContextPanelTabDescriptor): ContextPanelTab => {
  const { mode } = descriptor;
  const targetPath = normalizeContextTargetPath(descriptor.targetPath);
  const dedupeKey = resolveDedupeKey(mode, targetPath, descriptor.dedupeKey);
  const isBrowser = mode === 'browser';
  const stagedDiff = descriptor.stagedDiff === true;
  return {
    id: buildContextPanelTabID(mode, dedupeKey),
    mode,
    targetPath: isBrowser ? null : targetPath,
    dedupeKey,
    label: normalizeContextTabLabel(descriptor.label),
    stagedDiff,
    diffScope: normalizePendingDiffScope(descriptor.diffScope) ?? (stagedDiff ? 'staged' : 'working'),
    browser: isBrowser
      ? createBrowserPages({ url: targetPath, route: normalizeBrowserRoute(descriptor.browserRoute) })
      : null,
    touchedAt: Date.now(),
  };
};

const clampContextPanelTabs = (tabs: ContextPanelTab[], activeTabId: string | null): ContextPanelTab[] => {
  const removable = tabs.filter((tab) => tab.id !== activeTabId).sort((a, b) => a.touchedAt - b.touchedAt);
  const removed = new Set(removable.slice(0, Math.max(0, tabs.length - CONTEXT_PANEL_MAX_TABS)));
  return tabs.filter((tab) => !removed.has(tab));
};

export const sanitizeContextPanelTabs = (tabs: unknown): ContextPanelTab[] => {
  const byId = new Map<string, ContextPanelTab>();
  for (const entry of Array.isArray(tabs) ? tabs : []) {
    if (!isRecord(entry)) continue;
    // Agents tabs saved before panels were generic open the same panel.
    const candidate = entry.mode === LEGACY_AGENTS_MODE
      ? { ...entry, mode: 'extension-panel', targetPath: AGENTS_PANEL_RAIL_ID, dedupeKey: null }
      : entry;
    const mode = CONTEXT_PANEL_MODES.find((known) => known === candidate.mode);
    const targetPath = normalizeContextTargetPath(candidate.targetPath);
    // A panel tab without its rail id has nothing to show.
    if (!mode || (mode === 'extension-panel' && !targetPath)) continue;

    const tab = createContextPanelTab({ ...candidate, mode } as ContextPanelTabDescriptor);
    if (byId.has(tab.id)) continue;
    if (isNumber(candidate.touchedAt)) tab.touchedAt = candidate.touchedAt;
    if (mode === 'browser') {
      // A browser tab saved before pages existed kept its address and route on
      // the tab itself; they become its first page. That page keeps the tab's
      // own id of then, which also keys it on the server.
      tab.browser = sanitizeBrowserPages(candidate.browser, {
        tabId: buildContextPanelTabID('browser', trimmed(candidate.dedupeKey) || 'browser'),
        url: targetPath,
        route: normalizeBrowserRoute(candidate.browserRoute),
      });
    }
    byId.set(tab.id, tab);
  }
  return [...byId.values()];
};

const resolveActiveTabId = (tabs: ContextPanelTab[], activeTabId: string | null): string | null =>
  (tabs.find((tab) => tab.id === activeTabId) ?? tabs.at(-1))?.id ?? null;

/** The tab used last; tabs opened in the same millisecond resolve to the later one. */
export const mostRecentContextPanelTab = (tabs: ContextPanelTab[]): ContextPanelTab | undefined =>
  tabs.length > 0 ? tabs.reduce((best, tab) => (tab.touchedAt >= best.touchedAt ? tab : best)) : undefined;

export const touchContextPanelState = (prev?: ContextPanelDirectoryState): ContextPanelDirectoryState => {
  const tabs = sanitizeContextPanelTabs(prev?.tabs);
  return {
    isOpen: false,
    expanded: false,
    ...prev,
    tabs,
    activeTabId: resolveActiveTabId(tabs, prev?.activeTabId ?? null),
    touchedAt: Date.now(),
  };
};

export const upsertContextPanelTab = (
  current: ContextPanelDirectoryState,
  descriptor: ContextPanelTabDescriptor,
): ContextPanelDirectoryState => {
  const nextTab = createContextPanelTab(descriptor);
  // A real file tab replaces the empty editor placeholder ('file' with no
  // target) that the rail can open before any file is picked.
  const baseTabs =
    nextTab.mode === 'file' && nextTab.targetPath
      ? current.tabs.filter((tab) => !(tab.mode === 'file' && !tab.targetPath))
      : current.tabs;
  const existing = baseTabs.find((tab) => tab.id === nextTab.id);
  const merged = {
    ...nextTab,
    targetPath: nextTab.targetPath || (existing?.targetPath ?? null),
    // Reopening the browser keeps its pages; callers change them through the
    // page actions.
    browser: existing?.browser ?? nextTab.browser,
  };
  const tabs = existing ? baseTabs.map((tab) => (tab === existing ? merged : tab)) : [...baseTabs, merged];

  return {
    ...current,
    isOpen: true,
    tabs: clampContextPanelTabs(tabs, nextTab.id),
    activeTabId: nextTab.id,
    touchedAt: Date.now(),
  };
};

export const closeContextPanelTab = (
  current: ContextPanelDirectoryState,
  tabID: string,
): ContextPanelDirectoryState => {
  const closedTab = current.tabs.find((tab) => tab.id === tabID);
  const tabs = current.tabs.filter((tab) => tab.id !== tabID);
  // Closing the active tab stays inside the active surface: activate the most
  // recent remaining tab of the same mode, and when it was the last one just
  // close the panel instead of jumping to another surface.
  const activeTabId = current.activeTabId === tabID
    ? mostRecentContextPanelTab(tabs.filter((tab) => tab.mode === closedTab?.mode))?.id
    : current.activeTabId;
  return {
    ...current,
    tabs,
    activeTabId: resolveActiveTabId(tabs, activeTabId ?? null),
    isOpen: current.isOpen && tabs.length > 0 && activeTabId !== undefined,
    touchedAt: Date.now(),
  };
};

export const reorderContextPanelTabs = (
  current: ContextPanelDirectoryState,
  activeTabID: string,
  overTabID: string,
): ContextPanelDirectoryState => {
  const moved = current.tabs.find((tab) => tab.id === activeTabID);
  const toIndex = current.tabs.findIndex((tab) => tab.id === overTabID);
  if (!moved || toIndex === -1 || activeTabID === overTabID) return current;
  const tabs = current.tabs.filter((tab) => tab !== moved);
  tabs.splice(toIndex, 0, moved);
  return { ...current, tabs, touchedAt: Date.now() };
};

export const collapseDiffTabsToGit = (tabs: ContextPanelTab[]): ContextPanelTab[] => {
  const isGit = (tab: ContextPanelTab) => tab.mode === 'diff' || tab.mode === 'git';
  const first = tabs.find(isGit);
  return tabs
    .filter((tab) => !isGit(tab) || tab === first)
    .map((tab) => (tab.mode === 'diff' ? createContextPanelTab({ mode: 'git' }) : tab));
};

export const sanitizeContextPanelByDirectory = (value: unknown): Record<string, ContextPanelDirectoryState> => {
  const next: Record<string, ContextPanelDirectoryState> = {};
  for (const [rawDirectory, candidate] of Object.entries(isRecord(value) ? value : {})) {
    const directory = normalizeDirectoryPathKey(rawDirectory);
    if (!directory || !isRecord(candidate)) continue;

    // The panel held a single surface, saved on the panel itself, before it had tabs.
    const { mode } = candidate;
    const singleSurface = mode === 'diff' || mode === 'file' || mode === 'context' ? [candidate] : [];
    const saved = sanitizeContextPanelTabs(candidate.tabs);
    const tabs = collapseDiffTabsToGit(saved.length > 0 ? saved : sanitizeContextPanelTabs(singleSurface));

    let activeTabId = typeof candidate.activeTabId === 'string' ? candidate.activeTabId : null;
    // An active Agents tab saved before panels were generic stays active
    // under the panel tab's id.
    if (activeTabId === LEGACY_AGENTS_MODE || activeTabId?.startsWith(`${LEGACY_AGENTS_MODE}:`)) {
      activeTabId = buildContextPanelTabID('extension-panel', AGENTS_PANEL_RAIL_ID);
    }
    activeTabId = resolveActiveTabId(tabs, activeTabId);
    const width = resolveSharedContextPanelWidth(candidate);

    next[directory] = {
      isOpen: candidate.isOpen === true,
      expanded: candidate.expanded === true,
      tabs: clampContextPanelTabs(tabs, activeTabId),
      activeTabId,
      ...(width !== undefined ? { width } : {}),
      touchedAt: isNumber(candidate.touchedAt) ? candidate.touchedAt : Date.now(),
    };
  }
  return next;
};

/** Keeps the folders used last. */
export const clampContextPanelRoots = (
  byDirectory: Record<string, ContextPanelDirectoryState>,
  maxRoots = CONTEXT_PANEL_MAX_ROOTS,
): Record<string, ContextPanelDirectoryState> => {
  const entries = Object.entries(byDirectory);
  if (entries.length <= maxRoots) return byDirectory;
  return Object.fromEntries(entries.sort(([, a], [, b]) => b.touchedAt - a.touchedAt).slice(0, maxRoots));
};
