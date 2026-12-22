import React, { Suspense } from 'react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useUIStore } from '@/stores/useUIStore';

const LazySwitcherContent = React.lazy(() => import('./SessionSwitcherContent'));

type SessionSwitcherDropdownProps = {
  children: React.ReactNode;
  align?: 'start' | 'center' | 'end';
};

export function SessionSwitcherDropdown({
  children,
  align = 'start',
}: SessionSwitcherDropdownProps): React.ReactElement {
  const isOpen = useUIStore((state) => state.isSessionDropdownOpen);
  const setOpen = useUIStore((state) => state.setSessionDropdownOpen);

  return (
    <DropdownMenu open={isOpen} onOpenChange={setOpen} modal={false}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        sideOffset={6}
        className="w-[360px] max-w-[calc(100vw-32px)] overflow-hidden p-1"
      >
        {isOpen ? (
          <Suspense fallback={<div className="px-3 py-4 text-center typography-meta text-muted-foreground">Loading…</div>}>
            <LazySwitcherContent onSelect={() => setOpen(false)} />
          </Suspense>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
