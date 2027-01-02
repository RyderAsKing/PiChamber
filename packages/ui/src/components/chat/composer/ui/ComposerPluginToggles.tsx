import React from 'react';

import { useMobileAppActions } from '@/apps/mobileAppContext';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MobileOverlayPanel } from '@/components/ui/MobileOverlayPanel';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { controlOpensList, nextControlValue, optionLabel } from '@/plugins/extensionControls';
import type { ComposerTarget } from '@/plugins/sessionStore';
import { useExtensionItems, usePluginItems, type ComposerItem } from '@/plugins/useComposerItems';
import { useUIStore } from '@/stores/useUIStore';
import { COMPOSER_ICON_CLASS, composerIconButtonClass } from './footerControls';

interface ComposerPluginTogglesProps {
  directory?: string | null;
  /** What a switch changes: the open session or the new-session draft. */
  target: ComposerTarget;
  isMobile: boolean;
  className?: string;
}
interface ItemsProps {
  /** The switches of plugins, then the controls of Pi extensions. */
  plugins: ComposerItem[];
  extensions: ComposerItem[];
  className?: string;
}

/** `Mode: Balance` for a cycle, the label otherwise. */
const nameOf = ({ control, shown }: ComposerItem): string => {
  const option = optionLabel(control, shown);
  return option ? `${control.label}: ${option}` : control.label;
};

/** The tooltip's second line: what the session uses, or what a click does. */
const hintOf = ({ control, shown, defaultOn }: ComposerItem): string => {
  if (defaultOn !== undefined) {
    const here = shown ? 'On for this session' : 'Off for this session';
    return shown === defaultOn ? here : `${here}, ${defaultOn ? 'on' : 'off'} by default`;
  }
  if (control.kind === 'toggle') return shown ? 'On. Click to turn off' : 'Off. Click to turn on';
  if (control.kind === 'action') return `Runs /${control.command}`;
  if (control.kind === 'menu') return '';
  if (controlOpensList(control)) return 'Click to choose';
  const next = optionLabel(control, nextControlValue(control, shown));
  return next ? `Next: ${next}` : '';
};

/** What fits: every pill with its label, with icons in place of labels, or one button for them all. */
type Fit = 'labels' | 'icons' | 'button';
const FITS: Fit[] = ['labels', 'icons', 'button'];

/**
 * Desktop pills show their labels while they fit and drop to icons (the
 * label stays in the tooltip and the accessible name) when the footer is
 * narrow, for example beside an open panel. Where not even those fit, as in
 * VS Code's side bar, they fold into the phones' button. Each step is undone
 * only once the room it needed is free again.
 */
function useFit(contents: string) {
  const outerRef = React.useRef<HTMLDivElement>(null);
  const innerRef = React.useRef<HTMLDivElement>(null);
  const [fit, setFit] = React.useState<Fit>('labels');

  React.useLayoutEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    /** The room each dropped step needed. */
    const needed: number[] = [];
    setFit('labels');
    if (!outer || !inner) return;
    const measure = () => {
      // What is drawn now, which a step just taken may not be yet.
      if (inner.dataset.fit !== FITS[needed.length]) return;
      if (needed.length > 0 && outer.clientWidth >= needed[needed.length - 1]) needed.pop();
      else if (needed.length < FITS.length - 1 && inner.offsetWidth > outer.clientWidth + 1) needed.push(inner.offsetWidth);
      else return;
      setFit(FITS[needed.length]);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(outer);
    observer.observe(inner);
    measure();
    return () => observer.disconnect();
  }, [contents]);

  return { outerRef, innerRef, fit };
}

