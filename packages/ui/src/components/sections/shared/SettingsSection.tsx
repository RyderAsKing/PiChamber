import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Radio } from '@/components/ui/radio';
import { cn } from '@/lib/utils';
import { SettingsInfoHint } from './SettingsInfoHint';

type Node = React.ReactNode;

// Headings, by level. Use these instead of picking a size and colour again.
/** The page or detail pane: larger and quieter than a section's title. */
export const SETTINGS_PAGE_TITLE_CLASS = 'typography-settings-page-title text-foreground';
export const SETTINGS_SECTION_TITLE_CLASS = 'typography-settings-section-title text-foreground';
/** A group of controls inside a section. */
export const SETTINGS_GROUP_TITLE_CLASS = 'typography-settings-group-title text-foreground';
/** One field or control. */
export const SETTINGS_FIELD_LABEL_CLASS = 'typography-settings-field-label text-foreground';
/** Text under a page's or section's title. */
export const SETTINGS_DESCRIPTION_CLASS = 'typography-settings-description text-muted-foreground';
/** Text under a group's title or a field. */
export const SETTINGS_HELPER_CLASS = 'typography-meta text-muted-foreground';
/** Second line of a `SettingsListRow`, and text values at its end. */
export const SETTINGS_LIST_DETAIL_CLASS = 'typography-meta text-muted-foreground';

export const SETTINGS_SELECT_SIZE = 'settings' as const;
export const SETTINGS_SELECT_TRIGGER_CLASS = 'w-full min-w-40 max-w-48';
/** A reset or other icon button beside a control, as high as the control. */
export const SETTINGS_ICON_BUTTON_CLASS = 'h-8 w-8 px-0 text-muted-foreground hover:text-foreground';
/** A control and its reset button, and the control in it. */
export const SETTINGS_CONTROL_CLUSTER_CLASS = 'w-full max-w-[24rem]';
export const SETTINGS_CLUSTER_CONTROL_CLASS = 'min-w-0 flex-1';
/** A number stepper, its unit and its reset. The stepper must not grow, or its buttons stretch unevenly. */
export const SETTINGS_NUMBER_STEPPER_ROW_CLASS = 'flex w-full min-w-0 items-center gap-2';
export const SETTINGS_NUMBER_UNIT_CLASS = 'typography-meta shrink-0 text-muted-foreground tabular-nums';
export const SETTINGS_FIELDS_STACK_CLASS = 'space-y-3.5';
/** Checkboxes or radios under each other. */
export const SETTINGS_OPTION_STACK_CLASS = 'space-y-1.5';

const isText = (node: Node): node is string | number => typeof node === 'string' || typeof node === 'number';

/** Helper text behind an info icon. */
const Info: React.FC<{ children: Node }> = ({ children }) => (children != null ? <SettingsInfoHint>{children}</SettingsInfoHint> : null);

const Helper: React.FC<{ children: Node; className?: string }> = ({ children, className }) => (
  children != null ? <p className={cn(SETTINGS_HELPER_CLASS, className)}>{children}</p> : null
);

const FieldLabel: React.FC<{ info: Node; children: Node }> = ({ info, children }) => (
  <div className="flex items-center gap-1.5">
    <div className={SETTINGS_FIELD_LABEL_CLASS}>{children}</div>
    <Info>{info}</Info>
  </div>
);

/** What every titled block takes. `settingsItem` is its name in the settings search. */
interface BlockProps {
  children: Node;
  className?: string;
  settingsItem?: string;
}

/** A section of a settings page: its header, and a line above unless it comes first. */
export const SettingsSection: React.FC<BlockProps & {
  title?: Node;
  description?: Node;
  /** A badge beside the title. */
  titleAccessory?: Node;
  info?: Node;
  /** At the right of the header. */
  headerAction?: Node;
  /** `false` for the first section under the page's header. */
  divider?: boolean;
  contentClassName?: string;
}> = ({ title, description, titleAccessory, info, headerAction, children, divider = true, className, contentClassName, settingsItem }) => (
  <section data-settings-item={settingsItem} className={cn('space-y-4', divider ? 'border-t border-border/60 py-6' : 'pb-6', className)}>
    {title != null || description != null || headerAction != null ? (
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          {title != null ? (
            <div className="flex items-center gap-2">
              {isText(title) ? <h2 className={SETTINGS_SECTION_TITLE_CLASS}>{title}</h2> : title}
              {titleAccessory}
              <Info>{info}</Info>
            </div>
          ) : null}
          {description != null ? <div className={SETTINGS_DESCRIPTION_CLASS}>{description}</div> : null}
        </div>
        {headerAction ? <div className="shrink-0">{headerAction}</div> : null}
      </div>
    ) : null}
    <div className={contentClassName}>{children}</div>
  </section>
);

