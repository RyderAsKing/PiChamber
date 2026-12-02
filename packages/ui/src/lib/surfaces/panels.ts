import type { IconName } from '@/components/icon/icons';
import { iconSpriteData } from '@/components/icon/sprite';
import type { ExtensionPanel } from '@/lib/pi/extension-blocks';

/**
 * Panels on the context rail that are not built-in surfaces: live panels a
 * session's extensions declare with `pichamber.panel` (`ext:<id>`) and the
 * panels native plugins ship (`plugin:<pluginId>/<id>`, Sub-agents' Agents).
 * All open in one tab mode, `extension-panel`, with the rail id as the tab's
 * `targetPath`. Pure: the rail and the digit shortcut both build their list
 * here, so a digit opens what the rail shows.
 */

export const EXTENSION_PANEL_MODE = 'extension-panel' as const;

/** Extension items the rail shows; the rest are listed in the Extensions panel. */
export const MAX_EXTENSION_RAIL_ITEMS = 4;

export type RailPanelId = `ext:${string}` | `plugin:${string}`;

type RailPanelRef =
  | { kind: 'extension'; panelId: string }
  | { kind: 'native'; pluginId: string; panelId: string };

export const extensionRailId = (panelId: string): RailPanelId => `ext:${panelId}`;
export const nativeRailId = (pluginId: string, panelId: string): RailPanelId => `plugin:${pluginId}/${panelId}`;

/** Which panel a rail id (a tab's `targetPath`) names, or null. */
export const parseRailPanelId = (railId: string | null | undefined): RailPanelRef | null => {
  if (!railId) return null;
  if (railId.startsWith('ext:')) {
    const panelId = railId.slice(4);
    return panelId ? { kind: 'extension', panelId } : null;
  }
  if (railId.startsWith('plugin:')) {
    const rest = railId.slice(7);
    const slash = rest.indexOf('/');
    if (slash <= 0 || slash === rest.length - 1) return null;
    return { kind: 'native', pluginId: rest.slice(0, slash), panelId: rest.slice(slash + 1) };
  }
  return null;
};

export const isRailPanelId = (value: string): value is RailPanelId => parseRailPanelId(value) !== null;

/** An extension's icon name when the sprite has it, else the puzzle mark. */
export const resolvePanelIcon = (name: string | undefined): IconName => (
  name && Object.hasOwn(iconSpriteData, name) ? name as IconName : 'puzzle'
);

/** One panel as the rail draws it. */
export interface RailPanelEntry {
  railId: RailPanelId;
  label: string;
  icon: IconName;
  description: string;
  /** The panel's own short status (`badge`), drawn beside its title. */
  badge?: string;
  /** The panel's count, drawn as the rail badge. */
  count?: number;
  attention?: 'warning' | 'error';
  native: boolean;
  /**
   * The session does not run it: an open tab keeps it on the rail, or it is
   * hidden. Its action is Close (or Show on rail), never Hide, since hiding
   * it would only close the tab and leave nothing to bring back here.
   */
  absent?: true;
}

/** A native plugin panel with its availability already worked out for the session. */
export interface NativeRailPanel {
  railId: RailPanelId;
  label: string;
  icon: IconName;
  description: string;
  /** The session has content for it (Agents: a sub-agent call). */
  available: boolean;
}

interface BuildRailPanelsOptions {
  native: readonly NativeRailPanel[];
  /** The session's live panels, in the order the daemon reported them. */
  live: readonly ExtensionPanel[];
  railOrder: readonly string[];
  hidden: readonly string[];
  /**
   * The panel the context panel shows right now (its active tab, panel
   * open), which keeps its rail item even when hidden or absent. Other tabs
   * pin nothing: tabs are kept per folder, so a panel opened in one session
   * would otherwise follow you into every other session of the folder.
   */
  showing: { railId: string; label: string | null } | null;
}

export interface RailPanels {
  /** On the rail: native panels and at most MAX_EXTENSION_RAIL_ITEMS extension panels, in rail order. */
  rail: RailPanelEntry[];
  /** Hidden (native or extension) or over the limit: listed in the Extensions panel only. */
  overflow: RailPanelEntry[];
  /**
   * Hidden panels this session does not run, listed in the Extensions panel
   * so Show on rail is reachable from any session. Unlike `overflow`, they
   * do not put the Extensions item on the rail.
   */
  hiddenElsewhere: RailPanelEntry[];
}

const orderByRail = <T extends { railId: string }>(entries: T[], railOrder: readonly string[]): T[] => {
  const position = new Map<string, number>();
  railOrder.forEach((id, index) => {
    if (!position.has(id)) position.set(id, index);
  });
  // Stable: unplaced entries keep their own order after the placed ones.
  return entries
    .map((entry, index) => ({ entry, index, at: position.get(entry.railId) }))
    .sort((a, b) => {
      if (a.at !== undefined && b.at !== undefined) return a.at - b.at;
      if (a.at !== undefined) return -1;
      if (b.at !== undefined) return 1;
      return a.index - b.index;
    })
    .map(({ entry }) => entry);
};

