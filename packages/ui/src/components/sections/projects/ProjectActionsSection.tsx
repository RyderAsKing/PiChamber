import React from 'react';
import { Icon } from '@/components/icon/Icon';
import {
  SETTINGS_CONTROL_CLUSTER_CLASS,
  SETTINGS_FIELDS_STACK_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SettingsCheckboxRow,
  SettingsSection,
  SettingsStackedField,
} from '@/components/sections/shared/SettingsSection';
import { useAutoSave } from '@/components/sections/shared/useAutoSave';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { errorMessage } from '@/lib/errorMessage';
import { getProjectActions, saveProjectActions, type ProjectAction } from '@/lib/pichamberConfig';
import { PROJECT_ACTION_ICONS, PROJECT_ACTIONS_UPDATED_EVENT, projectActionIcon } from '@/lib/projectActions';
import { cn } from '@/lib/utils';

const isBlank = ({ name, command }: ProjectAction) => !name.trim() && !command.trim();
const isComplete = ({ name, command }: ProjectAction) => Boolean(name.trim() && command.trim());

const IconPicker = ({ value, onChange }: { value: string | null; onChange: (icon: string) => void }) => (
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button
        type="button"
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--interactive-border)] text-foreground hover:bg-[var(--interactive-hover)]"
        aria-label="Select icon"
      >
        <Icon name={projectActionIcon(value)} className="h-4 w-4" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="w-56 p-2">
      <div className="grid grid-cols-6 gap-1">
        {PROJECT_ACTION_ICONS.map(({ key, label, Icon: name }) => (
          <button
            key={key}
            type="button"
            onClick={() => onChange(key)}
            aria-pressed={(value ?? 'play') === key}
            className={cn(
              'inline-flex h-8 w-8 items-center justify-center rounded-md border border-transparent text-foreground hover:bg-[var(--interactive-hover)]',
              (value ?? 'play') === key && 'border-[var(--primary-base)] bg-[var(--primary-base)]/10 text-[var(--primary-base)]',
            )}
            aria-label={`Icon ${label}`}
          >
            <Icon name={name} className="h-4 w-4" />
          </button>
        ))}
      </div>
    </DropdownMenuContent>
  </DropdownMenu>
);

type ActionFieldsProps = {
  action: ProjectAction;
  title: string;
  onChange: (changes: Partial<ProjectAction>) => void;
  onDelete: () => void;
};

const ActionFields = ({ action, title, onChange, onDelete }: ActionFieldsProps) => (
  <div className={SETTINGS_FIELDS_STACK_CLASS}>
    <div className="flex items-center justify-between gap-2">
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{title}</h3>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="h-8 w-8 px-0 text-muted-foreground hover:text-[var(--status-error)]"
        onClick={onDelete}
        aria-label={`Delete ${title}`}
      >
        <Icon name="delete-bin" className="h-3.5 w-3.5" />
      </Button>
    </div>
    <SettingsStackedField label="Name" controlClassName="w-full max-w-none">
      <IconPicker value={action.icon} onChange={(icon) => onChange({ icon })} />
      <Input
        value={action.name}
        onChange={(event) => onChange({ name: event.target.value })}
        placeholder="Action name"
        aria-label="Action name"
        className="h-8 min-w-0 flex-1 rounded-md px-3"
      />
    </SettingsStackedField>
    <SettingsStackedField label="Command" controlClassName="w-full max-w-none">
      <Textarea
        value={action.command}
        onChange={(event) => onChange({ command: event.target.value })}
        placeholder="e.g. bun run lint"
        aria-label="Command"
        className="min-h-[88px] w-full font-mono text-xs"
      />
    </SettingsStackedField>
    {isComplete(action) || isBlank(action) ? null : (
      <p className="typography-meta text-muted-foreground">Enter a name and command to save this action.</p>
    )}
    <SettingsCheckboxRow
      checked={action.autoOpenUrl === true}
      onChange={(checked) => onChange(checked ? { autoOpenUrl: true } : { autoOpenUrl: undefined, openUrl: undefined })}
      label="Auto-open URL"
      info="Opens a URL from command output, or a custom URL if you set one."
      ariaLabel={`Auto-open URL for ${title}`}
    />
    {action.autoOpenUrl ? (
      <SettingsStackedField
        label="Custom URL"
        info="Leave empty to use the best URL from command output."
        controlClassName="w-full max-w-none"
      >
        <Input
          value={action.openUrl ?? ''}
          onChange={(event) => onChange({ openUrl: event.target.value })}
          placeholder="https://localhost:3000"
          aria-label="Custom URL"
          className="h-8 w-full rounded-md px-3"
        />
      </SettingsStackedField>
    ) : null}
  </div>
);

/** The commands of the header's Run button, saved while they are edited. */
export const ProjectActionsSection = ({ projectId, path }: { projectId: string; path: string }) => {
  /** What the server holds; null until it was read, as nothing may be saved before that. */
  const [saved, setSaved] = React.useState<ProjectAction[] | null>(null);
  const [actions, setActions] = React.useState<ProjectAction[]>([]);
  const [failure, setFailure] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setFailure(null);
    try {
      const read = await getProjectActions({ id: projectId, path });
      setActions(read);
      setSaved(read);
    } catch (error) {
      setFailure(errorMessage(error));
    }
  }, [path, projectId]);
  React.useEffect(() => { void load(); }, [load]);

  // A new action is saved once complete. An action that loses its name or
  // command holds everything back: leaving it out would delete it.
  const complete = actions.filter(isComplete);
  const isHeldBack = saved?.some(({ id }) => actions.some((action) => action.id === id && !isComplete(action)));
  const isChanged = saved !== null && !isHeldBack && JSON.stringify(complete) !== JSON.stringify(saved);
  useAutoSave(isChanged ? complete : null, async (next) => {
    try {
      await saveProjectActions({ id: projectId, path }, next);
      setSaved(next);
      window.dispatchEvent(new CustomEvent(PROJECT_ACTIONS_UPDATED_EVENT, { detail: { projectId } }));
    } catch (error) {
      toast.error('Failed to save actions', { description: errorMessage(error) });
    }
  });

  const add = () => setActions((all) => [...all, { id: crypto.randomUUID?.() ?? `action_${Date.now()}`, name: '', command: '', icon: 'play' }]);
  return (
    <SettingsSection
      title="Actions"
      info="Per-project commands shown in the header next to the project name."
      settingsItem="projects.actions"
      headerAction={(
        <Button type="button" variant="outline" size="xs" className="!font-normal" onClick={add} disabled={!saved}>
          <Icon name="add" className="h-3.5 w-3.5" />
          Add action
        </Button>
      )}
      contentClassName="space-y-4"
    >
      {failure !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="typography-meta text-muted-foreground">The actions could not be loaded: {failure}</p>
          <Button type="button" variant="outline" size="xs" onClick={() => void load()}>Try again</Button>
        </div>
      ) : actions.length === 0 ? (
        <p className="typography-meta text-muted-foreground">{saved ? 'No actions configured yet.' : 'Loading…'}</p>
      ) : (
        <div className={cn('space-y-6', SETTINGS_CONTROL_CLUSTER_CLASS)}>
          {actions.map((action, index) => (
            <ActionFields
              key={action.id}
              action={action}
              title={action.name.trim() || `Action ${index + 1}`}
              onChange={(changes) => setActions((all) => all.map((entry) => (entry.id === action.id ? { ...entry, ...changes } : entry)))}
              onDelete={() => setActions((all) => all.filter(({ id }) => id !== action.id))}
            />
          ))}
        </div>
      )}
    </SettingsSection>
  );
};
