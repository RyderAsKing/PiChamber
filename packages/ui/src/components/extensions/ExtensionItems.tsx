import * as React from 'react';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { WorkingLabel, WorkingMark } from '@/components/ui/WorkingMark';
import { useProviderLogo } from '@/hooks/useProviderLogo';
import type { ExtensionItem, ExtensionItemIcon, ExtensionItemState } from '@/lib/pi/extension-blocks';
import { cn } from '@/lib/utils';
import { isKnownIcon } from './knownIcon';
import { toneTextClasses } from './tones';


const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]';

const itemLabel = (item: ExtensionItem) => {
    const name = item.number !== undefined ? `${item.title}, ${item.number}` : item.title;
    return item.status ? `${name}: ${item.status.label}` : name;
};

const STATE_ICON: Record<Exclude<ExtensionItemState, 'working'>, IconName> = {
    done: 'check',
    failed: 'close-circle',
    waiting: 'time',
    stopped: 'forbid',
};

/** Work in progress reads like the agent's own working line: muted, never a status colour. */
const statusTone = (status: NonNullable<ExtensionItem['status']>) => (
    status.state === 'working' ? 'text-muted-foreground' : toneTextClasses[status.tone]
);

/** The state's icon (the working mark while working), or a dot in the status tone when the status has no state. */
const StatusMark: React.FC<{ status: NonNullable<ExtensionItem['status']> }> = ({ status }) => {
    if (status.state === 'working') return <WorkingMark size="sm" className="size-3.5" />;
    if (status.state) return <Icon name={STATE_ICON[status.state]} aria-hidden="true" className="size-3.5 shrink-0" />;
    return <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />;
};

/** The status word, shimmering while working. */
const StatusWord: React.FC<{ status: NonNullable<ExtensionItem['status']> }> = ({ status }) => (
    status.state === 'working' ? <WorkingLabel text={status.label} /> : <>{status.label}</>
);

/** The status word in its tone, after its mark. */
export const ItemStatus: React.FC<{ status: NonNullable<ExtensionItem['status']> }> = ({ status }) => (
    <span className={cn('inline-flex min-w-0 shrink-0 items-center gap-1.5 typography-micro font-medium', statusTone(status))}>
        <StatusMark status={status} />
        <StatusWord status={status} />
    </span>
);

/**
 * An item's tile: a provider's logo, or a named icon. A provider without a
 * logo shows its first letter; an icon this build does not have shows none.
 */
export const ItemTile: React.FC<{ icon: ExtensionItemIcon; size?: 'lg' | 'sm' | 'xs' }> = ({ icon, size = 'sm' }) => {
    const providerId = 'provider' in icon ? icon.provider : '';
    const { src, hasLogo, onError } = useProviderLogo(providerId || null);
    const name = 'name' in icon ? icon.name : undefined;
    if (!providerId && !isKnownIcon(name)) return null;
    const showLogo = Boolean(providerId) && hasLogo && Boolean(src);
    return (
        <span
            aria-hidden="true"
            className={cn(
                'flex shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background',
                size === 'lg' ? 'size-9' : size === 'sm' ? 'size-7' : 'size-5 rounded-md',
            )}
        >
            {showLogo ? (
                <img
                    src={src ?? undefined}
                    alt=""
                    draggable={false}
                    onError={onError}
                    className={cn('object-contain dark:invert', size === 'lg' ? 'size-5' : size === 'sm' ? 'size-4' : 'size-3')}
                />
            ) : providerId ? (
                <span className="typography-micro font-medium uppercase text-muted-foreground">{providerId.charAt(0)}</span>
            ) : isKnownIcon(name) ? (
                <Icon name={name} className={cn('text-muted-foreground', size === 'lg' ? 'size-5' : size === 'sm' ? 'size-4' : 'size-3')} />
            ) : null}
        </span>
    );
};

/** The item's number, then its title. */
const ItemTitle: React.FC<{ item: ExtensionItem; className?: string }> = ({ item, className }) => (
    <span className={cn('flex min-w-0 items-baseline gap-1.5', className)}>
        {item.number !== undefined ? (
            <span className="shrink-0 typography-micro tabular-nums text-subtle-foreground">{item.number}</span>
        ) : null}
        <span className="truncate typography-ui-label font-medium text-foreground">{item.title}</span>
    </span>
);

/** A thin bar for an item's 0..1 progress. */
const ItemProgress: React.FC<{ value: number; label: string }> = ({ value, label }) => {
    const percent = Math.round(value * 100);
    return (
        <span
            role="progressbar"
            aria-label={label}
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
            className="block h-1 w-full overflow-hidden rounded-full bg-interactive-hover"
        >
            {/* Scaled, not resized: a transform animates without layout. */}
            <span
                className="block h-full w-full origin-left rounded-full bg-primary transition-transform duration-300 motion-reduce:transition-none"
                style={{ transform: `scaleX(${percent / 100})` }}
            />
        </span>
    );
};

/**
 * One item as a card: its tile beside the number and title, description, the
 * current step, then status and meta along the foot.
 */
