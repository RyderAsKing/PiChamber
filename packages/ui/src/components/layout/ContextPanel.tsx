import React from 'react';
import { ExtensionsSurface } from '@/components/chat/extension/ExtensionsSurface';
import { RailPanelTab, RailPanelTabIcon, RailPanelTabTitle } from '@/components/extensions/RailPanelTab';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { Button } from '@/components/ui/button';
import { SortableTabsStrip } from '@/components/ui/sortable-tabs-strip';
import { TerminalView } from '@/components/views/TerminalView';
import { getDisplayPath, getFileName } from '@/components/views/files/filesViewModel';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { FilesView, GitView, IssuesSurface, PullRequestsSurface } from '@/lib/lazyViews';
import { CONTEXT_SURFACE_DEFAULT_WIDTH_FRACTION, CONTEXT_SURFACES, getGitRailPresentation } from '@/lib/surfaces/registry';
import { isIMECompositionEvent } from '@/lib/ime';
import { keepsEscape } from '@/lib/terminalFocus';
import { cn } from '@/lib/utils';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useIsGitRepo } from '@/stores/useGitStore';
import { clampContextPanelWidth, type ContextPanelTab } from '@/stores/ui/contextPanel';
import { normalizeContextPanelDirectoryKey, useUIStore } from '@/stores/useUIStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { ContextPanelBrowserPane } from './context-panel/BrowserPane';
import { EditorTreeColumn } from './context-panel/EditorTreeColumn';
import { FilesEmptyState } from './context-panel/FilesEmptyState';
import { PreviewPane } from './context-panel/PreviewPane';
import { useEditorTree } from './context-panel/useEditorTree';
import { ContextPanelContent } from './ContextSidebarTab';
import { ResizeHandle } from './ResizeHandle';

/** How often the panel catches up with its edge while that is dragged. */
const RESIZE_FOLLOW_INTERVAL_MS = 100;
const MAX_TAB_LABEL_CHARS = 24;

const tabLabel = (tab: ContextPanelTab): string => {
  if (tab.label) return tab.label;
  if (tab.mode === 'file') return tab.targetPath ? getFileName(tab.targetPath) : 'Files';
  try {
    return new URL(tab.targetPath ?? '').host || 'Preview';
  } catch {
    return 'Preview';
  }
};

const HeaderButton: React.FC<{ icon: IconName; label: string; title?: string; pressed?: boolean; onClick: () => void }> = ({
  icon, label, title = label, pressed, onClick,
}) => (
  <Button
    type="button"
    variant="ghost"
    size="sm"
    onClick={onClick}
    className={cn('h-8 w-8 p-0', pressed && 'bg-interactive-selection text-foreground')}
    title={title}
    aria-label={label}
    aria-pressed={pressed}
  >
    <Icon name={icon} className="size-4" />
  </Button>
);

/** Leads from the Git panel back to the file whose Changes button opened it. */
const GitReturnBar: React.FC<{ file: ContextPanelTab; onBack: () => void }> = ({ file, onBack }) => {
  const showsOneFile = useUIStore((state) => Boolean(state.gitReturnToFile?.focusPath));
  const showAll = useUIStore((state) => state.showAllGitChanges);
  return (
    <div className="flex h-9 shrink-0 items-center border-b border-border/60 pl-1.5 pr-1">
      <Button variant="ghost" size="xs" onClick={onBack} className="min-w-0 text-muted-foreground hover:text-foreground">
        <Icon name="arrow-left" className="size-3.5 shrink-0" />
        <span className="truncate">{`Back to ${getFileName(file.targetPath ?? '')}`}</span>
      </Button>
      {showsOneFile ? (
        <Button variant="ghost" size="xs" onClick={showAll} className="ml-auto shrink-0 text-muted-foreground hover:text-foreground">
          Show all changes
        </Button>
      ) : null}
    </div>
  );
};

/** Where the chat would get less than this, the panel lies over it. */
const CHAT_MIN_WIDTH = 280;

/** The width of the area the panel shares with the chat, kept current. */
const useAreaWidth = (panelRef: React.RefObject<HTMLElement | null>): number | null => {
  const [areaWidth, setAreaWidth] = React.useState<number | null>(null);
  React.useLayoutEffect(() => {
    const area = panelRef.current?.parentElement;
    if (!area) return;
    const measure = () => setAreaWidth(area.clientWidth || null);
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    measure();
    return () => observer.disconnect();
  }, [panelRef]);
  return areaWidth;
};

