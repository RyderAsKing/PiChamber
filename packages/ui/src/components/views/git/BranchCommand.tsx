import React from 'react';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from '@/components/ui/command';

interface BranchCommandProps {
  localBranches: string[];
  remoteBranches: string[];
  onSelect: (branch: string) => void;
  /** More about a branch, under its name and at the end of its row. */
  describe?: (branch: string) => { detail?: string; mark?: string };
  /** Rows above the branches. */
  children?: React.ReactNode;
}

/** A menu's searchable list of branches. */
export const BranchCommand: React.FC<BranchCommandProps> = ({ localBranches, remoteBranches, onSelect, describe, children }) => (
  <Command className="h-full min-h-0" filter={(value, search) => Number(value.toLowerCase().includes(search.toLowerCase()))}>
    {/* The menu would take letters as a search of its own, but Escape closes it. */}
    <CommandInput placeholder="Search branches..." onKeyDown={(event) => { if (event.key !== 'Escape') event.stopPropagation(); }} />
    <CommandList>
      <CommandEmpty>No branches found.</CommandEmpty>
      {children ? <CommandGroup>{children}</CommandGroup> : null}
      {[{ heading: 'Local branches', names: localBranches }, { heading: 'Remote branches', names: remoteBranches }].map(({ heading, names }) => (
        names.length === 0 ? null : (
          <React.Fragment key={heading}>
            <CommandSeparator />
            <CommandGroup heading={heading}>
              {names.map((branch) => {
                const { detail, mark } = describe?.(branch) ?? {};
                return (
                  <CommandItem key={branch} value={branch} onSelect={() => onSelect(branch)}>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate typography-ui-label text-foreground" title={branch}>{branch}</span>
                      {detail ? <span className="typography-micro text-muted-foreground">{detail}</span> : null}
                    </span>
                    {mark ? <span className="typography-micro text-primary">{mark}</span> : null}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </React.Fragment>
        )
      ))}
    </CommandList>
  </Command>
);
