import React from 'react';
import { WindowsWindowControls } from '@/components/desktop/WindowsWindowControls';
import { OpenInAppButton } from '@/components/desktop/OpenInAppButton';
import { Icon } from '@/components/icon/Icon';
import { openDraftMiniChat, openSessionMiniChat } from '@/components/session/openMiniChat';
import { SessionSwitcherDropdown } from '@/components/session/SessionSwitcherDropdown';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { BackgroundTasksMenu } from '@/components/worktree/BackgroundTasksMenu';
import { canUseElectronDesktopIPC, isDesktopShell, startDesktopWindowDrag, usesFramelessElectronChrome } from '@/lib/desktop';
import { eventMatchesShortcut, getEffectiveShortcutCombo } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { streamPerfCount } from '@/stores/utils/streamDebug';
import { ConnectedServerMenu } from './header/ConnectedServerMenu';
import { DesktopGitHubControl } from './header/DesktopGitHubControl';
import { DesktopServicesMenu } from './header/DesktopServicesMenu';
import { HEADER_BUTTON_CLASS } from './header/headerButton';
import { HeaderSession } from './header/HeaderSession';
import { useOpenSession } from './header/useOpenSession';
import { ProjectActionsButton } from './ProjectActionsButton';
import { TitlebarSpacer } from './TitlebarSpacer';
import { isMacDesktopApp, useTitlebarMetrics } from './useTitlebarMetrics';

/** The height macOS gives its own title bars, so the traffic lights sit centred. */
const macHeaderHeightClass = (): string | undefined => {
  if (!isMacDesktopApp()) return undefined;
  const injected = (window as { __PICHAMBER_MACOS_MAJOR__?: number }).__PICHAMBER_MACOS_MAJOR__;
  // WebKit reports "Mac OS X 10_15_7", where 10 is a prefix from before macOS 11.
  const [, first, second] = navigator.userAgent.match(/Mac OS X (\d+)[._](\d+)/) ?? [];
  const major = injected || Number(first === '10' ? second : first);
  return major <= 15 ? 'h-14' : undefined;
};

/** With the window controls drawn over the page, the header makes room for them. */
const OVERLAY_STYLE: React.CSSProperties = {
  paddingRight: 'calc(0.75rem + var(--oc-wco-right-inset, 0px))',
  minHeight: 'max(3rem, var(--oc-wco-titlebar-height, 0px))',
  height: 'max(3rem, var(--oc-wco-titlebar-height, 0px))',
};

const startWindowDrag = (event: React.MouseEvent) => {
  const onControl = (event.target as HTMLElement).closest('.app-region-no-drag, button, a, input, select, textarea');
  if (event.button === 0 && !onControl && isDesktopShell()) void startDesktopWindowDrag();
};

/** The desktop header. Tablets have `apps/TabletHeader`, phones `apps/MobileHeader`. */
export const Header: React.FC = () => {
  streamPerfCount('ui.header.render');
  const headerRef = React.useRef<HTMLElement>(null);
  useTitlebarMetrics(headerRef);
  const isSidebarOpen = useUIStore((state) => state.isSidebarOpen);
  const isArchiveOpen = useUIStore((state) => state.isArchivePageOpen);
  const servicesShortcut = useUIStore((state) => getEffectiveShortcutCombo('toggle_services_menu', state.shortcutOverrides));
  const [isServerMenuOpen, setServerMenuOpen] = React.useState(false);
  const open = useOpenSession();
  const { isDraft, sessionId, workingDirectory, projectActions } = open;

  const isDesktopApp = isDesktopShell();
  const isFrameless = usesFramelessElectronChrome();
  // A browser stays on its own server; only the desktop app can switch.
  const ServerMenu = isDesktopApp ? DesktopServicesMenu : ConnectedServerMenu;

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!eventMatchesShortcut(event, servicesShortcut)) return;
      event.preventDefault();
      setServerMenuOpen((isOpen) => !isOpen);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [servicesShortcut]);

  return (
    <header
      ref={headerRef}
      className="header-safe-area relative z-10 bg-background"
      style={{ ['--padding-scale' as string]: '1' }}
    >
      <div
        onMouseDown={startWindowDrag}
        className={cn('app-region-drag relative flex h-12 select-none items-center pr-3', macHeaderHeightClass())}
        style={isDesktopApp && !isFrameless ? undefined : OVERLAY_STYLE}
      >
        <TitlebarSpacer controlsWidth={isFrameless ? 'calc(var(--oc-titlebar-controls-width, 5.5rem) + 0.5rem)' : '2.5rem'} />
        {isArchiveOpen ? (
          <span className="mr-3 min-w-0 truncate px-1 typography-ui-label leading-tight text-foreground">Archive</span>
        ) : (
          <div className="app-region-no-drag mr-3 flex min-w-0 items-center gap-0.5">
            {isSidebarOpen ? null : (
              <SessionSwitcherDropdown align="start">
                <button type="button" className={HEADER_BUTTON_CLASS} aria-label="Open session switcher">
                  <Icon name="history" className="h-[18px] w-[18px]" />
                </button>
              </SessionSwitcherDropdown>
            )}
            <HeaderSession open={open} />
          </div>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <BackgroundTasksMenu />
          {projectActions ? <ProjectActionsButton {...projectActions} className="mr-1" /> : null}
          {canUseElectronDesktopIPC() && (isDraft || sessionId) ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label={isDraft ? 'Open a new Mini Chat window' : 'Open current session in Mini Chat'}
                  onClick={() => {
                    if (isDraft || !sessionId) openDraftMiniChat();
                    else openSessionMiniChat(sessionId, workingDirectory);
                  }}
                  className={cn(HEADER_BUTTON_CLASS, 'mr-1')}
                >
                  <Icon name="picture-in-picture-2" className="h-[18px] w-[18px]" />
                </button>
              </TooltipTrigger>
              <TooltipContent>{isDraft ? 'New Mini Chat window' : 'Open session in Mini Chat'}</TooltipContent>
            </Tooltip>
          ) : null}
          <OpenInAppButton directory={workingDirectory} className="mr-1" />
          <ServerMenu open={isServerMenuOpen} onOpenChange={setServerMenuOpen} />
          <DesktopGitHubControl />
          {isFrameless ? <WindowsWindowControls /> : null}
        </div>
      </div>
    </header>
  );
};
