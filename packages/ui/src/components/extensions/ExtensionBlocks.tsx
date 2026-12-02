import * as React from 'react';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import type { ExtensionBlock, ExtensionItem } from '@/lib/pi/extension-blocks';
import type { ExtensionUiComponentBody, ExtensionUiStep } from '@/lib/pi/extension-ui';
import { cn } from '@/lib/utils';
import { ExtensionActionRow } from './ExtensionActionButton';
import { ExtensionItems } from './ExtensionItems';
import { toneClasses, toneTextClasses } from './tones';

const ExtensionProgress: React.FC<{ label?: string; value: number; max: number }> = ({ label, value, max }) => {
    const clamped = Math.min(Math.max(value, 0), max);
    const percent = Math.round((clamped / max) * 100);
    return (
        <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate text-muted-foreground">{label ?? ''}</span>
                <span className="tabular-nums text-muted-foreground">{percent}%</span>
            </div>
            <div
                className="h-1.5 w-full overflow-hidden rounded-full bg-interactive-hover"
                role="progressbar"
                aria-valuenow={percent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={label ?? 'Progress'}
            >
                <div
                    className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-300 motion-reduce:transition-none"
                    style={{ transform: `scaleX(${percent / 100})` }}
                />
            </div>
        </div>
    );
};

/**
 * A run's steps, the way the Sub-agents run view lists them: tool calls in
 * muted mono, what the agent said in text, on a rule. A failed tool gets a
 * red mark (the text keeps its colour); the step in progress, the working
 * mark.
 */
const ExtensionSteps: React.FC<{ steps: readonly ExtensionUiStep[] }> = ({ steps }) => (
    <ol className="space-y-1.5 border-l border-border/60 pl-3">
        {steps.map((step, index) => (
            <li
                key={index}
                className={cn(
                    'flex min-w-0 items-baseline gap-1.5 break-words',
                    step.kind === 'tool'
                        ? 'typography-code font-mono text-muted-foreground'
                        : 'text-pretty typography-meta text-foreground',
                )}
            >
                {step.state === 'working' ? (
                    <WorkingMark size="sm" className="size-3 self-center" label="In progress" />
                ) : step.state === 'failed' ? (
                    <Icon name="close-circle" aria-label="Failed" className="size-3 shrink-0 self-center text-[var(--status-error)]" />
                ) : null}
                <span className="min-w-0 whitespace-pre-wrap">{step.text}</span>
            </li>
        ))}
    </ol>
);

/** The card components: what `pichamber.card` draws, and the same blocks in panels and tool views. */
export const ExtensionComponentBody: React.FC<{ component: ExtensionUiComponentBody; messageId: string }> = ({ component, messageId }) => {
    switch (component.component) {
        case 'markdown':
            return <MarkdownRenderer messageId={messageId} content={component.body} className="text-sm" />;
        case 'kv':
            return (
                <dl className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-3 gap-y-1.5 text-sm">
                    {component.rows.map((row, index) => (
                        <React.Fragment key={`${index}:${row.label}`}>
                            <dt className="truncate text-muted-foreground">{row.label}</dt>
                            <dd className={cn('break-words', toneTextClasses[row.tone ?? 'neutral'])}>
                                {row.value}
                            </dd>
                        </React.Fragment>
                    ))}
                </dl>
            );
        case 'list':
            return (
                <ul className="flex flex-col gap-1 text-sm">
                    {component.items.map((item, index) => (
                        <li key={`${index}:${item.label}`} className="flex items-baseline gap-2">
                            <span className="size-1.5 shrink-0 translate-y-[-1px] rounded-full bg-interactive-hover" />
                            <span className="font-medium">{item.label}</span>
                            {item.value && <span className="text-muted-foreground">{item.value}</span>}
                        </li>
                    ))}
                </ul>
            );
        case 'table':
            return (
                <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-sm">
                        <thead>
                            <tr>
                                {component.columns.map((column, index) => (
                                    <th key={`${index}:${column}`} className="border-b px-2 py-1.5 text-left font-medium text-muted-foreground">
                                        {column}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {component.rows.map((row, rowIndex) => (
                                <tr key={rowIndex}>
                                    {row.map((cell, cellIndex) => (
                                        <td key={cellIndex} className="border-b px-2 py-1.5 break-words">
                                            {cell}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            );
        case 'progress': {
            const max = component.max ?? 100;
            return <ExtensionProgress label={component.label} value={component.value} max={max > 0 ? max : 100} />;
        }
        case 'badges':
            return (
                <div className="flex flex-wrap gap-1.5">
                    {component.items.map((item, index) => (
                        <span
                            key={`${index}:${item.label}`}
                            className={cn('rounded-full px-2 py-0.5 text-xs font-medium', toneClasses[item.tone ?? 'neutral'])}
                        >
                            {item.label}
                        </span>
                    ))}
                </div>
            );
        case 'steps':
            return <ExtensionSteps steps={component.steps} />;
        case 'code':
            return (
                <pre className="max-h-80 overflow-auto rounded-md border border-border/40 bg-muted/40 p-2 font-mono text-xs leading-relaxed">
                    <code>{component.code}</code>
                </pre>
            );
        default:
            return null;
    }
};

interface ExtensionBlocksProps {
    blocks: readonly ExtensionBlock[];
    /** Session the buttons run their commands in. */
    sessionId?: string | null;
    /** Key for the markdown cache; unique per surface. */
    messageId: string;
    /** Called when a row is pressed. Rows are pressable only when this is set and `canOpenItem` allows. */
    onOpenItem?: (item: ExtensionItem) => void;
    /** Defaults to rows that have a detail view. */
    canOpenItem?: (item: ExtensionItem) => boolean;
    /** Draws every `items` block as rows, whatever its layout asks (a card in the chat has no room for cards). */
    itemLayout?: 'list';
    className?: string;
}

const hasDetail = (item: ExtensionItem) => Boolean(item.detail?.length);

/** A labelled group of blocks; folds when its `collapsed` prop asks. */
const ExtensionSection: React.FC<{
    block: Extract<ExtensionBlock, { component: 'section' }>;
    childProps: Omit<ExtensionBlocksProps, 'blocks'>;
}> = ({ block, childProps }) => {
    const foldable = block.collapsed !== undefined;
    const [collapsed, setCollapsed] = React.useState(block.collapsed === true);
    const heading = (
        <>
            <span className="typography-meta font-medium text-foreground">{block.title}</span>
            {block.count !== undefined ? (
                <span className="typography-micro tabular-nums text-subtle-foreground">{block.count}</span>
            ) : null}
        </>
    );
    return (
        <section aria-label={block.title} className="flex flex-col gap-2">
            {foldable ? (
                <button
                    type="button"
                    onClick={() => setCollapsed((value) => !value)}
                    aria-expanded={!collapsed}
                    className="-mx-1 flex items-baseline gap-2 rounded-md px-1 text-left hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]"
                >
                    <Icon
                        name={collapsed ? 'arrow-right-s' : 'arrow-down-s'}
                        aria-hidden="true"
                        className="size-3.5 shrink-0 self-center text-muted-foreground"
                    />
                    {heading}
                </button>
            ) : (
                <header className="flex items-baseline gap-2 px-0.5">{heading}</header>
            )}
            {collapsed ? null : <ExtensionBlocks {...childProps} blocks={block.blocks} />}
        </section>
    );
};

/**
 * Draws extension blocks: the card components, `section`, `items` and
 * `actions`. A component this build does not know draws one line, so the
 * rest still shows.
 */
export const ExtensionBlocks: React.FC<ExtensionBlocksProps> = (props) => {
    const { blocks, sessionId, messageId, onOpenItem, canOpenItem = hasDetail, itemLayout, className } = props;
    const childProps = { sessionId, messageId, onOpenItem, canOpenItem, itemLayout };
    return (
        <div className={cn('flex min-w-0 flex-col gap-3', className)}>
            {blocks.map((block, index) => {
                const key = `${index}:${block.component}`;
                switch (block.component) {
                    case 'section':
                        return <ExtensionSection key={key} block={block} childProps={childProps} />;
                    case 'items':
                        return (
                            <ExtensionItems
                                key={key}
                                layout={itemLayout ?? block.layout}
                                items={block.items}
                                onOpenItem={onOpenItem}
                                canOpenItem={canOpenItem}
                            />
                        );
                    case 'actions':
                        return <ExtensionActionRow key={key} actions={block.actions} sessionId={sessionId} />;
                    case 'unknown':
                        return (
                            <p key={key} className="typography-micro text-muted-foreground">
                                {`Needs a newer PiChamber to show "${block.name}"`}
                            </p>
                        );
                    default:
                        return <ExtensionComponentBody key={key} component={block} messageId={`${messageId}:${index}`} />;
                }
            })}
        </div>
    );
};
