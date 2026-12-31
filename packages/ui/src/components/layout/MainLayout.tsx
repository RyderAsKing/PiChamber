import React from 'react';
import { ArchiveView } from '@/components/views/ArchiveView';
import { ChatView } from '@/components/views/ChatView';
import { SessionDialogs } from '@/components/session/SessionDialogs';
import { SessionSidebar } from '@/components/session/SessionSidebar';
import { DiffWorkerProvider } from '@/contexts/DiffWorkerProvider';
import { DeferredUpdatePolling } from '@/hooks/useUpdatePolling';
import { SettingsWindow } from '@/lib/lazyViews';
import { useNarrowWindow } from '@/lib/device';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { CommandPalette } from '../ui/CommandPalette';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { HelpDialog } from '../ui/HelpDialog';
import { ContextPanel } from './ContextPanel';
import { ContextPanelRail } from './ContextPanelRail';
import { Header } from './Header';
import { Sidebar } from './Sidebar';
import { TitlebarLeftControls } from './TitlebarLeftControls';
import { useCloseSurfacesOnNavigation } from './useCloseSurfacesOnNavigation';

/**
 * Settings load with their first open and stay mounted after it, so closing
 * still animates. Rendering them closed at startup would fetch their code.
 */
const SettingsDialog: React.FC = () => {
  const isOpen = useUIStore((state) => state.isSettingsDialogOpen);
  const setOpen = useUIStore((state) => state.setSettingsDialogOpen);
  const [mounted, setMounted] = React.useState(isOpen);
  if (isOpen && !mounted) setMounted(true);
  return mounted ? (
    <React.Suspense fallback={null}>
      <SettingsWindow open={isOpen} onOpenChange={setOpen} />
    </React.Suspense>
  ) : null;
};

/** The desktop layout. Phones and tablets have their own, `apps/MobileShell`. */
export const MainLayout: React.FC = () => {
  const isSidebarOpen = useUIStore((state) => state.isSidebarOpen);
  const isSettingsOpen = useUIStore((state) => state.isSettingsDialogOpen);
  const setSidebarOpen = useUIStore((state) => state.setSidebarOpen);
  const narrow = useNarrowWindow();
  useCloseSurfacesOnNavigation(narrow);
  const sidebarTakesRoom = isSidebarOpen && !narrow;

  return (
    <DiffWorkerProvider>
      <DeferredUpdatePolling />
      <div data-page-scroll-lock="true" className="main-content-safe-area relative flex h-[100dvh] bg-sidebar">
        <CommandPalette />
        <HelpDialog />
        <SessionDialogs />
        <TitlebarLeftControls />
        <div className="relative flex flex-1 overflow-hidden" data-page-scroll-lock="true">
          <Sidebar isOpen={isSidebarOpen} onClose={() => setSidebarOpen(false)}>
            <SessionSidebar isVisible={isSidebarOpen} />
          </Sidebar>
          <div className="relative flex flex-1 min-w-0 flex-col overflow-hidden" data-page-scroll-lock="true">
            <Header />
            <div className="relative flex flex-1 min-h-0 overflow-hidden pb-2" data-page-scroll-lock="true">
              {/* The chat and its panel are one sheet on the frame that the sidebar, header and rail share. */}
              <div
                className={cn('relative flex flex-1 min-w-0 overflow-hidden rounded-xl border border-border/70 bg-background last:mr-2', !sidebarTakesRoom && 'ml-2')}
                data-page-scroll-lock="true"
              >
                <main className="relative flex-1 overflow-hidden bg-background" data-page-scroll-lock="true">
                  <div className="absolute inset-0">
                    <ErrorBoundary><ChatView active={!isSettingsOpen} /></ErrorBoundary>
                  </div>
                  <ErrorBoundary><ArchiveView /></ErrorBoundary>
                </main>
                <ContextPanel />
              </div>
              <ErrorBoundary><ContextPanelRail /></ErrorBoundary>
            </div>
          </div>
        </div>
        <SettingsDialog />
      </div>
    </DiffWorkerProvider>
  );
};
