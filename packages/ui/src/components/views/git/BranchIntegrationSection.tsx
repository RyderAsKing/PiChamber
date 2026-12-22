import React from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/components/ui/command';
import { Icon } from "@/components/icon/Icon";
import { cn } from '@/lib/utils';
import { dropdownTriggerVariants } from '@/components/ui/dropdown-trigger';
import { WorkingMark } from '@/components/ui/WorkingMark';

type OperationType = 'merge' | 'rebase';

const OPERATIONS = [
  { id: 'merge', icon: 'git-merge', label: 'Merge', description: 'Create a merge commit and preserve branch history.' },
  { id: 'rebase', icon: 'git-branch', label: 'Rebase', description: 'Replay your commits on top of the selected branch.' },
] as const;

export interface OperationLogEntry {
  message: string;
  status: 'pending' | 'running' | 'done' | 'error';
  timestamp: number;
}

interface BranchIntegrationSectionProps {
  currentBranch: string | null | undefined;
  localBranches: string[];
  remoteBranches: string[];
  onMerge: (branch: string) => void;
  onRebase: (branch: string) => void;
  disabled?: boolean;
  isOperating?: boolean;
  operationLogs?: OperationLogEntry[];
  onOperationComplete?: () => void;
  defaultTargetBranch?: string;
}

