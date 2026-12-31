import React from 'react';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { UpdateDialog } from '@/components/ui/UpdateDialog';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useUIStore } from '@/stores/useUIStore';
import { useUpdateStore } from '@/stores/useUpdateStore';
import { sidebarRowIconClassName, sidebarRowLabelClassName } from './utils';

const FooterButton: React.FC<{ icon: IconName; label: string; onClick: () => void }> = ({ icon, label, onClick }) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
      >
        <Icon name={icon} className="size-4" />
      </button>
    </TooltipTrigger>
    <TooltipContent side="top" sideOffset={4}>{label}</TooltipContent>
  </Tooltip>
);

const UpdateButton: React.FC = () => {
  const update = useUpdateStore();
  const [open, setOpen] = React.useState(false);
  if (!update.available || (update.runtimeType !== 'desktop' && update.runtimeType !== 'web')) return null;
  const show = async () => {
    if (!update.info) {
      await update.checkForUpdates();
      const { available, error, info, serverInfo } = useUpdateStore.getState();
      if (error) {
        toast.error('Failed to check for updates', { description: error });
        return;
      }
      if (info?.offline || serverInfo?.offline) {
        toast.info('Offline mode is enabled');
        return;
      }
      if (!available) {
        toast.success('You are on the latest version');
        return;
      }
    }
    setOpen(true);
  };
  return (
    <>
      <Button
        type="button"
        size="xs"
        className="mr-1 border-[var(--status-info-border)] bg-[var(--status-info-background)] text-[var(--status-info)] hover:bg-[var(--status-info-background)]/80 hover:text-[var(--status-info)] dark:border-[var(--status-info-border)] dark:bg-[var(--status-info-background)] dark:hover:bg-[var(--status-info-background)]/80"
        onClick={() => void show()}
      >
        Update
      </Button>
      <UpdateDialog open={open} onOpenChange={setOpen} {...update} onDownload={update.downloadUpdate} onRestart={update.restartToUpdate} />
    </>
  );
};

export const SidebarFooter: React.FC<{ onOpenSettings: (page?: string) => void }> = ({ onOpenSettings }) => {
  // An editor has shortcuts of its own, so few of PiChamber's work there.
  const hasEditor = Boolean(useRuntimeAPIs().editor);
  return (
    <div className="flex shrink-0 items-center gap-0.5 px-2 py-2">
      <button
        type="button"
        onClick={() => onOpenSettings()}
        className="mr-auto inline-flex h-8 min-w-0 items-center gap-2 rounded-lg px-3 text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
      >
        <Icon name="settings-3" className={sidebarRowIconClassName} />
        <span className={sidebarRowLabelClassName}>Settings</span>
      </button>
      <UpdateButton />
      {hasEditor ? null : <FooterButton icon="command" label="Shortcuts" onClick={() => useUIStore.getState().toggleHelpDialog()} />}
      <FooterButton icon="information" label="About PiChamber" onClick={() => onOpenSettings('about')} />
    </div>
  );
};
