import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { SettingsFieldRow, SettingsSection } from '@/components/sections/shared/SettingsSection';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { areSettingsValuesEqual } from '@/lib/persistence/settingsEquality';
import { MAX_COMMAND_TRIGGERS, sanitizeCommandTriggers, type CommandTrigger } from '@/lib/pi/command-triggers';
import { comboFromKeyEvent, formatShortcutForDisplay } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

/** The rows that can be used: those with a label and a command. */
const complete = (rows: CommandTrigger[]): CommandTrigger[] => sanitizeCommandTriggers(rows) ?? [];

const INPUT_CLASS = 'h-9 w-full bg-transparent text-sm';

const TriggerRow: React.FC<{
  trigger: CommandTrigger;
  number: number;
  onChange: (next: Partial<CommandTrigger>) => void;
  onRemove: () => void;
}> = ({ trigger, number, onChange, onRemove }) => (
  <div className="flex flex-col gap-2 @xl:flex-row @xl:items-center">
    <Input
      value={trigger.label}
      placeholder="Label"
      aria-label={`Trigger ${number} label`}
      onChange={(event) => onChange({ label: event.target.value })}
      className={cn(INPUT_CLASS, '@xl:w-36')}
    />
    <div className="flex items-center gap-1.5">
      <span className="text-sm text-muted-foreground">/</span>
      <Input
        value={trigger.command}
        placeholder="command"
        aria-label={`Trigger ${number} command`}
        // The slash is drawn in front, but people type it anyway.
        onChange={(event) => onChange({ command: event.target.value.replace(/^\/+/, '') })}
        className={cn(INPUT_CLASS, 'w-40')}
      />
    </div>
    <Input
      value={trigger.args ?? ''}
      placeholder="Arguments (optional)"
      aria-label={`Trigger ${number} arguments`}
      onChange={(event) => onChange({ args: event.target.value })}
      className={cn(INPUT_CLASS, 'flex-1')}
    />
    <Input
      value={trigger.combo ? formatShortcutForDisplay(trigger.combo) : ''}
      placeholder="Keybinding"
      aria-label={`Trigger ${number} keybinding`}
      title={'Press a combination with a modifier. Backspace clears it.'}
      readOnly
      onKeyDown={(event) => {
        const combo = comboFromKeyEvent(event);
        if (combo === 'backspace' || combo === 'delete') onChange({ combo: undefined });
        // Bare keys would hijack typing, and Shift alone still types.
        else if (combo && (event.metaKey || event.ctrlKey || event.altKey)) onChange({ combo });
        else return;
        event.preventDefault();
        // The app's own shortcuts listen on the window.
        event.stopPropagation();
      }}
      className={cn(INPUT_CLASS, 'w-32')}
    />
    <Button variant="ghost" size="icon" onClick={onRemove} aria-label={`Remove trigger ${number}`}>
      <Icon name="close" className="size-4" />
    </Button>
  </div>
);

/**
 * User-authored command triggers: quick-action buttons near the composer and
 * optional global keybindings that fire slash commands. A row is kept here
 * while it is being filled in, and saved from the moment it can be used.
 */
export const CommandTriggersSettings: React.FC = () => {
  const saved = useUIStore((state) => state.commandTriggers);
  const [rows, setRows] = React.useState(saved);

  // A change made elsewhere replaces the rows; our own arrives as what they already say.
  React.useEffect(() => {
    setRows((current) => (areSettingsValuesEqual(complete(current), saved) ? current : saved));
  }, [saved]);

  const change = (next: CommandTrigger[]) => {
    setRows(next);
    const usable = complete(next);
    if (!areSettingsValuesEqual(usable, saved)) useUIStore.setState({ commandTriggers: usable });
  };

  return (
    <SettingsSection title="Command triggers" settingsItem="shortcuts.command-triggers">
      <SettingsFieldRow
        label="Quick actions"
        info="Buttons above the composer and optional keybindings that run a slash command in the current session. Keybindings must include a modifier and never shadow built-in shortcuts."
      >
        <Button
          size="sm"
          variant="outline"
          onClick={() => change([...rows, { id: `trigger-${Date.now().toString(36)}-${rows.length}`, label: '', command: '' }])}
          disabled={rows.length >= MAX_COMMAND_TRIGGERS}
        >
          Add trigger
        </Button>
      </SettingsFieldRow>
      {rows.length > 0 ? (
        <div className="flex flex-col gap-2 pb-1">
          {rows.map((row, index) => (
            <TriggerRow
              key={row.id}
              trigger={row}
              number={index + 1}
              onChange={(next) => change(rows.map((other) => (other === row ? { ...row, ...next } : other)))}
              onRemove={() => change(rows.filter((other) => other !== row))}
            />
          ))}
          {complete(rows).length < rows.length ? (
            <p role="status" className="text-sm text-muted-foreground">A trigger is saved once it has a label and a command.</p>
          ) : null}
        </div>
      ) : (
        <p className="pb-2 text-sm text-muted-foreground">
          No command triggers yet. Add one to pin a slash command as a button.
        </p>
      )}
    </SettingsSection>
  );
};
