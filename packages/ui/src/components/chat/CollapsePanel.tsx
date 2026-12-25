import React from 'react';
import { cn } from '@/lib/utils';

const CLOSE_MS = 200;

/** Content that slides open and closed. It mounts on the first opening. */
export const CollapsePanel: React.FC<{
  isOpen: boolean;
  id?: string;
  /** Kept through later closings, so opening again is instant and replays nothing. */
  keepMounted?: boolean;
  className?: string;
  children: React.ReactNode;
}> = ({ isOpen, id, keepMounted = false, className, children }) => {
  const [isMounted, setIsMounted] = React.useState(isOpen);
  // Open where it starts open; anything opened later slides in.
  const [startsOpen] = React.useState(isOpen);
  if (isOpen && !isMounted) setIsMounted(true);

  React.useEffect(() => {
    if (isOpen || keepMounted) return;
    const timer = setTimeout(() => setIsMounted(false), CLOSE_MS);
    return () => clearTimeout(timer);
  }, [isOpen, keepMounted]);

  if (!isMounted) return null;
  return (
    <div
      id={id}
      aria-hidden={!isOpen}
      className={cn(
        'relative grid transition-[grid-template-rows,opacity,translate] duration-200 ease-out [overflow-anchor:none] motion-reduce:transition-none',
        isOpen ? 'grid-rows-[1fr]' : '-translate-y-1 grid-rows-[0fr] opacity-0',
        !startsOpen && 'starting:-translate-y-1 starting:grid-rows-[0fr] starting:opacity-0',
        className,
      )}
    >
      <div className="relative min-h-0 overflow-hidden">{children}</div>
    </div>
  );
};
