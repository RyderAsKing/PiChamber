import React from 'react';
import { DndContext, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { showingRailPanel, useRailPanels } from '@/components/extensions/railPanels';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { ContextGauge, ContextUsageDetails } from '@/components/ui/ContextUsageDisplay';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useContextUsage } from '@/hooks/useContextUsage';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { getEffectiveShortcutPrefix, isShortcutPrefixHeld } from '@/lib/shortcuts';
import { isRailPanelId, reorderRailGroup } from '@/lib/surfaces/panels';
import { getContextRailItems, getGitRailPresentation, sortContextSurfaces, toGitHubRailScopeState } from '@/lib/surfaces/registry';
import { cn } from '@/lib/utils';
import { useGitHubScopeStore } from '@/stores/useGitHubScopeStore';
import { useGitStatus, useGitStore, useIsGitRepo } from '@/stores/useGitStore';
import { normalizeContextPanelDirectoryKey, useUIStore } from '@/stores/useUIStore';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { useSessionUIStore } from '@/sync/session-ui-store';

const NUMBERS_DELAY_MS = 500;

const DOT_CLASS = {
  info: 'bg-[var(--status-info)]',
  warning: 'bg-[var(--status-warning)]',
  error: 'bg-[var(--status-error)]',
};

const badgeClass = 'absolute flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.625rem] leading-none';

/**
 * Whether to number the rail's buttons: true once the panel shortcut's
 * modifiers have been held for a moment, until they are released or a digit
 * is pressed with them.
 */
const useRailNumbers = (): boolean => {
  const prefix = useUIStore((state) => getEffectiveShortcutPrefix('switch_context_surface', state.shortcutOverrides));
  const [shown, setShown] = React.useState(false);
  React.useEffect(() => {
    const held = new Set<string>();
    let timer: number | undefined;
    let used = false;
    const hide = () => {
      window.clearTimeout(timer);
      timer = undefined;
      setShown(false);
    };
    const onKey = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if (event.type === 'keydown') held.add(key);
      else held.delete(key);
      const armed = isShortcutPrefixHeld(prefix, held);
      used = armed && (used || (event.type === 'keydown' && /^\d$/.test(key)));
      if (!armed || used) hide();
      else timer ??= window.setTimeout(() => setShown(true), NUMBERS_DELAY_MS);
    };
    const onBlur = () => {
      held.clear();
      used = false;
      hide();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKey, true);
      window.removeEventListener('blur', onBlur);
      hide();
    };
  }, [prefix]);
  return shown;
};

const RailButton: React.FC<{
  id: string;
  icon: IconName;
  label: string;
  description: string;
  active: boolean;
  /** Its place on the rail while the shortcut's keys are held. */
  number: number | null;
  count?: number;
  /** What the count is of; the count alone when absent. */
  countLabel?: string;
  dot?: keyof typeof DOT_CLASS | null;
  /** Drawn in place of the icon, with its own tooltip. */
  gauge?: React.ReactNode;
  tooltip?: React.ReactNode;
  menu?: React.ReactNode;
  onSelect: () => void;
}> = ({ id, icon, label, description, active, number, count = 0, countLabel, dot, gauge, tooltip, menu, onSelect }) => {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  const button = (
    <Tooltip delayDuration={150}>
      <TooltipTrigger asChild>
        <button
          type="button"
          {...attributes}
          {...listeners}
          onClick={onSelect}
          aria-label={count > 0 ? `${label}, ${countLabel ?? count}` : label}
          aria-pressed={active}
          className={cn(
            'flex h-9 w-9 touch-none select-none items-center justify-center rounded-lg transition-colors',
            active
              ? 'selected-raised'
              : 'text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
          )}
        >
          {gauge ?? <Icon name={icon} className="size-[18px]" />}
          {number !== null ? (
            <span aria-hidden="true" className={cn(badgeClass, 'right-0 top-0 bg-surface-muted font-medium text-muted-foreground')}>
              {number % 10}
            </span>
          ) : dot ? (
            <span aria-hidden="true" className={cn('absolute right-1 top-1 h-1.5 w-1.5 rounded-full', DOT_CLASS[dot])} />
          ) : count > 0 ? (
            <span aria-hidden="true" className={cn(badgeClass, 'right-0 top-0 bg-sidebar bg-[linear-gradient(var(--status-info-background),var(--status-info-background))] font-semibold text-status-info')}>
              {count > 99 ? '99+' : count}
            </span>
          ) : null}
        </button>
      </TooltipTrigger>
      <TooltipContent side="left" sideOffset={8}>
        {tooltip ?? (
          <div className="flex flex-col gap-0.5">
            <span>{label}</span>
            <span className="typography-micro text-muted-foreground">{description}</span>
            {count > 0 && countLabel ? <span className="typography-micro text-muted-foreground">{countLabel}</span> : null}
          </div>
        )}
      </TooltipContent>
    </Tooltip>
  );
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn('relative', isDragging && 'z-10 opacity-70')}
    >
      {menu ? (
        <ContextMenu>
          <ContextMenuTrigger render={<div />}>{button}</ContextMenuTrigger>
          <ContextMenuContent className="min-w-[160px]">{menu}</ContextMenuContent>
        </ContextMenu>
      ) : button}
    </div>
  );
};

