import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { ContextGauge, ContextUsageDetails } from '@/components/ui/ContextUsageDisplay';
import { useContextUsage } from '@/hooks/useContextUsage';
import { MobileHeaderPopover } from './MobileHeaderPopover';

/** The header's context gauge, which opens the numbers behind it. */
export const MobileSessionMetadataButton: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Null while a new session is being drafted. */
  sessionId: string | null;
}> = ({ open, onOpenChange, sessionId }) => {
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const usage = useContextUsage(sessionId);
  const percentage = usage?.percentage ?? null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="flex size-10 shrink-0 touch-manipulation items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        aria-label="Show context usage for current conversation"
        title="Context usage"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        {/* An empty ring looks stalled, so the plain icon stays until there are numbers. */}
        {percentage !== null
          ? <ContextGauge percentage={percentage} className="size-5" />
          : <Icon name="pie-chart" className="size-5" />}
      </button>
      <MobileHeaderPopover
        open={open}
        onClose={() => onOpenChange(false)}
        anchorRef={triggerRef}
        role="tooltip"
        label="Context usage for current conversation"
      >
        {usage && percentage !== null ? (
          <ContextUsageDetails usage={{ ...usage, percentage }} className="gap-y-4 p-2.5 typography-ui-label" />
        ) : (
          <p className="p-2.5 typography-meta text-muted-foreground">Context usage is not available for this conversation yet.</p>
        )}
      </MobileHeaderPopover>
    </>
  );
};
