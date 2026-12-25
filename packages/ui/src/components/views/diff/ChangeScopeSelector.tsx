import React from 'react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import type { DiffScope } from './diffTypes';

const LABELS: Record<DiffScope, string> = { all: 'All', working: 'Changed', staged: 'Staged', turn: 'Last turn', branch: 'Branch' };
const SCOPES = Object.keys(LABELS) as DiffScope[];

interface ChangeScopeSelectorProps {
  scope: DiffScope;
  /** How many files each scope has. A scope without a count is not offered. */
  counts: Partial<Record<DiffScope, number>>;
  /** The diff shows only this file, so it is named in place of the scope's count. */
  focusedFilePath: string | null;
  onScopeChange: (scope: DiffScope) => void;
}

export const ChangeScopeSelector: React.FC<ChangeScopeSelectorProps> = ({ scope, counts, focusedFilePath, onScopeChange }) => {
  const count = counts[scope] ?? 0;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 flex-shrink-0 gap-1.5 px-2 py-1 normal-case"
          aria-label="Select change mode"
        >
          <span className="whitespace-nowrap font-medium">
            {LABELS[scope]}{' '}
            <span className="diff-toolbar__scope-count font-normal text-muted-foreground">
              {focusedFilePath ? `· ${focusedFilePath.split('/').pop()}` : count === 1 ? '1 file' : `${count} files`}
            </span>
          </span>
          <Icon name="arrow-down-s" className="size-4 flex-shrink-0 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-40">
        <DropdownMenuRadioGroup value={scope} onValueChange={(value) => onScopeChange(value as DiffScope)}>
          {SCOPES.filter((value) => counts[value] !== undefined).map((value) => (
            <DropdownMenuRadioItem key={value} value={value} closeOnClick>
              <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                <span>{LABELS[value]}</span>
                <span className="typography-meta text-muted-foreground">{counts[value]}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