export const BranchIntegrationSection: React.FC<BranchIntegrationSectionProps> = ({
  currentBranch,
  localBranches,
  remoteBranches,
  onMerge,
  onRebase,
  disabled = false,
  isOperating = false,
  operationLogs = [],
  onOperationComplete,
  defaultTargetBranch,
}) => {
  
  const [operation, setOperation] = React.useState<OperationType>('merge');
  const [selectedBranch, setSelectedBranch] = React.useState<string | null>(null);
  const [branchDropdownOpen, setBranchDropdownOpen] = React.useState(false);
  const [branchSearch, setBranchSearch] = React.useState('');
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const logContainerRef = React.useRef<HTMLDivElement>(null);

  const isDisabled = disabled || isOperating;
  const targetBranchLabel = currentBranch || "current branch";
  
  // Check if operation completed (all logs are done or error)
  const operationCompleted = operationLogs.length > 0 && 
    operationLogs.every(log => log.status === 'done' || log.status === 'error');
  const hasError = operationLogs.some(log => log.status === 'error');

  // Auto-scroll log container when new entries are added
  React.useEffect(() => {
    if (logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [operationLogs]);

  // Filter branches based on search
  const filteredLocal = React.useMemo(() => {
    const term = branchSearch.toLowerCase();
    const remoteBranchNames = new Set(
      remoteBranches
        .map((branch) => branch.slice(branch.indexOf('/') + 1))
        .filter(Boolean)
    );
    const filtered = localBranches.filter((branch) => branch !== currentBranch && !remoteBranchNames.has(branch));
    if (!term) return filtered;
    return filtered.filter((b) => b.toLowerCase().includes(term));
  }, [branchSearch, localBranches, currentBranch, remoteBranches]);

  const filteredRemote = React.useMemo(() => {
    const term = branchSearch.toLowerCase();
    if (!term) return remoteBranches;
    return remoteBranches.filter((b) => b.toLowerCase().includes(term));
  }, [branchSearch, remoteBranches]);

  const resolveDefaultBranch = React.useCallback(() => {
    if (!defaultTargetBranch) return null;
    if (remoteBranches.includes(defaultTargetBranch)) return defaultTargetBranch;
    if (localBranches.includes(defaultTargetBranch)) return defaultTargetBranch;
    return null;
  }, [defaultTargetBranch, localBranches, remoteBranches]);

  const handleSelectBranch = (branch: string) => {
    setSelectedBranch(branch);
    setBranchDropdownOpen(false);
    setBranchSearch('');
  };

  const handleConfirm = () => {
    if (!selectedBranch) return;
    
    // Don't close dialog - keep it open to show progress
    if (operation === 'merge') {
      onMerge(selectedBranch);
    } else {
      onRebase(selectedBranch);
    }
  };

  const handleReset = () => {
    setSelectedBranch(null);
    setOperation('merge');
    setBranchSearch('');
  };

  React.useEffect(() => {
    if (!branchDropdownOpen) {
      setBranchSearch('');
    }
  }, [branchDropdownOpen]);

  React.useEffect(() => {
    if (selectedBranch) return;
    setSelectedBranch(resolveDefaultBranch());
  }, [resolveDefaultBranch, selectedBranch]);

  const renderOperating = () => (
    <div className="space-y-3">
      <div
        ref={logContainerRef}
        className="rounded-lg border border-border bg-muted/30 p-3 max-h-48 overflow-y-auto"
      >
        <div className="space-y-2">
          {operationLogs.map((log, index) => (
            <div key={index} className="flex items-start gap-2">
              <div className="mt-0.5 shrink-0">
                {log.status === 'running' && (
                  <WorkingMark size="sm" className="size-3.5 text-primary" />
                )}
                {log.status === 'done' && (
                  <Icon name="check" className="size-3.5 text-success" />
                )}
                {log.status === 'error' && (
                  <Icon name="close" className="size-3.5 text-destructive" />
                )}
                {log.status === 'pending' && (
                  <div className="size-3.5 rounded-full border border-muted-foreground/30" />
                )}
              </div>
              <span
                className={cn(
                  'typography-micro',
                  log.status === 'error' && 'text-destructive',
                  log.status === 'done' && 'text-muted-foreground',
                  log.status === 'running' && 'text-foreground',
                  log.status === 'pending' && 'text-subtle-foreground'
                )}
              >
                {log.message}
              </span>
            </div>
          ))}
        </div>
      </div>

      {operationCompleted ? (
        <div className="flex justify-end">
          <Button
            variant="default"
            size="sm"
            onClick={() => {
              onOperationComplete?.();
              handleReset();
            }}
          >
            {hasError ? "Close" : "Done"}
          </Button>
        </div>
      ) : null}
    </div>
  );

  const renderForm = () => (
    <div className="space-y-4">
      {/* Operation Selection */}
      <div className="space-y-3">
        <p className="typography-meta text-muted-foreground">{"Operation"}</p>
        <div className="grid grid-cols-2 gap-3">
          {OPERATIONS.map(({ id, icon, label, description }) => {
            const active = operation === id;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => setOperation(id)}
                className={cn(
                  'flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors',
                  active ? 'border-primary bg-primary/5' : 'border-border hover:border-border/80 hover:bg-muted/50',
                )}
              >
                <div className="flex items-center gap-2">
                  <Icon name={icon} className={cn('size-4', active ? 'text-primary' : 'text-muted-foreground')} />
                  <span className={cn('typography-ui-label', active ? 'text-foreground' : 'text-muted-foreground')}>
                    {label}
                  </span>
                </div>
                <p className="typography-micro text-muted-foreground">{description}</p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Branch Selection */}
      <div className="flex flex-col gap-3">
        <p className="typography-meta text-muted-foreground">
          {operation === 'merge'
            ? `Branch to merge into ${targetBranchLabel}`
            : "Branch to rebase onto"}
        </p>
        <DropdownMenu open={branchDropdownOpen} onOpenChange={setBranchDropdownOpen} modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={cn(dropdownTriggerVariants({ size: 'default' }), 'w-full')}
            >
              <span className={cn('truncate', !selectedBranch && 'text-muted-foreground')}>
                {selectedBranch || "Select branch"}
              </span>
              <Icon name="arrow-down-s" className="size-4 opacity-60 shrink-0" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={6}
            className="w-[var(--anchor-width)] p-0 max-h-[min(var(--available-height),24rem)] flex flex-col overflow-hidden"
          >
            <Command className="h-full min-h-0">
              <CommandInput
                ref={searchInputRef}
                placeholder={"Search branches..."}
                value={branchSearch}
                onValueChange={setBranchSearch}
                onKeyDown={(event) => event.stopPropagation()}
              />
              <CommandList className="h-full min-h-0" disableHorizontal>
                <CommandEmpty>{"No branches found."}</CommandEmpty>

                {filteredLocal.length > 0 && (
                  <CommandGroup heading={"Local branches"}>
                    {filteredLocal.map((branch) => (
                      <CommandItem key={`local-${branch}`} onSelect={() => handleSelectBranch(branch)}>
                        <span className="typography-ui-label text-foreground truncate">{branch}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}

                {filteredLocal.length > 0 && filteredRemote.length > 0 ? <CommandSeparator /> : null}

                {filteredRemote.length > 0 && (
                  <CommandGroup heading={"Remote branches"}>
                    {filteredRemote.map((branch) => (
                      <CommandItem key={`remote-${branch}`} onSelect={() => handleSelectBranch(branch)}>
                        <span className="typography-ui-label text-foreground truncate">{branch}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                )}
              </CommandList>
            </Command>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Summary */}
      {selectedBranch ? (
        <div className="rounded-lg bg-muted/50 p-3">
          <p className="typography-meta text-muted-foreground">
            {operation === 'merge' ? (
              <>
                {"This will merge"} <span className="font-mono text-foreground">{selectedBranch}</span> {"into"} <span className="font-mono text-foreground">{targetBranchLabel}</span>
              </>
            ) : (
              <>
                {"This will rebase"} <span className="font-mono text-foreground">{targetBranchLabel}</span> {"onto"} <span className="font-mono text-foreground">{selectedBranch}</span>
              </>
            )}
          </p>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-1">
        <Button variant="destructive" size="sm" onClick={handleReset} disabled={isDisabled}>
          {"Reset"}
        </Button>
        <Button variant="default" size="sm" onClick={handleConfirm} disabled={isDisabled || !selectedBranch}>
          {operation === 'merge' ? "Merge" : "Rebase"}
        </Button>
      </div>
    </div>
  );

  return isOperating ? renderOperating() : renderForm();
};
