import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Icon } from '@/components/icon/Icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { dropdownMenuPopupClass } from '@/components/ui/dropdown-menu.styles';
import { nearestDiscreteIndex, thinkingLevelLabel } from '@/lib/pi/thinking';
import type { PiThinkingLevel } from '@/lib/pi/types';
import { cn } from '@/lib/utils';
import { composerLabelButtonClass } from './composer/ui/footerControls';

interface ThinkingLevelProps {
  levels: readonly PiThinkingLevel[];
  /** Undefined is Default: Pi decides. */
  value: PiThinkingLevel | undefined;
  onChange: (next: PiThinkingLevel | undefined) => void;
}

/** Half the track height (`h-5` = 20px) so ticks sit inside the rounded caps. */
const TRACK_INSET_PX = 10;

/** The slider alone, for a sheet or popover. */
export function ThinkingLevelPicker({ levels, value, onChange }: ThinkingLevelProps) {
  const trackRef = React.useRef<HTMLDivElement>(null);
  // While dragging, the thumb follows the pointer between the ticks.
  const [dragged, setDragged] = React.useState<number | null>(null);
  const options = [undefined, ...levels];
  const last = options.length - 1;
  const selected = Math.max(0, options.indexOf(value));
  const position = dragged ?? (last === 0 ? 0 : selected / last);

  const drag = (event: React.PointerEvent) => {
    const { left, width } = trackRef.current!.getBoundingClientRect();
    if (width <= 0) return;
    const ratio = Math.min(Math.max((event.clientX - left) / width, 0), 1);
    setDragged(ratio);
    const next = options[nearestDiscreteIndex(ratio, options.length)];
    if (next !== value) onChange(next);
  };
  const release = () => setDragged(null);

  const handleKeyDown = (event: React.KeyboardEvent) => {
    const next = {
      ArrowRight: selected + 1, ArrowUp: selected + 1, ArrowLeft: selected - 1, ArrowDown: selected - 1, Home: 0, End: last,
    }[event.key];
    if (next === undefined || next < 0 || next > last) return;
    event.preventDefault();
    if (next !== selected) onChange(options[next]);
  };

  return (
    <div className="w-full px-4 pb-2 pt-3.5" data-no-drawer-swipe="true">
      <div
        role="slider"
        tabIndex={0}
        aria-label="Thinking"
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={selected}
        aria-valuetext={thinkingLevelLabel(options[selected])}
        className="cursor-pointer touch-none select-none rounded-full px-4 py-1 outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]"
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag(event);
        }}
        onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) drag(event); }}
        onPointerUp={release}
        onLostPointerCapture={release}
        onKeyDown={handleKeyDown}
      >
        <div className="relative h-8">
          <div className="absolute inset-x-0 top-1/2 h-5 -translate-y-1/2 rounded-full bg-muted" />
          <div
            className="absolute left-0 top-1/2 h-5 -translate-y-1/2 rounded-full bg-primary"
            style={{ width: `calc(${TRACK_INSET_PX}px + (100% - ${TRACK_INSET_PX * 2}px) * ${position})` }}
          />
          <div ref={trackRef} className="absolute inset-y-0" style={{ left: TRACK_INSET_PX, right: TRACK_INSET_PX }}>
            {options.map((option, index) => (
              <div
                key={option ?? 'default'}
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute top-1/2 size-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full',
                  index <= selected ? 'bg-primary-foreground/50' : 'bg-foreground/35',
                )}
                style={{ left: `${last === 0 ? 50 : (index / last) * 100}%` }}
              />
            ))}
            {/* As wide as the track, so moving it by a share of its own width moves the thumb along the track. */}
            <div className="pointer-events-none absolute inset-x-0 top-1/2" style={{ transform: `translateX(${position * 100}%)` }}>
              <div className="absolute left-0 top-0 size-8 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground" />
            </div>
          </div>
        </div>
      </div>
      <div className="typography-micro mt-1.5 flex justify-between px-4 text-muted-foreground">
        <span>{thinkingLevelLabel(options[0])}</span>
        <span className="text-right">{thinkingLevelLabel(options[last])}</span>
      </div>
    </div>
  );
}

/** Names the thinking level, and opens its slider: in a popover, or through `onOpenSheet` on phones. */
export function ThinkingLevelControl({ levels, value, onChange, keepLabel, onOpenSheet }: ThinkingLevelProps & {
  keepLabel?: boolean;
  onOpenSheet?: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const label = thinkingLevelLabel(value);

  const trigger = (
    <button
      type="button"
      onClick={onOpenSheet}
      className={cn(
        'model-controls__variant-trigger',
        composerLabelButtonClass(Boolean(onOpenSheet)),
        // On phones the short level label stays whole; the model name beside
        // it truncates (and scrolls) first when the footer is tight.
        onOpenSheet && 'shrink-0',
        value ? 'text-foreground' : 'text-muted-foreground',
      )}
      aria-label={`Thinking: ${label}`}
    >
      <Icon name="brain-ai-3" className="size-3.5 shrink-0" />
      <span
        className={cn(
          'model-controls__variant-label typography-meta grid grid-cols-[minmax(0,1fr)] justify-items-start whitespace-nowrap font-normal',
          keepLabel ? 'min-w-max' : 'min-w-0',
          onOpenSheet && !keepLabel && 'max-w-[60px]',
        )}
      >
        {/* The label keeps the longest option's width only while the slider is
            open, so the popover stays put while dragging; closed, it hugs the
            label so controls after it (plugin toggles) keep an even gap. */}
        {open ? [undefined, ...levels].map((level) => (
          <span key={level ?? 'default'} className="invisible col-start-1 row-start-1" aria-hidden="true">{thinkingLevelLabel(level)}</span>
        )) : null}
        <span className="col-start-1 row-start-1 max-w-full truncate">{label}</span>
      </span>
    </button>
  );

  if (onOpenSheet) return trigger;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Tooltip delayDuration={600} {...(open ? { open: false } : {})}>
        <TooltipTrigger asChild>
          <Popover.Trigger render={trigger} />
        </TooltipTrigger>
        <TooltipContent side="top" align="center">Thinking: {label}</TooltipContent>
      </Tooltip>
      <Popover.Portal>
        <Popover.Positioner
          className="app-region-no-drag z-50"
          side="top"
          align="center"
          sideOffset={8}
          collisionPadding={8}
          collisionAvoidance={{ side: 'none', align: 'none', fallbackAxisSide: 'none' }}
        >
          <Popover.Popup className={cn(dropdownMenuPopupClass, 'max-h-none w-[min(17.5rem,calc(100vw-2rem))] bg-[var(--surface-elevated)] p-0')}>
            <ThinkingLevelPicker levels={levels} value={value} onChange={onChange} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
