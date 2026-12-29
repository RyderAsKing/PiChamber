import React from 'react';
import { useGitStore, useIsGitRepo } from '@/stores/useGitStore';
import { useUIStore } from '@/stores/useUIStore';
import { useMobileAppActions } from '@/apps/mobileAppContext';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useTabletLayout } from '@/lib/device';
import { Icon } from "@/components/icon/Icon";
import { cn } from '@/lib/utils';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { changedFilesPopoverClassName, changedFilesPopoverStyle } from './changedFilesPopover';

interface PendingChange {
    path: string;
    insertions: number;
    deletions: number;
    /** Nothing left to stage, so only the staged diff shows the change. */
    onlyStaged: boolean;
}

const LineCounts: React.FC<{ insertions: number; deletions: number; className?: string }> = ({ insertions, deletions, className }) => (
    <span className={cn('inline-flex shrink-0 items-baseline gap-1 tabular-nums', className)}>
        {insertions > 0 ? <span style={{ color: 'var(--status-success)' }}>+{insertions}</span> : null}
        {deletions > 0 ? <span style={{ color: 'var(--status-error)' }}>-{deletions}</span> : null}
    </span>
);

const PendingChangeRow: React.FC<{ change: PendingChange; onOpen: () => void }> = ({ change, onOpen }) => {
    const nameStart = change.path.lastIndexOf('/') + 1;
    return (
        <button
            type="button"
            className="flex w-full cursor-pointer select-none items-center gap-2 rounded-lg px-2 py-1 text-left typography-ui-label outline-hidden hover:bg-interactive-hover"
            title={`Open ${change.path}`}
            onClick={onOpen}
        >
            <FileTypeIcon filePath={change.path} className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="flex min-w-0 flex-1 items-baseline overflow-hidden">
                {nameStart > 0 ? (
                    <>
                        <span className="min-w-0 truncate text-muted-foreground" style={{ direction: 'rtl', textAlign: 'left', unicodeBidi: 'plaintext' }}>
                            {change.path.slice(0, nameStart - 1)}
                        </span>
                        <span className="flex-shrink-0 text-muted-foreground">/</span>
                    </>
                ) : null}
                <span className={nameStart > 0 ? 'flex-shrink-0 text-foreground' : 'truncate text-foreground'}>{change.path.slice(nameStart)}</span>
            </span>
            <LineCounts {...change} className="typography-micro" />
        </button>
    );
};

export const PendingChangesBar: React.FC<{ align?: 'start' | 'end' }> = React.memo(({ align = 'start' }) => {
    
    const [isExpanded, setIsExpanded] = React.useState(false);
    const popoverRef = React.useRef<HTMLDivElement>(null);
    const currentDirectory = useEffectiveDirectory() ?? null;
    const isGitRepo = useIsGitRepo(currentDirectory);
    const gitStatus = useGitStore((s) =>
        currentDirectory ? s.directories.get(currentDirectory)?.status ?? null : null,
    );
    const mobileActions = useMobileAppActions();
    const isMobileRaw = useUIStore((state) => state.isMobile);
    const { enabled: isTabletLayout } = useTabletLayout();
    const isMobile = isMobileRaw && !isTabletLayout;

    // Close popover when clicking outside
    React.useEffect(() => {
        if (!isExpanded) return;

        const handleClickOutside = (event: MouseEvent) => {
            if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
                setIsExpanded(false);
            }
        };

        document.addEventListener("mousedown", handleClickOutside);
        return () => document.removeEventListener("mousedown", handleClickOutside);
    }, [isExpanded]);

    const changes = React.useMemo<PendingChange[]>(() => {
        if (isGitRepo !== true || !gitStatus || gitStatus.isClean) return [];
        return gitStatus.files.flatMap(({ path, index, working_dir }) => {
            const staged = index?.trim() ?? '';
            const working = working_dir?.trim() ?? '';
            const code = working || staged;
            if (!code || code === '!') return [];
            const { insertions = 0, deletions = 0 } = gitStatus.diffStats?.[path] ?? {};
            return [{ path, insertions, deletions, onlyStaged: !working && staged !== '?' }];
        });
    }, [isGitRepo, gitStatus]);

    if (!currentDirectory || changes.length === 0) return null;

    const totals = changes.reduce((sum, { insertions, deletions }) => ({
        insertions: sum.insertions + insertions,
        deletions: sum.deletions + deletions,
    }), { insertions: 0, deletions: 0 });

    const openChange = ({ path, onlyStaged }: PendingChange) => {
        setIsExpanded(false);
        const store = useUIStore.getState();
        if (mobileActions) mobileActions.openChanges({ diffPath: path, staged: onlyStaged });
        else store.openContextDiff(currentDirectory, path, onlyStaged);
    };

    const fileCount = changes.length;
    const labelHead = fileCount === 1
        ? `${fileCount} file`
        : `${fileCount} files`;
    const mobileLabel = fileCount === 1 ? "1 change" : `${fileCount} changes`;
    const changesTriggerContent = (
        <>
            <Icon
                name="git-branch"
                className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
            />
            {isMobile ? (
                <span className="min-w-0 shrink-0 text-foreground typography-meta">
                    {mobileLabel}
                </span>
            ) : (
                <>
                    <span className="min-w-0 shrink-0 text-foreground typography-meta">
                        {labelHead}
                    </span>
                    <span className="status-row__changed-label min-w-0 typography-meta text-foreground truncate">
                        {"changed"}
                    </span>
                </>
            )}
            <LineCounts {...totals} className="typography-meta" />
            {isExpanded ? (
                <Icon name="arrow-up-s" className="h-3.5 w-3.5 shrink-0" />
            ) : (
                <Icon name="arrow-down-s" className="h-3.5 w-3.5 shrink-0" />
            )}
        </>
    );

    return (
        <div className="relative" ref={popoverRef}>
            <button
                type="button"
                className="flex h-6 min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-full px-2 text-left text-muted-foreground outline-none transition-colors hover:bg-interactive-hover focus-visible:bg-interactive-active aria-expanded:bg-interactive-hover"
                onClick={() => setIsExpanded((value) => !value)}
                aria-expanded={isExpanded}
            >
                {changesTriggerContent}
            </button>
            {isExpanded && (
                <div
                    style={{
                        ...changedFilesPopoverStyle,
                        maxWidth: 'min(28rem, calc(100cqw - 4ch))',
                    }}
                    className={cn(
                        changedFilesPopoverClassName,
                        "absolute bottom-full mb-1 z-50",
                        align === 'end' ? 'right-0' : 'left-0',
                        "animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-2",
                        "duration-150"
                    )}
                >
                    <div className="flex items-center gap-1.5 px-2 py-1 typography-ui-label font-medium text-muted-foreground">
                        Changed files
                        <span className="typography-meta tabular-nums">{changes.length}</span>
                    </div>
                    <div className="max-h-[260px] overflow-y-auto">
                        {changes.map((change) => <PendingChangeRow key={change.path} change={change} onOpen={() => openChange(change)} />)}
                    </div>
                </div>
            )}
        </div>
    );
});

PendingChangesBar.displayName = 'PendingChangesBar';
