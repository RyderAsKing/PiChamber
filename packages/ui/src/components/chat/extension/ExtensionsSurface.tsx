import * as React from 'react';

import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { showingRailPanel, useRailPanels } from '@/components/extensions/railPanels';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import type { RailPanelEntry } from '@/lib/surfaces/panels';
import { normalizeContextPanelDirectoryKey, useUIStore } from '@/stores/useUIStore';
import { AnsiText } from '@/components/chat/AnsiText';
import { useExtensionTextClass } from '@/components/chat/extension/custom/extensionPalette';
import { Icon } from '@/components/icon/Icon';
import { cn } from '@/lib/utils';

const humanizeKey = (key: string): string => {
  const words = key.replace(/[-_]+/g, ' ').trim();
  if (!words) return key;
  return words.replace(/\b\w/g, (char) => char.toUpperCase());
};

export interface ExtensionsSurfaceProps {
  sessionId?: string | null;
  className?: string;
}

export const ExtensionsSurface: React.FC<ExtensionsSurfaceProps> = ({ sessionId, className }) => {
  const selectedSessionId = usePiSessionSnapshot((state) => state.selectedSessionId);
  const activeSessionId = sessionId ?? selectedSessionId;

  // Pi-native `ctx.ui.setWidget` content only. Statuses belong to the composer
  // strip; PiChamber-only panels/apps are intentionally not rendered here yet.
  // The reducer replaces the widget map copy-on-write, so reference equality
  // is exact and stays cheap while unrelated session state streams.
  const widgetMap = usePiSessionSnapshot(
    (state) => (activeSessionId ? state.reducer.bySession.get(activeSessionId)?.extensionWidgets : undefined),
    (a, b) => a === b,
    activeSessionId ? `session:${activeSessionId}` : 'chrome',
  );
  const widgets = React.useMemo(() => [...(widgetMap?.entries() ?? [])], [widgetMap]);
  const textClass = useExtensionTextClass(widgets.length > 0);

  const [collapsedWidgets, setCollapsedWidgets] = React.useState<Record<string, boolean>>({});

  // Every panel of the session: those on the rail, and those hidden or over
  // the rail's limit, which can only be reached from here.
  const directory = useEffectiveDirectory();
  const directoryKey = directory ? normalizeContextPanelDirectoryKey(directory) : '';
  const panelState = useUIStore((state) => (directoryKey ? state.contextPanelByDirectory[directoryKey] : undefined));
  const railOrder = useUIStore((state) => state.contextRailOrder);
  const hidden = useUIStore((state) => state.contextRailHidden);
  const railPanels = useRailPanels(activeSessionId, railOrder, hidden, showingRailPanel(panelState));
  // Native panels (Agents) are listed too, and so is every hidden panel this
  // session does not run: whatever was hidden comes back from here.
  const panels = React.useMemo(
    () => [...railPanels.rail, ...railPanels.overflow, ...railPanels.hiddenElsewhere],
    [railPanels],
  );

  const toggleWidget = React.useCallback((key: string) => {
    setCollapsedWidgets((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  if (widgets.length === 0 && panels.length === 0) {
    return (
      <div
        className={cn('flex h-full flex-col items-center justify-center gap-1.5 p-6 text-center', className)}
        data-testid="extensions-surface-empty"
      >
        <Icon name="plug-2" aria-hidden="true" className="size-6 text-subtle-foreground" />
        <p className="typography-ui-label font-medium text-foreground">Nothing from extensions yet</p>
        <p className="max-w-60 text-pretty typography-micro text-muted-foreground">
          Panels from pichamber.panel and widgets from ctx.ui.setWidget show up here.
        </p>
      </div>
    );
  }

  return (
    <div
      className={cn('flex h-full min-h-0 flex-col overflow-y-auto', className)}
      data-testid="extensions-surface"
    >
      {panels.length > 0 ? (
        <SurfaceSection title="Panels" count={panels.length}>
          {panels.map((panel) => (
            <PanelRow
              key={panel.railId}
              panel={panel}
              hidden={hidden.includes(panel.railId)}
              onRail={railPanels.rail.some((entry) => entry.railId === panel.railId)}
              directoryKey={directoryKey}
            />
          ))}
        </SurfaceSection>
      ) : null}
      {widgets.length > 0 ? (
      <SurfaceSection title="Widgets" count={widgets.length}>
        {widgets.map(([key, widget]) => (
          <CollapsibleRow
            key={key}
            title={humanizeKey(key)}
            meta={widget.placement === 'belowEditor' ? 'below editor' : 'above editor'}
            collapsed={Boolean(collapsedWidgets[key])}
            onToggle={() => toggleWidget(key)}
            testId={`extension-widget-${key}`}
          >
            <div className={cn('max-h-64 overflow-auto rounded-md bg-muted/40 px-2 py-1.5 font-mono typography-micro leading-relaxed text-foreground', textClass)}>
              {widget.lines.map((line, index) => (
                <span key={index} className="block whitespace-pre-wrap">
                  <AnsiText text={line} />
                </span>
              ))}
            </div>
          </CollapsibleRow>
        ))}
      </SurfaceSection>
      ) : null}
    </div>
  );
};

/**
 * A panel: opens it; its trailing button hides it from the rail or brings it
 * back. A panel the session does not run has no Hide: on the rail it is only
 * an open tab, so its button closes that tab; hidden, it can still be shown.
 */
const PanelRow: React.FC<{ panel: RailPanelEntry; hidden: boolean; onRail: boolean; directoryKey: string }> = ({
  panel,
  hidden,
  onRail,
  directoryKey,
}) => {
  const openPanel = useUIStore((state) => state.openContextRailPanel);
  const closePanel = useUIStore((state) => state.closeContextRailPanel);
  const setHidden = useUIStore((state) => state.setContextRailPanelHidden);
  // Hidden and not running here: there is nothing to open.
  const canOpen = Boolean(directoryKey) && !(panel.absent && !onRail);
  const status = hidden ? 'Hidden' : panel.absent ? 'Not running' : onRail ? '' : 'Rail is full';
  const content = (
    <>
      <Icon name={panel.icon} aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 shrink-0 truncate typography-ui-label text-foreground">{panel.label}</span>
      {panel.badge ? <span className="min-w-0 truncate typography-micro text-muted-foreground">{panel.badge}</span> : null}
      {panel.attention ? (
        <span
          aria-label={panel.attention === 'error' ? 'Needs attention' : 'Warning'}
          className={cn('size-1.5 shrink-0 rounded-full', panel.attention === 'error' ? 'bg-[var(--status-error)]' : 'bg-[var(--status-warning)]')}
        />
      ) : null}
      <span className="ml-auto shrink-0 whitespace-nowrap typography-micro text-muted-foreground">{status}</span>
    </>
  );
  const rowClass = 'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left';
  return (
    <div className="group flex min-w-0 items-center gap-1 rounded-md hover:bg-interactive-hover" data-testid={`extension-panel-row-${panel.railId}`}>
      {canOpen ? (
        <button
          type="button"
          onClick={() => openPanel(directoryKey, panel.railId, panel.label, { toggle: false })}
          className={cn(rowClass, 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]')}
        >
          {content}
        </button>
      ) : (
        <div className={rowClass} title={panel.description}>{content}</div>
      )}
      <button
        type="button"
        onClick={() => {
          if (hidden) setHidden(panel.railId, false);
          else if (panel.absent) closePanel(directoryKey, panel.railId);
          else setHidden(panel.railId, true);
        }}
        className="shrink-0 rounded-md px-2 py-1 typography-micro text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]"
      >
        {hidden ? 'Show on rail' : panel.absent ? 'Close' : 'Hide from rail'}
      </button>
    </div>
  );
};

/** Flat labelled section, matching the GitHub list sections in the rail. */
const SurfaceSection: React.FC<{ title: string; count: number; children: React.ReactNode }> = ({
  title,
  count,
  children,
}) => (
  <section aria-label={title} className="border-t border-border/60 first:border-t-0">
    <p className="flex items-center gap-1.5 px-3 pb-0.5 pt-1.5 typography-micro font-medium text-muted-foreground">
      {title}
      <span className="tabular-nums text-subtle-foreground">{count}</span>
    </p>
    <div className="flex flex-col p-1 pt-0.5">{children}</div>
  </section>
);

/** Rail row with a chevron glyph column; the body indents under the title. */
const CollapsibleRow: React.FC<{
  title: string;
  meta?: string;
  collapsed: boolean;
  onToggle: () => void;
  testId: string;
  children: React.ReactNode;
}> = ({ title, meta, collapsed, onToggle, testId, children }) => (
  <div data-testid={testId}>
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-interactive-hover"
    >
      <span className="inline-flex w-4 shrink-0 items-center justify-center">
        <Icon
          name={collapsed ? 'arrow-right-s' : 'arrow-down-s'}
          aria-hidden="true"
          className="size-3.5 text-muted-foreground"
        />
      </span>
      <span className="min-w-0 flex-1 truncate typography-ui-label text-foreground" title={title}>
        {title}
      </span>
      {meta ? (
        <span className="shrink-0 whitespace-nowrap typography-micro text-muted-foreground">{meta}</span>
      ) : null}
    </button>
    {!collapsed && <div className="pb-2 pl-8 pr-2 pt-0.5">{children}</div>}
  </div>
);