/** Two columns where there is room. */
export const SettingsTwoColumn: React.FC<{ children: Node; className?: string }> = ({ children, className }) => (
  <div className={cn('grid grid-cols-1 gap-6 @3xl:grid-cols-2 @3xl:gap-10', className)}>{children}</div>
);

/** A titled group of controls inside a section. */
export const SettingsControlGroup: React.FC<BlockProps & { title: Node; description?: Node; info?: Node; contentClassName?: string }> = ({
  title, description, info, children, className, contentClassName, settingsItem,
}) => (
  <div data-settings-item={settingsItem} className={cn('space-y-2', className)}>
    <div className="space-y-0.5">
      <div className="flex items-center gap-1.5">
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{title}</h3>
        <Info>{info}</Info>
      </div>
      <Helper>{description}</Helper>
    </div>
    <div className={contentClassName}>{children}</div>
  </div>
);

interface FieldProps extends BlockProps {
  label: Node;
  description?: Node;
  info?: Node;
  controlClassName?: string;
}

/** A label above its control. In a `SettingsTwoColumn` use this: `SettingsFieldRow` is too wide for half a page. */
export const SettingsStackedField: React.FC<FieldProps & { descriptionPlacement?: 'before' | 'after' }> = ({
  label, description, info, descriptionPlacement = 'before', children, settingsItem, className, controlClassName,
}) => (
  <div data-settings-item={settingsItem} className={cn('space-y-2', className)}>
    <div className="space-y-0.5">
      <FieldLabel info={info}>{label}</FieldLabel>
      {descriptionPlacement === 'before' ? <Helper>{description}</Helper> : null}
    </div>
    <div className={cn('flex min-w-0 max-w-[24rem] items-center gap-2', controlClassName)}>{children}</div>
    {descriptionPlacement === 'after' ? <Helper>{description}</Helper> : null}
  </div>
);

/** A label beside its control, for a full-width section. */
export const SettingsFieldRow: React.FC<FieldProps & {
  /** Put the control at the right end where there is room. */
  alignEnd?: boolean;
  labelClassName?: string;
}> = ({ label, description, info, children, settingsItem, className, labelClassName, controlClassName, alignEnd = true }) => (
  <div data-settings-item={settingsItem} className={cn('flex flex-col gap-2 py-0.5 @xl:flex-row @xl:items-center @xl:gap-8', className)}>
    <div className={cn('min-w-0 @xl:w-56 @xl:shrink-0', labelClassName)}>
      <FieldLabel info={info}>{label}</FieldLabel>
      <Helper className="mt-0.5">{description}</Helper>
    </div>
    <div className={cn('flex min-w-0 flex-1 items-center gap-2 @xl:w-fit @xl:flex-none', alignEnd && '@xl:justify-end', controlClassName)}>
      {children}
    </div>
  </div>
);

/**
 * A bordered group of rows for things the user has rather than values they
 * set: plugins, extensions, packages, the facts about one of them. Use
 * `SettingsFieldRow` for a setting; use this when the row is the thing.
 */
export const SettingsList: React.FC<{ children: Node; className?: string; 'aria-label'?: string }> = ({ children, className, 'aria-label': ariaLabel }) => (
  <ul
    aria-label={ariaLabel}
    className={cn('divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60 bg-[var(--surface-elevated)]', className)}
  >
    {children}
  </ul>
);

interface SettingsListRowProps {
  /** Text gets the row title style; pass a node for a title that is a button. */
  title: Node;
  /** Badge or count beside the title. */
  titleAccessory?: Node;
  leading?: Node;
  /** Under the title. Text gets `SETTINGS_LIST_DETAIL_CLASS` on up to two lines. */
  detail?: Node;
  /** At the end of the row: a switch, a choice, a value, an action. */
  trailing?: Node;
  /** Draw a text title as code: a tool, command, or file name. */
  mono?: boolean;
  /** Quiet a text title: the thing is off. */
  dimmed?: boolean;
  /** Let a text title wrap instead of truncating: a sentence, not a name. */
  wrap?: boolean;
  /** The first row of a list that names what the rows under it belong to. */
  heading?: boolean;
  /** Hover fill, for a row that opens something. */
  interactive?: boolean;
  /** Below `@xl`, put `trailing` under the title instead of beside it. */
  stackTrailing?: boolean;
  className?: string;
  settingsItem?: string;
}

/**
 * One row of a `SettingsList`. Beside `trailing` the title keeps one line; the
 * detail goes under both below `@xl`, so a narrow pane does not cut it short.
 */
