import React from 'react';
import { cn } from '@/lib/utils';
import { useSidebar } from './sidebarContext';

// Still, and each fainter than the last: an outline of the list to come, not one being loaded.
const OUTLINE_ROWS = [
  { title: '72%', folder: '34%', opacity: 1 },
  { title: '54%', folder: '26%', opacity: 0.6 },
  { title: '64%', folder: '30%', opacity: 0.3 },
];

/** Where the sessions will be, in a list that never had any. */
export const SidebarOutline: React.FC = () => (
  <div aria-hidden="true" className="flex flex-col gap-5 px-3 pt-2.5">
    {OUTLINE_ROWS.map((row) => (
      <div key={row.title} className="flex flex-col gap-2" style={{ opacity: row.opacity }}>
        <div className="h-2 rounded-full bg-interactive-active" style={{ width: row.title }} />
        <div className="flex items-center gap-1.5">
          <div className="size-3.5 rounded-[25%] bg-interactive-active" />
          <div className="h-1.5 rounded-full bg-interactive-hover" style={{ width: row.folder }} />
        </div>
      </div>
    ))}
  </div>
);

/** What a list without sessions says. */
export const SidebarEmptyState: React.FC<{ title: string; text: string }> = ({ title, text }) => (
  <div className="px-3 pt-1.5">
    <p className="typography-ui-label font-medium text-foreground">{title}</p>
    <p className="mt-1 text-pretty typography-meta text-muted-foreground">{text}</p>
  </div>
);

/** The same at the foot of the sidebar, right above its last buttons and on their edges, with a next step under it. */
export const SidebarWelcome: React.FC<{ title: string; text: string; children?: React.ReactNode }> = ({ title, text, children }) => {
  const { mobileVariant } = useSidebar();
  return (
    <div className={cn('shrink-0', mobileVariant ? 'px-4 pb-2' : 'px-5 pb-3')}>
      <p className="typography-ui-label font-medium text-foreground">{title}</p>
      <p className="mt-1 text-pretty typography-meta text-muted-foreground">{text}</p>
      {children ? <div className="mt-3">{children}</div> : null}
    </div>
  );
};