/** A menu's items, or a long cycle's options with the current one checked. */
function ControlList({ control, shown, choose }: ComposerItem) {
  return (
    <DropdownMenuContent side="top" align="start" className="min-w-44 max-w-72">
      {control.kind === 'menu' ? control.items.map((entry, index) => (entry.separator ? (
        <DropdownMenuSeparator key={`separator-${index}`} />
      ) : (
        <DropdownMenuItem key={entry.id} disabled={entry.disabled} onSelect={() => choose(entry.id)} className="flex-col items-start gap-0">
          <span>{entry.label}</span>
          {entry.description ? <span className="text-pretty typography-meta text-muted-foreground">{entry.description}</span> : null}
        </DropdownMenuItem>
      ))) : null}
      {control.kind === 'cycle' ? (
        <DropdownMenuRadioGroup value={shown ?? ''} onValueChange={choose}>
          {control.options.map(({ value, label }) => <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      ) : null}
    </DropdownMenuContent>
  );
}

/**
 * One desktop pill. A toggle, action or short cycle acts on click; a menu or
 * a cycle past 3 options opens its list and shows a chevron, so the pill
 * tells which it does.
 */
function ControlPill({ item, compact }: { item: ComposerItem; compact: boolean }) {
  const { control, shown, busy, icon, choose } = item;
  const isToggle = control.kind === 'toggle';
  const opensList = controlOpensList(control);
  // Without an icon there is nothing to shrink to, so the label stays.
  const iconOnly = compact && icon !== null;
  const hint = hintOf(item);
  const pill = (
    <button
      type="button"
      aria-pressed={isToggle ? shown === true : undefined}
      aria-label={nameOf(item)}
      // Stays focusable while a click lands, so keyboard focus is kept.
      aria-disabled={busy || undefined}
      onClick={opensList || busy ? undefined : () => choose(nextControlValue(control, shown))}
      className={cn(
        'flex h-6 min-w-0 shrink-0 items-center justify-center gap-1.5 rounded-full transition-colors',
        'focus:outline-none focus-visible:bg-interactive-active focus-visible:text-foreground',
        iconOnly ? (opensList ? 'px-1.5' : 'w-6') : (opensList ? 'pl-2 pr-1.5' : 'px-2'),
        // No border: on is a tinted fill and primary text, off is plain text
        // dimmer than the muted controls beside it. A cycle or action has no
        // off state: it reads like the footer's model and thinking controls.
        !isToggle && 'bg-transparent text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
        isToggle && !shown && 'bg-transparent text-subtle-foreground hover:bg-interactive-hover hover:text-muted-foreground',
        isToggle && shown && [
          'bg-[color-mix(in_srgb,var(--primary-base)_10%,var(--background))] text-[var(--primary-base)]',
          'hover:bg-[color-mix(in_srgb,var(--primary-base)_16%,var(--background))]',
          'dark:bg-[color-mix(in_srgb,var(--primary-base)_16%,transparent)]',
          'dark:hover:bg-[color-mix(in_srgb,var(--primary-base)_22%,transparent)]',
        ],
      )}
      data-extension-control={control.id}
    >
      {icon ? <Icon name={icon} className="size-3.5 shrink-0" /> : null}
      {iconOnly ? null : (
        <span className="typography-meta whitespace-nowrap font-normal">{optionLabel(control, shown) ?? control.label}</span>
      )}
      {opensList ? <Icon name="arrow-down-s" className="-ml-0.5 size-3.5 shrink-0" /> : null}
    </button>
  );
  return (
    <Tooltip delayDuration={600}>
      {opensList ? (
        <DropdownMenu>
          <TooltipTrigger asChild><DropdownMenuTrigger asChild disabled={busy}>{pill}</DropdownMenuTrigger></TooltipTrigger>
          <ControlList {...item} />
        </DropdownMenu>
      ) : <TooltipTrigger asChild>{pill}</TooltipTrigger>}
      <TooltipContent side="top" align="center">
        <span className="block typography-meta">{control.description ?? nameOf(item)}</span>
        {hint ? <span className="block typography-meta text-muted-foreground">{hint}</span> : null}
      </TooltipContent>
    </Tooltip>
  );
}

function ControlPills({ plugins, extensions, className }: ItemsProps) {
  const items = [...plugins, ...extensions];
  const { outerRef, innerRef, fit } = useFit(items.map(({ key }) => key).join());
  return (
    // Takes the footer's free space, so it can tell when the labels no longer
    // fit, while reserving an unscaled 36px folded ControlSheet button slot
    // (matching mobile.css's literal 36px touch-target floor even at reduced
    // spacing density, where `min-w-9` scales down with `--padding-scale`) so
    // the shrinking model picker never crowds or clips it against Send.
    <div ref={outerRef} className={cn('ml-1.5 flex min-w-[36px] flex-1 overflow-x-clip', className)}>
      {/* An off pill shows no edge, only its label, so spacing is set between
          labels: the footer's gap and `ml-1.5` before the first, then each
          pill's 8px padding on both sides plus `gap-x-1`, about as far apart
          as model and thinking. */}
      <div ref={innerRef} data-fit={fit} className={cn('flex w-max shrink-0 items-center gap-x-1', fit === 'button' && 'ml-auto')}>
        {fit === 'button'
          ? <ControlSheet plugins={plugins} extensions={extensions} isPhone={false} />
          : items.map((item) => <ControlPill key={item.key} item={item} compact={fit === 'icons'} />)}
      </div>
    </div>
  );
}

const ROW = 'flex min-w-0 items-center gap-3';

function RowText({ label, note, className }: { label: string; note?: string | (string | undefined)[]; className?: string }) {
  return (
    <span className="min-w-0 flex-1">
      <span className={cn('block typography-ui-label text-foreground', className)}>{label}</span>
      {[note].flat().map((line) => (line
        ? <span key={line} className="mt-0.5 block text-pretty typography-meta text-muted-foreground">{line}</span>
        : null))}
    </span>
  );
}

/** One sheet row: a switch, a row of options, a Run button, or a menu's items. Text only, so every row starts at the same edge. */
function ControlRow({ item: { control, shown, busy, defaultOn, choose }, onRun }: { item: ComposerItem; onRun: () => void }) {
  const { label, description } = control;
  const differs = defaultOn !== undefined && shown !== defaultOn;
  const text = (
    <RowText label={label} note={[description, differs ? `${defaultOn ? 'On' : 'Off'} by default` : undefined]} className="font-medium" />
  );
  // Running an action or menu command can open a dialog, panel, or notice in
  // the chat; close the sheet so its scrim never sits over what the command shows.
  const run = (name: string, value?: string, disabled = false) => (
    <Button
      variant="outline"
      size="sm"
      disabled={busy || disabled}
      aria-label={`Run ${name}`}
      onClick={() => {
        onRun();
        choose(value);
      }}
    >
      {'Run'}
    </Button>
  );
  if (control.kind === 'toggle') {
    return (
      <label className={cn(ROW, 'cursor-pointer')}>
        {text}
        <Switch checked={shown === true} disabled={busy} ariaLabel={label} onChange={choose} />
      </label>
    );
  }
  if (control.kind === 'action') return <div className={ROW}>{text}{run(label)}</div>;
  return (
    <>
      {text}
      {control.kind === 'menu' ? (
        // Each item reads like an action row, with its description (touch has no tooltips to carry it).
        <div role="group" aria-label={label} className="mt-1.5 flex flex-col">
          {control.items.map((entry, index) => (entry.separator ? (
            <span key={`separator-${index}`} aria-hidden="true" className="my-1 h-px bg-border/60" />
          ) : (
            <div key={entry.id} className={cn(ROW, 'py-1.5')}>
              <RowText label={entry.label} note={entry.description} className={entry.disabled ? 'opacity-60' : undefined} />
              {run(entry.label, entry.id, entry.disabled)}
            </div>
          )))}
        </div>
      ) : (
        <div role="group" aria-label={label} className="mt-2.5 flex flex-wrap gap-1.5">
          {control.options.map((option) => (
            <Button
              key={option.value}
              variant="chip"
              size="sm"
              aria-pressed={shown === option.value}
              aria-disabled={busy || undefined}
              onClick={busy ? undefined : () => choose(option.value)}
            >
              {option.label}
            </Button>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * Phones and very narrow windows: one sliders button beside Send, styled like the footer's other icon
 * buttons, that opens a sheet with a row per control. The footer strip has no
 * room for a pill each, and touch has no tooltips to explain bare icons.
 */
function ControlSheet({ plugins, extensions, className, isPhone = true }: ItemsProps & { isPhone?: boolean }) {
  const mobileActions = useMobileAppActions();
  const [open, setOpen] = React.useState(false);
  const summary = [...plugins, ...extensions]
    .map((item) => (item.control.kind === 'toggle' ? `${item.control.label} ${item.shown ? 'on' : 'off'}` : nameOf(item)))
    .join(', ');
  // The button looks the same whatever is on, except for a dot while this
  // session differs from the defaults, so a changed session is noticed.
  const changed = plugins.some(({ shown, defaultOn }) => shown !== defaultOn);
  const openSettings = () => {
    setOpen(false);
    useUIStore.getState().setSettingsPage('plugins');
    if (mobileActions) mobileActions.openSettings('plugins');
    else useUIStore.getState().setSettingsDialogOpen(true);
  };
  const section = (says: string, items: ComposerItem[]) => (items.length > 0 ? (
    <>
      <p className="px-4 pt-3 pb-1 text-pretty typography-meta text-muted-foreground">{says}</p>
      <ul className="divide-y divide-border/60">
        {items.map((item) => (
          <li key={item.key} className="min-w-0 px-4 py-3.5">
            <ControlRow item={item} onRun={() => setOpen(false)} />
          </li>
        ))}
      </ul>
    </>
  ) : null);

  return (
    <>
      <button
        type="button"
        aria-label={`Composer controls: ${summary}${changed ? ', changed for this session' : ''}`}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        // Like Attach: keep the tap from dismissing the keyboard, whose
        // relayout on Android can move the button mid-tap.
        onMouseDown={(event) => event.preventDefault()}
        onPointerDownCapture={(event) => { if (event.pointerType === 'touch') event.preventDefault(); }}
        className={cn(composerIconButtonClass(isPhone), 'relative', className)}
      >
        <Icon name="equalizer" className={COMPOSER_ICON_CLASS} />
        {changed ? <span aria-hidden="true" className="absolute right-1 top-1 size-1.5 rounded-full bg-[var(--primary-base)]" /> : null}
      </button>
      <MobileOverlayPanel
        open={open}
        title="Composer controls"
        onClose={() => setOpen(false)}
        footer={plugins.length > 0 ? (
          <Button variant="ghost" size="sm" className="w-full justify-center" onClick={openSettings}>{'Plugin settings'}</Button>
        ) : undefined}
      >
        {section('These switches change this session only. New sessions start with their defaults.', plugins)}
        {section('From your Pi extensions. Each runs the extension\'s own command.', extensions)}
      </MobileOverlayPanel>
    </>
  );
}

function ComposerControls({ directory, target, isMobile, className }: ComposerPluginTogglesProps) {
  const plugins = usePluginItems(directory, target);
  const extensions = useExtensionItems(directory, target);
  if (plugins.length + extensions.length === 0) return null;
  const Controls = isMobile ? ControlSheet : ControlPills;
  return <Controls plugins={plugins} extensions={extensions} className={className} />;
}

/**
 * The `composer.toggles` plugin slot: a switch per toggle an enabled plugin
 * declares, then the controls the session's Pi extensions declare
 * (`pichamber.control`). Drawn by the host so every one looks and behaves the
 * same: a pill each on desktop, one button and a sheet on phones. Another
 * session or draft starts with no click on its way.
 */
export function ComposerPluginToggles(props: ComposerPluginTogglesProps) {
  const { target } = props;
  return <ComposerControls key={target.kind === 'session' ? target.sessionId : target.kind === 'draft' ? target.draftId : ''} {...props} />;
}