export const SettingsListRow: React.FC<SettingsListRowProps> = ({
  title, titleAccessory, leading, detail, trailing, mono, dimmed, wrap, heading, interactive, stackTrailing, className, settingsItem,
}) => {
  const hasDetail = detail != null && detail !== false;
  const hasTrailing = trailing != null && trailing !== false;
  return (
    <li
      data-settings-item={settingsItem}
      className={cn(
        'relative flex min-w-0 items-center gap-x-3 px-3.5 py-2.5',
        heading && 'bg-muted/50',
        interactive && 'transition-colors hover:bg-interactive-hover/60',
        className,
      )}
    >
      {leading}
      <div
        className={cn(
          'grid min-w-0 flex-1 items-center gap-x-3 gap-y-0.5',
          hasTrailing && !stackTrailing ? 'grid-cols-[minmax(0,1fr)_auto]' : 'grid-cols-1',
          hasTrailing && stackTrailing && '@xl:grid-cols-[minmax(0,1fr)_auto]',
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          {isText(title) ? (
            <span
              className={cn(
                'min-w-0',
                wrap ? 'text-pretty' : 'truncate',
                mono ? 'font-mono typography-code' : 'typography-ui-label',
                heading && 'font-medium',
                dimmed ? 'text-muted-foreground' : 'text-foreground',
              )}
            >
              {title}
            </span>
          ) : title}
          {titleAccessory}
        </div>
        {hasTrailing ? (
          <div
            className={cn(
              'flex min-w-0 items-center gap-2',
              stackTrailing ? 'order-last mt-1 @xl:order-none @xl:mt-0 @xl:justify-self-end' : 'justify-self-end',
              hasDetail && '@xl:row-span-2',
            )}
          >
            {trailing}
          </div>
        ) : null}
        {hasDetail ? (
          <div className={cn('min-w-0 space-y-0.5', hasTrailing && !stackTrailing && 'col-span-2 @xl:col-span-1')}>
            {isText(detail) ? <p className={cn(SETTINGS_LIST_DETAIL_CLASS, 'line-clamp-2 text-pretty')}>{detail}</p> : detail}
          </div>
        ) : null}
      </div>
    </li>
  );
};

/**
 * A warning that must stay visible: something is not as its switch says, or
 * a list is incomplete. Tinted, so it reads as status and not as a section.
 */
export const SettingsCallout: React.FC<{
  /** What is wrong, in a few words. */
  title: Node;
  children?: Node;
  /** A button that fixes it, at the end on wide panes and below on narrow ones. */
  action?: Node;
  className?: string;
}> = ({ title, children, action, className }) => (
  <div
    role="status"
    className={cn(
      'flex flex-col gap-x-4 gap-y-2.5 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-background)] px-3.5 py-3',
      '@xl:flex-row @xl:items-center @xl:justify-between',
      className,
    )}
  >
    <div className="min-w-0 space-y-0.5">
      <p className="typography-meta font-medium text-foreground">{title}</p>
      {children != null ? <p className="typography-meta text-pretty text-foreground">{children}</p> : null}
    </div>
    {action != null ? <div className="shrink-0">{action}</div> : null}
  </div>
);

/** Space above a block under a section. */
export const SettingsInset: React.FC<BlockProps> = ({ children, className, settingsItem }) => (
  <div data-settings-item={settingsItem} className={cn('pt-4', className)}>{children}</div>
);

/**
 * Collapsed-by-default block for rarely needed settings. A native <details>, so
 * its content stays mounted while closed and settings search can open it to
 * reveal a target inside.
 */
export const SettingsDisclosure: React.FC<{
  /** Text of the toggle, e.g. "Show legacy options". */
  label: Node;
  children: Node;
  divider?: boolean;
  className?: string;
  /** Start open, e.g. when the current value lives inside. Toggling still works. */
  defaultOpen?: boolean;
}> = ({ label, children, divider = true, className, defaultOpen = false }) => {
  // Applied once on mount: native <details> owns its open state afterwards,
  // so a re-render never closes what the user opened.
  const [initiallyOpen] = React.useState(defaultOpen);
  return (
    <details open={initiallyOpen || undefined} className={cn('group/disclosure', divider ? 'border-t border-border/60 py-6' : 'pb-6', className)}>
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-md typography-ui-label text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)] [&::-webkit-details-marker]:hidden">
        <Icon name="arrow-right-s" className="size-4 transition-transform group-open/disclosure:rotate-90" />
        {label}
      </summary>
      <div className="pt-4">{children}</div>
    </details>
  );
};

const optionRowClass = (hasDescription: boolean, disabled: boolean) => cn(
  'flex cursor-pointer gap-2 py-0.5',
  hasDescription ? 'items-start' : 'items-center',
  disabled && 'cursor-not-allowed opacity-60',
);

/** The row presses its checkbox or radio, which is the one control in it: a press on that is its own. */
const pressRow = (press: () => void, disabled: boolean) => (event: React.MouseEvent) => {
  const onControl = event.target instanceof Element && event.target.closest('[role=checkbox],[role=radio],input');
  if (!disabled && !onControl) press();
};