export const buildRailPanels = ({ native, live, railOrder, hidden, showing }: BuildRailPanelsOptions): RailPanels => {
  const hiddenSet = new Set(hidden);
  const listed = new Set<string>();
  const nativeShown: RailPanelEntry[] = [];
  const nativeOverflow: RailPanelEntry[] = [];
  for (const panel of native) {
    const pinned = showing?.railId === panel.railId;
    if (!panel.available && !pinned) continue;
    listed.add(panel.railId);
    const entry: RailPanelEntry = {
      railId: panel.railId,
      label: panel.label,
      icon: panel.icon,
      description: panel.available ? panel.description : 'Not running in this session',
      native: true,
      ...(panel.available ? {} : { absent: true as const }),
    };
    // Native panels can be hidden too; they never count toward the limit.
    if (hiddenSet.has(panel.railId) && !pinned) nativeOverflow.push(entry);
    else nativeShown.push(entry);
  }

  const extensionEntries: RailPanelEntry[] = live.map((panel) => ({
    railId: extensionRailId(panel.id),
    label: panel.title,
    icon: resolvePanelIcon(panel.icon),
    description: panel.badge ?? 'Extension panel',
    ...(panel.badge ? { badge: panel.badge } : {}),
    ...(panel.count !== undefined ? { count: panel.count } : {}),
    ...(panel.attention ? { attention: panel.attention } : {}),
    native: false,
  }));
  // The panel showing now stays on the rail even when this session does not
  // have it (removed, or opened in another session of the folder).
  const liveIds = new Set(extensionEntries.map((entry) => entry.railId));
  const showingRef = parseRailPanelId(showing?.railId);
  if (showing && showingRef?.kind === 'extension' && !liveIds.has(showing.railId as RailPanelId)) {
    extensionEntries.push({
      railId: showing.railId as RailPanelId,
      label: showing.label ?? showingRef.panelId,
      icon: 'puzzle',
      description: 'Not running in this session',
      native: false,
      absent: true,
    });
  }
  for (const entry of extensionEntries) listed.add(entry.railId);

  const ordered = orderByRail(extensionEntries, railOrder);
  const shown: RailPanelEntry[] = [];
  const overflow: RailPanelEntry[] = [...nativeOverflow];
  for (const entry of ordered) {
    // The panel showing now keeps its item even when hidden or over the
    // limit, so the open panel always has a rail item.
    const pinned = showing?.railId === entry.railId;
    if (!pinned && (hiddenSet.has(entry.railId) || shown.length >= MAX_EXTENSION_RAIL_ITEMS)) {
      overflow.push(entry);
    } else {
      shown.push(entry);
    }
  }

  const nativeById = new Map(native.map((panel) => [panel.railId as string, panel]));
  const hiddenElsewhere: RailPanelEntry[] = [];
  for (const railId of hiddenSet) {
    const ref = parseRailPanelId(railId);
    if (!ref || listed.has(railId)) continue;
    const nativePanel = nativeById.get(railId);
    // A native panel no installed plugin ships has nothing to bring back.
    if (ref.kind === 'native' && !nativePanel) continue;
    hiddenElsewhere.push({
      railId: railId as RailPanelId,
      label: nativePanel?.label ?? ref.panelId,
      icon: nativePanel?.icon ?? 'puzzle',
      description: 'Not running in this session',
      native: ref.kind === 'native',
      absent: true,
    });
  }

  // Native and extension panels share one order, so either can be dragged above the other.
  return { rail: orderByRail([...nativeShown, ...shown], railOrder), overflow, hiddenElsewhere };
};

/**
 * A rail order after dragging `activeId` onto `overId` within one group (the
 * built-ins, or the panels). The group's ids fill the slots the group already
 * held in the saved order, so every other id, an absent panel included,
 * keeps its exact place; group ids the order did not have yet go last.
 */
export const reorderRailGroup = (
  railOrder: readonly string[],
  groupIds: readonly string[],
  activeId: string,
  overId: string,
): string[] | null => {
  const from = groupIds.indexOf(activeId);
  const to = groupIds.indexOf(overId);
  if (from === -1 || to === -1 || from === to) return null;
  const moved = [...groupIds];
  moved.splice(to, 0, ...moved.splice(from, 1));
  const group = new Set(groupIds);
  let next = 0;
  const placed = railOrder.map((id) => (group.has(id) ? moved[next++] : id));
  return [...placed, ...moved.slice(next)];
};
