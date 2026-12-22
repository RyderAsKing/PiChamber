import React from 'react';
import { useMobileAppActions } from '@/apps/mobileAppContext';
import { WorkerHighlightedCode } from '@/components/code/WorkerHighlightedCode';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import {
    buildNewFilePatch,
    describeToolCall,
    formatToolInput,
    getFirstChangedLine,
    getToolInput,
    getToolPatch,
    getToolPath,
    isFileEditTool,
    isShellTool,
    parseJsonOutput,
} from '@/lib/chat/tools';
import type { ToolPart } from '@/lib/chat/types';
import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import { useUIStore } from '@/stores/useUIStore';
import { DiffViewToggle, type DiffViewMode } from '../DiffViewToggle';
import { JsonOutput } from './JsonOutput';
import { openToolFile } from './openToolFile';
import { PlainDiffFallback } from './PlainDiffFallback';
import { ToolPath, ToolScrollableSection } from './ToolPartChrome';
import { lastOutputLines, renderTerminalOutput } from './toolOutput';
import { CODE_TAG_PROPS, TOOL_COLLAPSED_CUSTOM_STYLE } from './toolPartStyles';

// The only piece of a tool row that needs the diff and highlighting stack, so
// it loads with the first diff opened. The plain patch shows meanwhile.
const LazyToolPartDiffPreview = lazyWithChunkRecovery(() => import('./ToolPartDiffPreview'));

const FileChange: React.FC<{ path: string; displayPath: string; patch: string; directory: string }> = ({
    path, displayPath, patch, directory,
}) => {
    const mobileActions = useMobileAppActions();
    const [mode, setMode] = React.useState<DiffViewMode>('unified');
    const canDraw = /^@@ -\d/m.test(patch);
    const openDiff = () => {
        if (mobileActions) mobileActions.openChanges({ diffPath: displayPath });
        else useUIStore.getState().openContextDiff(directory, displayPath);
    };
    const actions = [
        { label: 'Open file at first change', icon: 'file-edit', run: () => void openToolFile(directory, path, getFirstChangedLine(patch) ?? 1, mobileActions) },
        { label: 'Open file diff', icon: 'git-pull-request', run: openDiff },
    ] as const;

    return (
        <ToolScrollableSection className="p-1">
            <div className="mb-1 flex min-w-0 items-center gap-1 px-2 py-1">
                <div className="flex min-w-0 flex-1"><ToolPath path={displayPath} /></div>
                {canDraw ? <DiffViewToggle mode={mode} onModeChange={setMode} className="h-6 w-6 shrink-0" /> : null}
                {actions.map(({ label, icon, run }) => (
                    <Button
                        key={label}
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
                        onClick={run}
                        aria-label={label}
                        title={label}
                    >
                        <Icon name={icon} className="h-3.5 w-3.5" />
                    </Button>
                ))}
            </div>
            {canDraw ? (
                <React.Suspense fallback={<PlainDiffFallback diff={patch} />}>
                    <LazyToolPartDiffPreview diff={patch} diffViewMode={mode} />
                </React.Suspense>
            ) : <PlainDiffFallback diff={patch} />}
        </ToolScrollableSection>
    );
};

const ToolOutput: React.FC<{ output: string; isShell: boolean; isRunning: boolean }> = ({ output, isShell, isRunning }) => {
    const text = React.useMemo(() => (isShell && !isRunning ? renderTerminalOutput(output) : output), [isRunning, isShell, output]);
    const data = React.useMemo(() => (isRunning ? undefined : parseJsonOutput(text)), [isRunning, text]);

    if (!text.trim()) return <div className="px-2 typography-meta text-subtle-foreground">No output produced</div>;
    if (isRunning) {
        return (
            <ToolScrollableSection className="max-h-64 rounded-none p-1" followKey={text}>
                <pre className="m-0 whitespace-pre-wrap break-words typography-code text-muted-foreground" style={TOOL_COLLAPSED_CUSTOM_STYLE}>
                    {lastOutputLines(text)}
                </pre>
            </ToolScrollableSection>
        );
    }
    return (
        <ToolScrollableSection className={isShell ? 'max-h-[46vh] rounded-none p-1' : 'p-1'}>
            {data ? <JsonOutput key={text} data={data} source={text} /> : (
                <div className="typography-code text-muted-foreground">
                    <WorkerHighlightedCode
                        language={isShell ? 'bash' : 'text'}
                        code={text}
                        style={TOOL_COLLAPSED_CUSTOM_STYLE}
                        codeStyle={CODE_TAG_PROPS.style}
                        wrap
                    />
                </div>
            )}
        </ToolScrollableSection>
    );
};

/** What an open tool row shows: what the tool was asked, what it answered, and why it failed. */
export const ToolExpandedContent: React.FC<{ part: ToolPart; toolName: string; directory: string }> = ({
    part, toolName, directory,
}) => {
    const { status, error } = part.state ?? {};
    const input = getToolInput(part);
    const output = typeof part.state?.output === 'string' ? part.state.output : '';
    const isShell = isShellTool(toolName);
    const isEdit = isFileEditTool(toolName);
    const content = toolName === 'write' && typeof input.content === 'string' ? input.content : '';
    const patch = !isEdit ? '' : content.trim() ? buildNewFilePatch(getToolPath(part), content) : getToolPatch(part);
    const inputText = isEdit ? '' : isShell && typeof input.command === 'string' ? input.command : formatToolInput(input);

    return (
        <div className="oc-tool-expanded-body relative space-y-2 py-2 pl-4 pr-2">
            {inputText.trim() ? (
                <ToolScrollableSection className={isShell ? 'tool-input-surface max-h-60 rounded-none p-0' : 'tool-input-surface max-h-60'}>
                    {isShell ? (
                        <pre className="tool-input-text m-0 whitespace-pre-wrap break-words p-0 typography-code text-muted-foreground">{inputText}</pre>
                    ) : (
                        <blockquote className="tool-input-text whitespace-pre-wrap break-words typography-meta italic text-subtle-foreground">{inputText}</blockquote>
                    )}
                </ToolScrollableSection>
            ) : null}
            {patch ? (
                <FileChange path={getToolPath(part)} displayPath={describeToolCall(part, directory).path ?? 'Diff'} patch={patch} directory={directory} />
            ) : status === 'completed' || (isShell && output.trim()) ? (
                <ToolOutput output={output} isShell={isShell} isRunning={status === 'running'} />
            ) : null}
            {status === 'error' && error ? (
                <div>
                    <div className="mb-1 typography-meta font-medium text-subtle-foreground">Error:</div>
                    <div className="rounded-xl border border-[var(--status-error-border)] bg-[var(--status-error-background)] p-2 typography-meta text-[var(--status-error)]">
                        {error}
                    </div>
                </div>
            ) : null}
        </div>
    );
};