const labelName = (ariaLabel: string | undefined, label: Node) => ariaLabel ?? (typeof label === 'string' ? label : undefined);

/** A setting that is on or off. A click anywhere on the row changes it. */
export const SettingsCheckboxRow: React.FC<{
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: Node;
  description?: Node;
  disabled?: boolean;
  ariaLabel?: string;
  settingsItem?: string;
  info?: Node;
}> = ({ checked, onChange, label, description, disabled = false, ariaLabel, settingsItem, info }) => (
  <div
    data-settings-item={settingsItem}
    className={cn('group', optionRowClass(description != null, disabled))}
    onClick={pressRow(() => onChange(!checked), disabled)}
  >
    <Checkbox checked={checked} onChange={onChange} disabled={disabled} ariaLabel={labelName(ariaLabel, label)} />
    <div className="flex min-w-0 flex-col">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className={SETTINGS_FIELD_LABEL_CLASS}>{label}</span>
        <Info>{info}</Info>
      </div>
      {description != null ? <span className={SETTINGS_HELPER_CLASS}>{description}</span> : null}
    </div>
  </div>
);

interface RadioOptionProps {
  selected: boolean;
  onSelect: () => void;
  label: Node;
  description?: Node;
  ariaLabel?: string;
}

/** One row of a `SettingsRadioGroup`. */
export const SettingsRadioOption: React.FC<RadioOptionProps & { disabled?: boolean }> = ({
  selected, onSelect, label, description, ariaLabel, disabled = false,
}) => (
  <div className={optionRowClass(description != null, disabled)} onClick={pressRow(onSelect, disabled)}>
    <Radio checked={selected} onChange={onSelect} disabled={disabled} ariaLabel={labelName(ariaLabel, label)} className={description != null ? 'mt-0.5' : undefined} />
    <div className="flex min-w-0 flex-col">
      <span className="typography-settings-field-label font-normal text-foreground">{label}</span>
      {description != null ? <span className={SETTINGS_HELPER_CLASS}>{description}</span> : null}
    </div>
  </div>
);

/** One option of a `SettingsRadioGroup` drawn as a picture, its radio and label under it. */
export const SettingsPreviewOption: React.FC<RadioOptionProps & {
  /** The picture. Only decoration: the label names the option. */
  preview: Node;
  /** Shape of the picture; 4:3 unless it reads better wider. */
  previewClassName?: string;
}> = ({ selected, onSelect, label, preview, description, ariaLabel, previewClassName = 'aspect-[4/3]' }) => {
  const descriptionId = React.useId();
  return (
    <div
      className="group/preview flex min-w-0 cursor-pointer flex-col gap-2"
      role="radio"
      aria-checked={selected}
      aria-label={ariaLabel}
      aria-describedby={description ? descriptionId : undefined}
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key !== ' ' && event.key !== 'Enter') return;
        event.preventDefault();
        onSelect();
      }}
    >
      <div
        aria-hidden
        className={cn(
          previewClassName,
          'overflow-hidden rounded-lg border transition-colors',
          // Border and ring share one colour and neither changes the box, so selecting never shifts the tile.
          selected
            ? 'border-[var(--primary-base)] ring-1 ring-[var(--primary-base)]'
            : 'border-[var(--interactive-border)] group-hover/preview:border-foreground/30',
        )}
      >
        {preview}
      </div>
      <div className="flex min-w-0 items-center gap-1.5">
        <Radio checked={selected} onChange={onSelect} decorative />
        <span className="min-w-0 truncate typography-settings-field-label font-normal text-foreground">{label}</span>
      </div>
      {description ? (
        // Indented to the label, past the radio.
        <p id={descriptionId} className="-mt-1 pl-[20px] typography-meta text-muted-foreground text-pretty">{description}</p>
      ) : null}
    </div>
  );
};

export const SettingsRadioGroup: React.FC<{ 'aria-label': string; children: Node; className?: string }> = ({
  'aria-label': ariaLabel, children, className,
}) => (
  <div role="radiogroup" aria-label={ariaLabel} className={cn(SETTINGS_OPTION_STACK_CLASS, className)}>{children}</div>
);

/** A choice between a few short names, side by side. */
export function SettingsChipGroup<T extends string>({ value, options, onChange, className, 'aria-label': ariaLabel }: {
  value: T;
  options: Array<{ value: T; label: Node; disabled?: boolean }>;
  onChange: (value: T) => void;
  className?: string;
  'aria-label'?: string;
}) {
  return (
    <div role="group" aria-label={ariaLabel} className={cn('flex flex-wrap items-center gap-1', className)}>
      {options.map((option) => (
        <Button
          key={option.value}
          type="button"
          variant="chip"
          size="xs"
          disabled={option.disabled}
          aria-pressed={value === option.value}
          className="!font-normal"
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </Button>
      ))}
    </div>
  );
}