export const ItemCard: React.FC<{ item: ExtensionItem; onOpen?: () => void }> = ({ item, onOpen }) => {
    const body = (
        <>
            <span className="flex min-w-0 items-start gap-2.5 px-3 pb-2.5 pt-3">
                {item.icon ? <ItemTile icon={item.icon} /> : null}
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <ItemTitle item={item} />
                    {item.description ? (
                        <span className="line-clamp-2 break-words text-pretty typography-meta text-muted-foreground">{item.description}</span>
                    ) : null}
                    {item.step ? (
                        <span className="truncate font-mono typography-micro text-subtle-foreground">{item.step}</span>
                    ) : null}
                    {item.progress !== undefined ? <ItemProgress value={item.progress} label={`${item.title} progress`} /> : null}
                </span>
            </span>
            {item.status || item.meta ? (
                <span className="mt-auto flex min-w-0 items-center gap-2 border-t border-border/60 px-3 py-2">
                    {item.status ? <ItemStatus status={item.status} /> : null}
                    {item.meta ? (
                        <span className="ml-auto min-w-0 truncate typography-micro tabular-nums text-subtle-foreground">{item.meta}</span>
                    ) : null}
                </span>
            ) : null}
        </>
    );
    const cardClass = 'flex min-w-0 flex-col rounded-xl border border-border/60 bg-[var(--surface-elevated)] text-left';
    if (!onOpen) return <div role="group" aria-label={itemLabel(item)} className={cardClass}>{body}</div>;
    return (
        <button
            type="button"
            onClick={onOpen}
            aria-label={itemLabel(item)}
            className={cn(cardClass, 'transition-colors hover:border-border hover:bg-interactive-hover', focusRing)}
        >
            {body}
        </button>
    );
};

/** One item on a line: status mark, tile, number and title, description, meta. */
export const ItemRow: React.FC<{ item: ExtensionItem; onOpen?: () => void }> = ({ item, onOpen }) => {
    const body = (
        <>
            <span className="flex w-full min-w-0 items-center gap-2">
                {item.status ? (
                    <span className={cn('inline-flex shrink-0', statusTone(item.status))}>
                        <StatusMark status={item.status} />
                    </span>
                ) : null}
                {item.icon ? <ItemTile icon={item.icon} size="xs" /> : null}
                <ItemTitle item={item} className="max-w-[45%] shrink-0" />
                <span className="min-w-0 flex-1 truncate typography-meta text-muted-foreground">
                    {item.description ?? item.step ?? ''}
                </span>
                {item.meta ? (
                    <span className="shrink-0 typography-micro tabular-nums text-subtle-foreground">{item.meta}</span>
                ) : item.status ? (
                    <span className={cn('shrink-0 typography-micro', statusTone(item.status))}><StatusWord status={item.status} /></span>
                ) : null}
            </span>
            {item.progress !== undefined ? <ItemProgress value={item.progress} label={`${item.title} progress`} /> : null}
        </>
    );
    const rowClass = 'flex w-full min-w-0 flex-col gap-1 rounded-md px-2 py-1.5 text-left';
    if (!onOpen) return <div role="group" aria-label={itemLabel(item)} className={rowClass}>{body}</div>;
    return (
        <button
            type="button"
            onClick={onOpen}
            aria-label={itemLabel(item)}
            className={cn(rowClass, 'hover:bg-interactive-hover', focusRing)}
        >
            {body}
        </button>
    );
};

/**
 * An item on its own: its tile, number and title with its status beside
 * them, then one line of facts (the item's meta unless `facts` is given).
 */
export const ItemDetailHeader: React.FC<{ item: ExtensionItem; facts?: string }> = ({ item, facts }) => {
    const line = facts ?? item.meta;
    return (
        <header className="flex min-w-0 items-start gap-3">
            {item.icon ? <ItemTile icon={item.icon} size="lg" /> : null}
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    <h2 className="min-w-0 text-balance break-words typography-ui-header font-semibold text-foreground">
                        {item.number !== undefined ? <span className="mr-1.5 font-normal tabular-nums text-subtle-foreground">{item.number}</span> : null}
                        {item.title}
                    </h2>
                    {item.status ? <ItemStatus status={item.status} /> : null}
                </div>
                {line ? <p className="truncate typography-micro tabular-nums text-muted-foreground">{line}</p> : null}
            </div>
        </header>
    );
};

/** An `items` block: rows, or cards side by side as space allows. */
export const ExtensionItems: React.FC<{
    layout: 'list' | 'cards';
    items: readonly ExtensionItem[];
    onOpenItem?: (item: ExtensionItem) => void;
    canOpenItem: (item: ExtensionItem) => boolean;
}> = ({ layout, items, onOpenItem, canOpenItem }) => {
    if (items.length === 0) return null;
    const openerFor = (item: ExtensionItem) => (onOpenItem && canOpenItem(item) ? () => onOpenItem(item) : undefined);
    if (layout === 'cards') {
        return (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-2">
                {items.map((item) => <ItemCard key={item.id} item={item} onOpen={openerFor(item)} />)}
            </div>
        );
    }
    return (
        <div className="-mx-2 flex flex-col">
            {items.map((item) => <ItemRow key={item.id} item={item} onOpen={openerFor(item)} />)}
        </div>
    );
};
