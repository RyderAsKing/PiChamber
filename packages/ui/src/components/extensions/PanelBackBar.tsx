import * as React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';

/**
 * The bar over a panel's item on its own: a back button to the list, and
 * room on the right for controls such as a pager. Native and extension
 * panels both use it, so going into a row and back looks the same in each.
 */
export const PanelBackBar: React.FC<{ label: string; onBack: () => void; children?: React.ReactNode }> = ({ label, onBack, children }) => (
    <nav className="flex h-10 shrink-0 items-center gap-1 border-b border-border/60 px-1.5" aria-label={label}>
        <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={onBack}>
            <Icon name="arrow-left-s" className="size-4" />
            {label}
        </Button>
        {children ? <div className="ml-auto flex items-center gap-0.5">{children}</div> : null}
    </nav>
);