/** The panel beside the chat. `ContextPanelRail` switches what it shows; its own tabs are open files and previews. */
export const ContextPanel: React.FC = () => {
  const directory = useEffectiveDirectory() ?? '';
  const directoryKey = normalizeContextPanelDirectoryKey(directory);
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  const isGitRepo = useIsGitRepo(directoryKey || null);
  const panel = useUIStore((state) => state.contextPanelByDirectory[directoryKey]);
  const gitReturn = useUIStore((state) => (state.gitReturnToFile?.directory === directoryKey ? state.gitReturnToFile : null));
  const {
    clearGitReturnToFile, closeContextPanel, closeContextPanelTab, openContextPreview, reorderContextPanelTabs,
    setActiveContextPanelTab, setContextPanelWidth, toggleContextPanelExpanded,
  } = useUIStore.getState();

  const tabs = panel?.tabs ?? [];
  const activeTab = tabs.find((tab) => tab.id === panel?.activeTabId) ?? tabs.at(-1) ?? null;
  const mode = activeTab?.mode;
  const isOpen = Boolean(panel?.isOpen && activeTab);

  const panelRef = React.useRef<HTMLElement | null>(null);
  const areaWidth = useAreaWidth(panelRef);
  const isCrowded = areaWidth !== null && areaWidth - clampContextPanelWidth(0) < CHAT_MIN_WIDTH;
  const isExpanded = Boolean(isOpen && (panel?.expanded || isCrowded));
  // A width the user set stays; the default follows the window.
  const fitWidth = (width: number) => Math.min(clampContextPanelWidth(width), areaWidth ?? Infinity);
  const dockedWidth = fitWidth(panel?.width ?? CONTEXT_SURFACE_DEFAULT_WIDTH_FRACTION * (areaWidth ?? window.innerWidth));
  const width = isExpanded ? areaWidth ?? window.innerWidth : dockedWidth;

  const [isResizing, setIsResizing] = React.useState(false);
  const follow = React.useRef<{ width: number; timer?: number }>({ width });
  const drawWidth = () => {
    window.clearTimeout(follow.current.timer);
    follow.current.timer = undefined;
    panelRef.current?.style.setProperty('--oc-context-panel-width', `${follow.current.width}px`);
  };
  React.useEffect(() => {
    const { current } = follow;
    return () => window.clearTimeout(current.timer);
  }, []);

  React.useEffect(() => {
    if (!isOpen) return;
    const frame = window.requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(frame);
  }, [isOpen]);

  const openFile = mode === 'file' ? activeTab?.targetPath ?? null : null;
  const hasOpenFile = tabs.some((tab) => tab.mode === 'file' && tab.targetPath);
  const tree = useEditorTree(openFile, hasOpenFile, width);
  React.useEffect(() => {
    if (openFile) useFilesViewTabsStore.getState().setSelectedPath(directoryKey, openFile, { allowOutsideRoot: true });
  }, [directoryKey, openFile]);

  const isGitShown = isOpen && mode === 'git';
  const returnFile = gitReturn && isGitShown ? tabs.find((tab) => tab.id === gitReturn.tabId && tab.targetPath) : undefined;
  const hasGitReturn = useUIStore((state) => state.gitReturnToFile !== null);
  React.useEffect(() => {
    if (hasGitReturn && !(gitReturn && isGitShown)) clearGitReturnToFile();
  }, [clearGitReturnToFile, gitReturn, hasGitReturn, isGitShown]);

  // The terminal, Git and GitHub views draw their own controls in this header.
  const [headerSlot, setHeaderSlot] = React.useState<HTMLDivElement | null>(null);

  const surface = CONTEXT_SURFACES.find((candidate) => candidate.mode === mode);
  const { icon, label } = mode === 'git' ? getGitRailPresentation(isGitRepo) : { icon: surface?.icon, label: surface?.label };
  let header: React.ReactNode;
  if (mode === 'file' || mode === 'preview') {
    header = (
      <SortableTabsStrip
        items={tabs.filter((tab) => tab.mode === mode).map((tab) => {
          const name = tabLabel(tab);
          const short = name.length > MAX_TAB_LABEL_CHARS ? `${name.slice(0, MAX_TAB_LABEL_CHARS - 3)}...` : name;
          return {
            id: tab.id,
            label: short,
            icon: mode === 'preview' ? <Icon name="global" className="h-3.5 w-3.5 text-[var(--status-info)]" />
              : tab.targetPath ? <FileTypeIcon filePath={tab.targetPath} className="h-3.5 w-3.5" /> : undefined,
            title: tab.targetPath ? `${name}: ${mode === 'file' ? getDisplayPath(directory, tab.targetPath) : tab.targetPath}` : name,
            closeLabel: `Close ${short} tab`,
          };
        })}
        activeId={activeTab?.id ?? null}
        onSelect={(id) => setActiveContextPanelTab(directoryKey, id)}
        onClose={(id) => closeContextPanelTab(directoryKey, id)}
        onReorder={(id, overId) => reorderContextPanelTabs(directoryKey, id, overId)}
      />
    );
  } else if (mode === 'terminal' || mode === 'git') {
    header = <div key={mode} ref={setHeaderSlot} className="flex min-w-0 flex-1 items-center overflow-hidden px-1" />;
  } else {
    header = (
      <div key={mode} className="flex min-w-0 flex-1 items-center gap-1.5 px-3">
        {mode === 'extension-panel'
          ? <RailPanelTabIcon railId={activeTab?.targetPath ?? null} sessionId={sessionId} />
          : icon ? <Icon name={icon} className="h-3.5 w-3.5" /> : null}
        <span className="truncate typography-ui-label font-medium text-foreground">
          {mode === 'extension-panel'
            ? <RailPanelTabTitle railId={activeTab?.targetPath ?? null} sessionId={sessionId} fallback={activeTab?.label || 'Panel'} />
            : label}
        </span>
        {mode === 'pull-requests' || mode === 'issues' ? <div ref={setHeaderSlot} className="ml-auto flex shrink-0 items-center gap-1" /> : null}
      </div>
    );
  }

  /** What is mounted only while it shows. Files, browser pages and terminals keep running behind the others. */
  const renderSurface = (): React.ReactNode => {
    switch (mode) {
      case 'context':
        return <ContextPanelContent />;
      case 'extensions':
        return <ExtensionsSurface sessionId={sessionId} />;
      case 'extension-panel':
        return (
          <RailPanelTab
            key={activeTab?.id}
            railId={activeTab?.targetPath ?? null}
            sessionId={sessionId}
            directory={directoryKey}
            onClose={() => closeContextPanelTab(directoryKey, activeTab?.id ?? '')}
          />
        );
      case 'git':
        return (
          <div className="flex h-full min-h-0 flex-col">
            {returnFile ? (
              <GitReturnBar
                file={returnFile}
                onBack={() => {
                  clearGitReturnToFile();
                  setActiveContextPanelTab(directoryKey, returnFile.id);
                }}
              />
            ) : null}
            <div className="relative min-h-0 flex-1">
              <GitView isActive gitHeaderSlot={headerSlot} onlyFilePath={gitReturn?.focusPath ?? null} />
            </div>
          </div>
        );
      case 'pull-requests':
        return <PullRequestsSurface key={directoryKey} headerActionsSlot={headerSlot} headerActionsPresentation="desktop" />;
      case 'issues':
        return <IssuesSurface key={directoryKey} headerActionsSlot={headerSlot} headerActionsPresentation="desktop" />;
      case 'preview':
        return <PreviewPane rawUrl={activeTab?.targetPath ?? ''} onNavigate={(url) => openContextPreview(directory, url)} />;
      default:
        return null;
    }
  };

  const layer = (shown: boolean) => cn('absolute inset-0', !shown && 'hidden');
  const slideClass = 'duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none';
  return (
    <aside
      ref={panelRef}
      data-context-panel="true"
      tabIndex={-1}
      inert={!isOpen || undefined}
      className={cn(
        'flex min-h-0 flex-col overflow-hidden bg-background transition-[width] will-change-[width]',
        slideClass,
        // Expanded it is held at the right, so it grows leftwards from where it was docked.
        isExpanded ? 'absolute inset-y-0 right-0 z-20 min-w-0' : 'relative h-full flex-shrink-0',
        !isOpen && 'pointer-events-none',
      )}
      // Widths are always px: a change between px and % would snap instead of animating.
      style={{
        ['--oc-context-panel-width' as string]: `${width}px`,
        width: isOpen ? 'min(var(--oc-context-panel-width), 100%)' : 0,
        maxWidth: '100%',
        overflowX: 'clip',
      }}
      // A field that Escape cancels takes the focus with it when it goes: keep it in the
      // panel, or the next Escape would count toward stopping the session.
      onKeyDownCapture={(event) => {
        if (event.key !== 'Escape' || !event.currentTarget.contains(event.target as Node)) return;
        const aside = event.currentTarget;
        window.requestAnimationFrame(() => {
          const { activeElement, body } = document;
          const isOpenNow = useUIStore.getState().contextPanelByDirectory[directoryKey]?.isOpen;
          if (isOpenNow && (!activeElement || activeElement === body)) aside.focus({ preventScroll: true });
        });
      }}
      // Heard last, so a field or menu in the panel can use Escape first. React also
      // bubbles keys out of popups drawn elsewhere on the page: those are not the panel's.
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || isIMECompositionEvent(event)) return;
        if (!event.currentTarget.contains(event.target as Node)) return;
        if (keepsEscape(event.target, useUIStore.getState().fileEditorKeymap)) return;
        event.preventDefault();
        event.stopPropagation();
        closeContextPanel(directoryKey);
      }}
    >
      {/* A painted divider: a border would take a pixel from the content only while docked. */}
      {isOpen && !isExpanded ? <div aria-hidden="true" className="absolute left-0 top-0 z-40 h-full w-px bg-border/70" /> : null}
      {isOpen && !isExpanded ? (
        <ResizeHandle
          edge="left"
          label="Resize context panel"
          width={dockedWidth}
          clamp={fitWidth}
          onDrag={(next) => {
            follow.current.width = next;
            follow.current.timer ??= window.setTimeout(drawWidth, RESIZE_FOLLOW_INTERVAL_MS);
          }}
          onActive={setIsResizing}
          onEnd={(next) => {
            follow.current.width = next;
            drawWidth();
            setContextPanelWidth(directoryKey, next);
          }}
        />
      ) : null}
      <div
        className={cn('relative z-10 flex h-full min-h-0 shrink-0 flex-col transition-[width,opacity]', slideClass, !isOpen && 'select-none opacity-0')}
        style={{ width: 'var(--oc-context-panel-width)' }}
        aria-hidden={!isOpen}
      >
        <header className="flex h-10 items-stretch border-b border-border/70">
          {header}
          <div className="flex items-center gap-1 px-1.5">
            {mode === 'file' && !tree.fillsPanel ? (
              <HeaderButton
                icon="node-tree"
                label="Toggle file tree"
                title={tree.shown ? 'Hide file tree' : 'Show file tree'}
                pressed={tree.shown}
                onClick={tree.toggle}
              />
            ) : null}
            {isCrowded ? null : (
              <HeaderButton
                icon={isExpanded ? 'fullscreen-exit' : 'fullscreen'}
                label={isExpanded ? 'Collapse panel' : 'Expand panel'}
                onClick={() => toggleContextPanelExpanded(directoryKey)}
              />
            )}
            <HeaderButton icon="close" label="Close panel" onClick={() => closeContextPanel(directoryKey)} />
          </div>
        </header>
        <div className={cn('relative min-h-0 flex-1 overflow-hidden', isResizing && 'pointer-events-none')}>
          {tabs.some((tab) => tab.mode === 'file') ? (
            <div className={cn(layer(mode === 'file'), mode === 'file' && 'flex')}>
              <div className="relative h-full min-w-0 flex-1">
                {hasOpenFile
                  ? <React.Suspense fallback={null}><FilesView isVisible={isOpen && mode === 'file'} /></React.Suspense>
                  : tree.fillsPanel ? null : <FilesEmptyState directory={directory} />}
              </div>
              <EditorTreeColumn tree={tree} />
            </div>
          ) : null}
          {tabs.filter((tab) => tab.mode === 'browser').map((tab) => (
            <div key={tab.id} className={layer(tab === activeTab)}>
              <ContextPanelBrowserPane directory={directoryKey} browser={tab.browser} onScreen={isOpen && tab === activeTab} />
            </div>
          ))}
          {tabs.some((tab) => tab.mode === 'terminal') ? (
            <div className={layer(mode === 'terminal')}>
              <TerminalView visible={isOpen && mode === 'terminal'} terminalHeaderSlot={mode === 'terminal' ? headerSlot : null} />
            </div>
          ) : null}
          {isOpen ? <React.Suspense fallback={null}>{renderSurface()}</React.Suspense> : null}
        </div>
      </div>
    </aside>
  );
};