/** Text of the session's extension widgets, and whether it changed since the Extensions panel last showed it. */
const useUnseenWidgets = (sessionId: string | null, showing: boolean): { any: boolean; unseen: boolean } => {
  // The reducer replaces the map when a widget changes, so the reference is enough while a reply streams.
  const widgets = usePiSessionSnapshot(
    (state) => (sessionId ? state.reducer.bySession.get(sessionId)?.extensionWidgets : undefined),
    undefined,
    sessionId ? `session:${sessionId}` : 'chrome',
  );
  const text = React.useMemo(
    () => (widgets?.size ? [...widgets].map(([key, widget]) => `${key}:${widget.lines.join('\n')}`).join(';') : ''),
    [widgets],
  );
  const seen = React.useRef<Record<string, string>>({});
  React.useEffect(() => {
    if (showing && sessionId) seen.current[sessionId] = text;
  }, [sessionId, showing, text]);
  return { any: text !== '', unseen: !showing && text !== '' && seen.current[sessionId ?? ''] !== text };
};

export const ContextPanelRail: React.FC = () => {
  const directory = normalizeContextPanelDirectoryKey(useEffectiveDirectory() ?? '');
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  const isDraft = useSessionUIStore((state) => Boolean(state.newSessionDraft?.open));
  const panelState = useUIStore((state) => state.contextPanelByDirectory[directory]);
  const railOrder = useUIStore((state) => state.contextRailOrder);
  const railHidden = useUIStore((state) => state.contextRailHidden);
  const { openContextSurface, openContextRailPanel, closeContextRailPanel, setContextRailPanelHidden, setContextRailOrder } = useUIStore.getState();

  const { git, github } = useRuntimeAPIs();
  const isGitRepo = useIsGitRepo(directory || null);
  const changedFiles = useGitStatus(directory || null)?.files.length ?? 0;
  const githubScope = useGitHubScopeStore((state) => state.entriesByDirectory[directory]);
  React.useEffect(() => {
    if (!directory) return;
    void useGitStore.getState().ensureStatus(directory, git);
    if (github) void useGitHubScopeStore.getState().ensureScope(directory, github);
  }, [directory, git, github]);

  const showNumbers = useRailNumbers();
  const usage = useContextUsage(isDraft ? null : sessionId);
  const percentage = usage?.percentage ?? null;
  const activeTab = panelState?.isOpen ? panelState.tabs.find((tab) => tab.id === panelState.activeTabId) : undefined;
  const widgets = useUnseenWidgets(sessionId, activeTab?.mode === 'extensions');
  // Panels that are hidden or over the limit are listed in Extensions, which carries their dot.
  const { rail, overflow } = useRailPanels(sessionId, railOrder, railHidden, showingRailPanel(panelState));
  const overflowDot = (['error', 'warning'] as const).find((tone) => overflow.some((panel) => panel.attention === tone));
  const items = getContextRailItems({
    railOrder,
    tabs: panelState?.tabs ?? [],
    githubScope: toGitHubRailScopeState(githubScope),
    hasExtensionContent: widgets.any || overflow.length > 0,
    panels: rail,
  });

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
  );
  // Built-ins and panels each sort among themselves. Ids that are not on the
  // rail now keep their place, so a panel comes back where it was.
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    const [from, to] = [String(active.id), String(over?.id ?? '')];
    if (!to || isRailPanelId(from) !== isRailPanelId(to)) return;
    const order = useUIStore.getState().contextRailOrder;
    const group: string[] = (isRailPanelId(from) ? rail.map((panel) => panel.railId) : sortContextSurfaces(order).map((surface) => surface.id));
    const next = reorderRailGroup(order, group, from, to);
    if (next) setContextRailOrder(next);
  };

  if (!directory) return null;

  const buttons = items.map((item, index) => {
    const number = showNumbers ? index + 1 : null;
    if (item.kind === 'panel') {
      const { panel } = item;
      return (
        <RailButton
          key={panel.railId}
          id={panel.railId}
          icon={panel.icon}
          label={panel.label}
          description={panel.description}
          active={activeTab?.mode === 'extension-panel' && activeTab.targetPath === panel.railId}
          number={number}
          dot={panel.attention}
          count={panel.count}
          onSelect={() => openContextRailPanel(directory, panel.railId, panel.label)}
          // One this session does not run is here only for its open tab, so it
          // is closed: hidden, it would leave no row to bring it back from.
          menu={panel.absent ? (
            <ContextMenuItem onClick={() => closeContextRailPanel(directory, panel.railId)}>
              <Icon name="close" className="mr-2 h-3.5 w-3.5" />
              Close
            </ContextMenuItem>
          ) : (
            <ContextMenuItem onClick={() => setContextRailPanelHidden(panel.railId, true)}>
              <Icon name="eye-off" className="mr-2 h-3.5 w-3.5" />
              Hide from rail
            </ContextMenuItem>
          )}
        />
      );
    }
    const surface = item.id === 'git' ? { ...item.surface, ...getGitRailPresentation(isGitRepo) } : item.surface;
    return (
      <RailButton
        key={surface.id}
        id={surface.id}
        icon={surface.icon}
        label={surface.label}
        description={surface.description}
        active={activeTab?.mode === surface.mode}
        number={number}
        onSelect={() => openContextSurface(directory, surface.mode)}
        {...(surface.id === 'git' && isGitRepo ? { count: changedFiles, countLabel: `${changedFiles} changed ${changedFiles === 1 ? 'file' : 'files'}` } : {})}
        {...(surface.id === 'extensions' ? { dot: overflowDot ?? (widgets.unseen ? 'info' : null) } : {})}
        // An empty ring looks stalled, so the plain icon stays until there are numbers.
        {...(surface.id === 'context' && usage && percentage !== null ? {
          gauge: <ContextGauge percentage={percentage} />,
          tooltip: <ContextUsageDetails usage={{ ...usage, percentage }} className="w-48 py-1" />,
        } : {})}
      />
    );
  });
  const surfaceCount = items.length - rail.length;

  return (
    <nav aria-label="Panel surfaces" className="flex h-full w-11 flex-shrink-0 flex-col items-center gap-1 pb-1 pt-0.5">
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={items.slice(0, surfaceCount).map((item) => item.id)} strategy={verticalListSortingStrategy}>
          {buttons.slice(0, surfaceCount)}
        </SortableContext>
        {rail.length > 0 ? <div aria-hidden="true" className="my-1 h-px w-5 shrink-0 bg-border/70" /> : null}
        <SortableContext items={rail.map((panel) => panel.railId)} strategy={verticalListSortingStrategy}>
          {buttons.slice(surfaceCount)}
        </SortableContext>
      </DndContext>
    </nav>
  );
};
