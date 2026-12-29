import React from 'react';

import { AboutSettings } from '@/components/sections/pichamber/AboutSettings';
import { TitlebarLeftControls } from '@/components/layout/TitlebarLeftControls';
import { SessionSidebar } from '@/components/session/SessionSidebar';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { ArchiveView } from '@/components/views/ArchiveView';
import { ChatView } from '@/components/views/ChatView';
import { SettingsView } from '@/components/views/SettingsView';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useOrientation, useTabletLayout } from '@/lib/device';
import { normalizeDirectoryPathKey } from '@/lib/directoryPathKey';
import { useHardwareKeyboard } from '@/lib/hardwareKeyboard';
import { isGitHubRepoAvailable, toGitHubRailScopeState } from '@/lib/surfaces/registry';
import { useGitHubScopeStore } from '@/stores/useGitHubScopeStore';
import { useUIStore } from '@/stores/useUIStore';
import { useUpdateStore } from '@/stores/useUpdateStore';

import { useDeepLinkShell } from './deepLinkNavigation';
import { DedicatedMobileAppProvider, type MobileAppActions } from './mobileAppContext';
import { getAutoConnectTargetLabel } from './mobileConnections';
import { MobileFullscreenSurface } from './MobileFullscreenSurface';
import { MobileHeader } from './MobileHeader';
import { isCapacitorMobileApp, useNativeAndroidBackButton } from './mobileNativeChrome';
import { MobileServersManager } from './MobileServersManager';
import { MobileWorkspace, MobileWorkspaceTabStrip } from './MobileWorkspace';
import { getMobileWorkspaceTabs, type MobileWorkspaceTab } from './mobileWorkspaceTabs';
import { createPhoneDrawer, createTabletPanel } from './panelSurface';
import { PhoneDrawer } from './PhoneDrawer';
import { TabletHeader } from './TabletHeader';
import { TabletSidePanel } from './TabletSidePanel';
import { useCloseOnEscape } from './useCloseOnEscape';
import { useSidePanelWidth } from './useSidePanelWidth';
import { useSwipe } from './useSwipe';

// The chat subscribes to its own state, so a panel opening must not render it.
const MobileChatView = React.memo(ChatView);

/** The page over the whole app, if any. */
type AppPage = { id: 'instances' | 'update' } | { id: 'settings'; stage: 'nav' | 'page-content' };

/** PRs and issues follow the desktop rail's rule: hidden until a repository is known, shown when looking for one failed. */
const useHasGitHubTabs = (): boolean => {
  const directory = normalizeDirectoryPathKey(useEffectiveDirectory() ?? '');
  const { github } = useRuntimeAPIs();
  React.useEffect(() => {
    if (directory && github) void useGitHubScopeStore.getState().ensureScope(directory, github);
  }, [directory, github]);
  return useGitHubScopeStore((state) => isGitHubRepoAvailable(toGitHubRailScopeState(state.entriesByDirectory[directory])));
};

