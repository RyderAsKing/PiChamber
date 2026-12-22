import React from 'react';

import { WorkerHighlightedCode } from '@/components/code/WorkerHighlightedCode';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { JsonTreeViewer } from '@/components/ui/JsonTreeViewer';
import { toast } from '@/components/ui';
import { copyTextToClipboard } from '@/lib/clipboard';
import { cn } from '@/lib/utils';
import { JsonSummaryView } from './JsonSummaryView';
import { CODE_TAG_PROPS, TOOL_COLLAPSED_CUSTOM_STYLE } from './toolPartStyles';

const VIEWS = [
    { id: 'summary', icon: 'list-unordered', label: 'Show navigable JSON' },
    { id: 'formatted', icon: 'node-tree', label: 'Show formatted JSON' },
    { id: 'raw', icon: 'code-box', label: 'Show raw JSON' },
] as const;
const BUTTON_CLASS = 'h-6 w-6 rounded-md text-muted-foreground hover:text-foreground';

export const JsonOutput: React.FC<{ data: object; source: string }> = ({ data, source }) => {
    const [view, setView] = React.useState<(typeof VIEWS)[number]['id']>('summary');
    const [copied, setCopied] = React.useState(false);

    const copy = async () => {
        if (!(await copyTextToClipboard(source)).ok) {
            toast.error('Failed to copy output');
            return;
        }
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
    };
    const copyLabel = copied ? 'Copied output' : 'Copy output';

    return (
        <div className="tool-output-surface relative w-full min-w-0 rounded-xl p-2">
            <div className="absolute right-2 top-2 z-10 flex items-center gap-1">
                {VIEWS.map(({ id, icon, label }) => (
                    <Button
                        key={id}
                        variant="ghost"
                        size="icon"
                        className={cn(BUTTON_CLASS, view === id && 'bg-[var(--interactive-selection)] text-[var(--interactive-selection-foreground)]')}
                        onClick={() => setView(id)}
                        aria-label={label}
                        title={label}
                    >
                        <Icon name={icon} className="h-3.5 w-3.5" />
                    </Button>
                ))}
                <Button variant="ghost" size="icon" className={BUTTON_CLASS} onClick={() => void copy()} aria-label={copyLabel} title={copyLabel}>
                    <Icon name={copied ? 'check' : 'file-copy'} className="h-3.5 w-3.5" />
                </Button>
            </div>
            {view === 'summary' ? <JsonSummaryView data={data} /> : null}
            {view === 'formatted' ? <JsonTreeViewer data={data} initiallyExpandedDepth={1} maxHeight="400px" /> : null}
            {view === 'raw' ? (
                <div className="typography-code pr-12 text-muted-foreground">
                    <WorkerHighlightedCode language="json" code={source} style={TOOL_COLLAPSED_CUSTOM_STYLE} codeStyle={CODE_TAG_PROPS.style} wrap />
                </div>
            ) : null}
        </div>
    );
};