export const MobileShell: React.FC<{ onActiveConnectionDeleted: () => void }> = ({ onActiveConnectionDeleted }) => {
  // A size, not a device: an unfolded phone is a tablet until it is folded
  // shut, and the app keeps running across that. Sessions then have a side
  // panel instead of a drawer; the workspace gets one only where it, the
  // sessions and a readable chat all fit.
  const { enabled: isTablet, roomyForPanels } = useTabletLayout();
  const isPortrait = useOrientation() === 'portrait';
  const hasHardwareKeyboard = useHardwareKeyboard();
  const isNativeApp = React.useMemo(() => isCapacitorMobileApp(), []);

  const [sessionsDrawerOpen, setSessionsDrawerOpen] = React.useState(false);
  const sidebarOpen = useUIStore((state) => state.isSidebarOpen);
  const setSidebarOpen = useUIStore((state) => state.setSidebarOpen);
  const sessionsOpen = isTablet ? sidebarOpen : sessionsDrawerOpen;
  const setSessionsOpen = isTablet ? setSidebarOpen : setSessionsDrawerOpen;
  const closeSessions = React.useCallback(() => setSessionsOpen(false), [setSessionsOpen]);

  // The sidebar's open state is shared with desktop, so each change of layout starts it afresh.
  const wasTablet = React.useRef(false);
  React.useLayoutEffect(() => {
    if (isTablet !== wasTablet.current) setSidebarOpen(isTablet && roomyForPanels);
    wasTablet.current = isTablet;
  }, [isTablet, roomyForPanels, setSidebarOpen]);

  const [workspaceOpen, setWorkspaceOpen] = React.useState(false);
  const [chosenTab, setChosenTab] = React.useState<MobileWorkspaceTab>('changes');
  // Kept when the workspace closes: Changes is still at this file on the way back.
  const [changesDiff, setChangesDiff] = React.useState<{ path: string; staged: boolean } | null>(null);
  const workspaceTabs = getMobileWorkspaceTabs(useHasGitHubTabs());
  const workspaceTab = workspaceTabs.some(({ id }) => id === chosenTab) ? chosenTab : 'changes';
  const closeWorkspace = React.useCallback(() => setWorkspaceOpen(false), []);

  const [page, setPage] = React.useState<AppPage | null>(null);
  const closePage = React.useCallback(() => setPage(null), []);

  const [surfaces] = React.useState(() => ({
    sessionsDrawer: createPhoneDrawer('left'),
    sessionsPanel: createTabletPanel('left'),
    workspaceDrawer: createPhoneDrawer('right'),
    workspacePanel: createTabletPanel('right'),
  }));
  const sessionsSize = useSidePanelWidth(surfaces.sessionsPanel.shell, {
    side: 'left',
    storageKey: 'pichamber.ipad.leftSidebarWidth',
    defaultWidth: 320,
    maxWidth: 560,
  });
  // It holds diffs, a file editor and a terminal, so it may grow far wider than a list of sessions.
  const workspaceSize = useSidePanelWidth(surfaces.workspacePanel.shell, {
    side: 'right',
    storageKey: 'pichamber.ipad.rightSidebarWidth',
    defaultWidth: 380,
    maxWidth: 900,
  });

  const chatRef = React.useRef<HTMLElement>(null);
  useSwipe(chatRef, {
    panelFor: (direction) => {
      const sessions = {
        side: 'left' as const,
        isOpen: sessionsOpen,
        surface: isTablet ? surfaces.sessionsPanel : surfaces.sessionsDrawer,
        setOpen: setSessionsOpen,
      };
      const workspace = {
        side: 'right' as const,
        isOpen: workspaceOpen,
        surface: roomyForPanels ? surfaces.workspacePanel : surfaces.workspaceDrawer,
        setOpen: setWorkspaceOpen,
      };
      // Away from its side closes an open panel first; then the other side's opens.
      const [behind, ahead] = direction === 'right' ? [sessions, workspace] : [workspace, sessions];
      if (ahead.isOpen) return ahead;
      return behind.isOpen ? null : behind;
    },
  });

  // A page over them has Escape to itself.
  useCloseOnEscape(sessionsOpen && !isTablet && !page, closeSessions);
  useCloseOnEscape(workspaceOpen && !page, closeWorkspace);

  // Nothing in the chat may take the focus under a drawer: it would raise the keyboard over it.
  const isChatCovered = (sessionsOpen && !isTablet) || (workspaceOpen && !roomyForPanels);

  // Where the chat is, for sheets and pickers over the page: they centre on it, not on the window.
  const leftInset = isTablet && sessionsOpen ? sessionsSize.width : 0;
  const rightInset = roomyForPanels && workspaceOpen ? workspaceSize.width : 0;
  React.useEffect(() => {
    const { style } = document.documentElement;
    style.setProperty('--oc-chat-inset-left', `${leftInset}px`);
    style.setProperty('--oc-chat-inset-right', `${rightInset}px`);
    return () => {
      style.removeProperty('--oc-chat-inset-left');
      style.removeProperty('--oc-chat-inset-right');
    };
  }, [leftInset, rightInset]);

  // A new session keeps its starter chips over the keyboard where both fit (see mobile.css).
  const keepsStarters = isTablet && (isPortrait || hasHardwareKeyboard);
  React.useEffect(() => {
    const { classList } = document.documentElement;
    classList.toggle('oc-keep-draft-starters', keepsStarters);
    return () => classList.remove('oc-keep-draft-starters');
  }, [keepsStarters]);

  const hasUpdate = useUpdateStore((state) => state.available && (state.runtimeType === 'desktop' || state.runtimeType === 'web'));
  const showUpdate = hasUpdate && !isNativeApp;
  const actions = React.useMemo<MobileAppActions>(() => ({
    openChanges: ({ diffPath, staged } = {}) => {
      setChangesDiff(diffPath ? { path: diffPath, staged: staged === true } : null);
      setChosenTab('changes');
      setWorkspaceOpen(true);
    },
    openFiles: () => {
      setChangesDiff(null);
      setChosenTab('files');
      setWorkspaceOpen(true);
    },
    openSettings: (section) => {
      const { setSettingsPage } = useUIStore.getState();
      if (section) setSettingsPage(section as Parameters<typeof setSettingsPage>[0]);
      setPage({ id: 'settings', stage: section ? 'page-content' : 'nav' });
    },
    openInstances: isNativeApp ? () => setPage({ id: 'instances' }) : undefined,
    instanceLabel: isNativeApp ? getAutoConnectTargetLabel() : null,
    openUpdate: showUpdate ? () => setPage({ id: 'update' }) : undefined,
    closeDrawers: () => {
      setSessionsDrawerOpen(false);
      setWorkspaceOpen(false);
    },
  }), [isNativeApp, showUpdate]);
  useDeepLinkShell(React.useMemo(
    () => ({ ...actions, openSessions: () => setSessionsOpen(true) }),
    [actions, setSessionsOpen],
  ));

  // Topmost first: a page may have been opened from a drawer.
  useNativeAndroidBackButton(() => {
    const { isArchivePageOpen, setArchivePageOpen } = useUIStore.getState();
    if (isArchivePageOpen) setArchivePageOpen(false);
    else if (page) closePage();
    else if (workspaceOpen) closeWorkspace();
    else if (sessionsDrawerOpen) setSessionsDrawerOpen(false);
    else return false;
    return true;
  });

  const workspace = <MobileWorkspace open={workspaceOpen} tab={workspaceTab} changesDiff={changesDiff} />;
  const pageVariant = isTablet ? 'dialog' as const : 'fullscreen' as const;

  return (
    <DedicatedMobileAppProvider actions={actions}>
      <div
        className="oc-mobile-app-shell main-content-safe-area relative flex h-[100dvh] flex-row bg-background text-foreground"
        data-page-scroll-lock="true"
      >
        {isTablet ? (
          <TabletSidePanel surface={surfaces.sessionsPanel} size={sessionsSize} open={sessionsOpen} resizeLabel="Resize left panel" className="bg-sidebar">
            <SessionSidebar isVisible={sessionsOpen} allowReselect />
          </TabletSidePanel>
        ) : null}

        <div className="relative flex h-full min-w-0 flex-1 flex-col" data-page-scroll-lock="true">
          {isTablet ? (
            <>
              <TitlebarLeftControls tablet />
              <TabletHeader
                tabs={workspaceTabs}
                openTab={workspaceOpen ? workspaceTab : null}
                onSelectTab={(tab) => {
                  setWorkspaceOpen(!workspaceOpen || tab !== workspaceTab);
                  setChosenTab(tab);
                }}
              />
            </>
          ) : (
            <MobileHeader
              onOpenSessions={() => setSessionsDrawerOpen(true)}
              onOpenWorkspace={() => setWorkspaceOpen(true)}
            />
          )}
          <main ref={chatRef} inert={isChatCovered} className="relative min-h-0 flex-1 touch-pan-x touch-pan-y overflow-hidden" data-page-scroll-lock="true">
            <ErrorBoundary>
              <MobileChatView />
            </ErrorBoundary>
          </main>
        </div>

        {isTablet ? null : (
          <PhoneDrawer
            surface={surfaces.sessionsDrawer}
            open={sessionsOpen}
            onOpenChange={setSessionsOpen}
            label="Sessions"
            closeLabel="Close sessions"
            className="w-[72%] max-w-[360px]"
          >
            <SessionSidebar
              mobileVariant
              isVisible={sessionsOpen}
              allowReselect
              onSessionSelected={closeSessions}
              onNavigateAway={closeSessions}
            />
          </PhoneDrawer>
        )}

        {roomyForPanels ? (
          <TabletSidePanel surface={surfaces.workspacePanel} size={workspaceSize} open={workspaceOpen} resizeLabel="Resize right panel" className="bg-background">
            {workspace}
          </TabletSidePanel>
        ) : (
          <PhoneDrawer
            surface={surfaces.workspaceDrawer}
            open={workspaceOpen}
            onOpenChange={setWorkspaceOpen}
            label="Workspace"
            closeLabel="Close workspace panel"
            className="oc-keyboard-inset-surface w-full"
          >
            <MobileWorkspaceTabStrip tabs={workspaceTabs} tab={workspaceTab} onTabChange={setChosenTab} onClose={closeWorkspace} />
            {workspace}
          </PhoneDrawer>
        )}

        {page?.id === 'instances' ? (
          <MobileFullscreenSurface variant={pageVariant} onClose={closePage} title="Servers">
            <MobileServersManager onConnect={closePage} onActiveConnectionDeleted={onActiveConnectionDeleted} />
          </MobileFullscreenSurface>
        ) : null}

        {page?.id === 'settings' ? (
          <MobileFullscreenSurface variant={pageVariant} onClose={closePage} title="Settings" headerless>
            <ErrorBoundary>
              <SettingsView
                forceMobile={!isTablet}
                isWindowed
                initialMobileStage={page.stage}
                onClose={closePage}
                onActiveConnectionDeleted={onActiveConnectionDeleted}
              />
            </ErrorBoundary>
          </MobileFullscreenSurface>
        ) : null}

        {page?.id === 'update' ? (
          <MobileFullscreenSurface variant={pageVariant} onClose={closePage} title="Update">
            <ErrorBoundary>
              <div className="h-full overflow-auto px-5 py-4">
                <AboutSettings initialUpdateDialogOpen />
              </div>
            </ErrorBoundary>
          </MobileFullscreenSurface>
        ) : null}

        <ErrorBoundary>
          <ArchiveView />
        </ErrorBoundary>
      </div>
    </DedicatedMobileAppProvider>
  );
};
