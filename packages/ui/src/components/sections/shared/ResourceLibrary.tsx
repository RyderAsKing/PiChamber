import React from 'react';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { SnippetMarkdownEditor } from '@/components/sections/snippets/SnippetMarkdownEditor';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { toast } from '@/components/ui';
import { useDeviceInfo } from '@/lib/device';
import { cn } from '@/lib/utils';
import { resourceFormProblem, type ResourceForm, type ResourceItem, type ResourceScope } from './resourceItems';
import { SettingsPageLayout } from './SettingsPageLayout';
import { SettingsChipGroup, SettingsSection, SETTINGS_SELECT_SIZE } from './SettingsSection';

/**
 * The pages for named text kept as files (snippets, prompt templates, skills):
 * a searchable grid of cards, one item's page, and the form that edits it.
 */

/** What one kind of item is called, and the character that calls it in chat. */
export interface ResourceKind {
  /** Starts a sentence as is: "Prompt template". */
  noun: string;
  title: string;
  description: string;
  icon: IconName;
  prefix?: '#' | '/';
  /** The settings search item on the list, and on the content section. */
  settingsItem: string;
  contentSettingsItem: string;
}

const CARD_CLASS = cn(
  'flex min-h-[118px] flex-col rounded-xl border border-border/60 p-4 transition-colors duration-150',
  'hover:border-border hover:bg-interactive-hover',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]',
);
const HINT_CLASS = 'typography-micro text-muted-foreground';

export const ResourceCode: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">{children}</code>
);

export const ResourcePill: React.FC<{ tone?: 'project' | 'success'; children: React.ReactNode }> = ({ tone, children }) => (
  <span
    className={cn(
      'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 typography-micro font-medium capitalize',
      tone === 'project' && 'bg-[var(--primary-base)]/10 text-[var(--primary-base)]',
      tone === 'success' && 'bg-[var(--status-success)]/10 text-[var(--status-success)]',
      !tone && 'bg-muted text-muted-foreground',
    )}
  >
    {children}
  </span>
);

export const ResourceScopePill: React.FC<{ scope: string }> = ({ scope }) => (
  <ResourcePill tone={scope === 'project' ? 'project' : undefined}>{scope}</ResourcePill>
);

const CardSkeletons = () => Array.from({ length: 6 }, (_, index) => (
  <div key={index} className="flex min-h-[118px] flex-col gap-3 rounded-xl border border-border/60 bg-[var(--surface-elevated)] p-4">
    <div className="h-5 w-16 animate-pulse rounded-full bg-muted" />
    <div className="space-y-1.5">
      <div className="h-4 w-3/4 animate-pulse rounded bg-muted" />
      <div className="h-3 w-full animate-pulse rounded bg-muted" />
      <div className="h-3 w-2/3 animate-pulse rounded bg-muted" />
    </div>
  </div>
));

interface ResourceListPageProps<T extends ResourceItem> {
  kind: ResourceKind;
  items: T[];
  isLoading: boolean;
  onRefresh: () => Promise<unknown>;
  onSelect: (item: T) => void;
  /** Leave out when these items cannot be made here. */
  onCreate?: () => void;
  createHint?: string;
  emptyHint: React.ReactNode;
  headerExtra?: React.ReactNode;
}

export function ResourceListPage<T extends ResourceItem>({
  kind, items, isLoading, onRefresh, onSelect, onCreate, createHint, emptyHint, headerExtra,
}: ResourceListPageProps<T>) {
  const { isMobile } = useDeviceInfo();
  const [query, setQuery] = React.useState('');
  const [scope, setScope] = React.useState<'all' | ResourceScope>('all');
  const [refreshing, setRefreshing] = React.useState(false);
  const noun = kind.noun.toLowerCase();
  const plural = kind.title.toLowerCase();

  const refresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const wanted = query.trim().toLowerCase();
  const shown = items.filter((item) => (scope === 'all' || item.scope === scope)
    && (!wanted || [item.name, item.description, item.content, ...(item.aliases ?? [])]
      .some((text) => text?.toLowerCase().includes(wanted))));
  const count = (wantedScope: ResourceScope) => items.filter((item) => item.scope === wantedScope).length;
  const createButton = onCreate ? (
    <Button variant="outline" size="sm" onClick={onCreate}>
      <Icon name="add" className="size-4" />
      New {noun}
    </Button>
  ) : null;

  return (
    <SettingsPageLayout
      title={isMobile ? undefined : kind.title}
      description={isMobile ? undefined : kind.description}
      headerEnd={
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 max-w-full">
            <Icon
              name="search"
              className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`Search ${plural}`}
              aria-label={`Search ${plural}`}
              className="h-9 w-[15rem] max-w-full pl-8"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label="Clear search"
                className="absolute right-1 top-1/2 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-interactive-hover hover:text-foreground"
              >
                <Icon name="close" className="size-4" />
              </button>
            ) : null}
          </div>
          {headerExtra}
          <Button
            variant="ghost"
            size="icon"
            onClick={() => void refresh()}
            disabled={refreshing}
            aria-label={`Refresh ${plural}`}
            title={`Refresh ${plural}`}
          >
            {refreshing ? <WorkingMark className="size-4" /> : <Icon name="refresh" className="size-4" />}
          </Button>
          {createButton}
        </div>
      }
    >
      <SettingsSection title={kind.title} divider={false} settingsItem={kind.settingsItem}>
        {items.length === 0 && !isLoading ? (
          <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
            <Icon name={kind.icon} className="size-8 text-subtle-foreground" aria-hidden />
            <p className="typography-meta text-muted-foreground">No {plural} yet</p>
            <p className={cn(HINT_CLASS, 'max-w-sm text-balance')}>{emptyHint}</p>
            {createButton}
          </div>
        ) : (
          <>
            {items.length > 0 ? (
              <SettingsChipGroup
                className="mb-3"
                aria-label="Scope"
                value={scope}
                onChange={setScope}
                options={[
                  { value: 'all', label: `All ${items.length}` },
                  { value: 'project', label: `Project ${count('project')}` },
                  { value: 'global', label: `Global ${count('global')}` },
                ]}
              />
            ) : null}
            {items.length > 0 && shown.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
                <p className="typography-meta text-muted-foreground">
                  {wanted ? `No ${plural} match “${query}”.` : `No ${scope} ${plural}.`}
                </p>
                <Button variant="ghost" size="xs" onClick={() => { setQuery(''); setScope('all'); }}>
                  Clear filters
                </Button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @3xl:grid-cols-3">
                {items.length === 0 ? <CardSkeletons /> : null}
                {shown.map((item) => (
                  <button
                    key={`${item.scope}:${item.id}`}
                    type="button"
                    onClick={() => onSelect(item)}
                    aria-label={`${item.name} ${noun}, ${item.scope}${item.readOnly ? ', read-only' : ''}`}
                    className={cn(CARD_CLASS, 'gap-3 bg-[var(--surface-elevated)] text-left')}
                  >
                    {scope === 'all' || item.readOnly ? (
                      <div className="flex justify-start gap-1.5">
                        {scope === 'all' ? <ResourceScopePill scope={item.scope} /> : null}
                        {item.readOnly ? <ResourcePill>Read-only</ResourcePill> : null}
                      </div>
                    ) : null}
                    <div className="w-full min-w-0 flex-1">
                      <div className="truncate typography-ui-label font-medium text-foreground">{kind.prefix}{item.name}</div>
                      <div className={cn(HINT_CLASS, 'mt-1 line-clamp-2')}>
                        {item.description?.trim() || item.content?.replace(/\s+/g, ' ').trim().slice(0, 240) || 'No description'}
                      </div>
                    </div>
                  </button>
                ))}
                {onCreate && items.length > 0 ? (
                  <button
                    type="button"
                    onClick={onCreate}
                    aria-label={`Create new ${noun}`}
                    className={cn(CARD_CLASS, 'items-center justify-center gap-2 border-dashed text-muted-foreground hover:text-foreground')}
                  >
                    <span className="inline-flex size-9 items-center justify-center rounded-full bg-muted">
                      <Icon name="add" className="size-5" />
                    </span>
                    <span className="typography-ui-label font-medium">New {noun}</span>
                    <span className={HINT_CLASS}>{createHint}</span>
                  </button>
                ) : null}
              </div>
            )}
          </>
        )}
      </SettingsSection>
    </SettingsPageLayout>
  );
}

interface ResourceDetailPageProps {
  kind: ResourceKind;
  title: string;
  description?: string;
  headerEnd?: React.ReactNode;
  onBack: () => void;
  children: React.ReactNode;
}

/** One item's page, with the way back to its list. */
export const ResourceDetailPage: React.FC<ResourceDetailPageProps> = ({ kind, title, description, headerEnd, onBack, children }) => (
  <SettingsPageLayout
    title={
      <span className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="xs"
          onClick={onBack}
          aria-label={`Back to ${kind.title.toLowerCase()}`}
          className="-ml-1 h-7 w-7 p-0"
        >
          <Icon name="arrow-left-s" className="size-4" />
        </Button>
        <span className="truncate">{title}</span>
      </span>
    }
    description={description || undefined}
    headerEnd={headerEnd}
  >
    {children}
  </SettingsPageLayout>
);

export const ResourceMarkdown: React.FC<{ content: string }> = ({ content }) => (
  <div className="rounded-xl border border-border/60 bg-[var(--surface-elevated)] p-4 @xl:p-6">
    <MarkdownRenderer content={content} stripFrontmatter className="max-w-none" />
  </div>
);

/** Whether the form differs from the saved item, on the end of a section's title row. */
export const ResourceDirtyLabel: React.FC<{ dirty: boolean }> = ({ dirty }) => (
  <span className={HINT_CLASS}>{dirty ? 'Unsaved changes' : 'No changes'}</span>
);

const Field: React.FC<{ label: string; hint?: React.ReactNode; children: (id: string) => React.ReactNode }> = ({ label, hint, children }) => {
  const id = React.useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="typography-settings-field-label text-foreground">{label}</label>
      {children(id)}
      {hint ? <p className={HINT_CLASS}>{hint}</p> : null}
    </div>
  );
};

interface ResourceEditorPageProps {
  kind: ResourceKind & { prefix: '#' | '/' };
  /** The saved item, or null while a new one is being written. */
  item: ResourceItem | null;
  /** What a new item starts from; null when nothing is being written. */
  draft: Partial<ResourceForm> | null;
  directory: string | undefined;
  onBack: () => void;
  /** Saves the form, whose name is already a valid one, and says how it went; false when it was not saved. */
  onSave: (form: ResourceForm, saved: ResourceForm) => Promise<boolean>;
  /** Deletes the item and says how it went; false keeps the question open. */
  onDelete: () => Promise<boolean>;
  newDescription: string;
  scopeHint: (scope: ResourceScope) => string;
  descriptionPlaceholder: string;
  descriptionHint?: string;
  /** Shows the aliases field, with this under it. */
  aliasesHint?: string;
  contentInfo: string;
  readOnlyHint?: string;
  editor: (form: ResourceForm) => Partial<React.ComponentProps<typeof SnippetMarkdownEditor>>;
  /** Sections between the name and the content. */
  children?: React.ReactNode;
}

export const ResourceEditorPage: React.FC<ResourceEditorPageProps> = ({
  kind, item, draft, directory, onBack, onSave, onDelete, newDescription, scopeHint, descriptionPlaceholder,
  descriptionHint, aliasesHint, contentInfo, readOnlyHint, editor, children,
}) => {
  const source = item ?? draft;
  // Text, so a refresh that brings the same item back keeps what is being typed.
  const saved = JSON.stringify({
    name: source?.name ?? '',
    scope: source?.scope === 'project' ? 'project' : 'global',
    description: source?.description ?? '',
    aliases: (item ? item.aliases?.join(', ') : draft?.aliases) ?? '',
    content: source?.content ?? '',
  } satisfies ResourceForm);
  const [form, setForm] = React.useState<ResourceForm>(() => JSON.parse(saved));
  // The form as last sent. The server may keep it without the spaces around a value.
  const [sent, setSent] = React.useState<ResourceForm | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);
  React.useEffect(() => setForm(JSON.parse(saved)), [saved]);

  const noun = kind.noun.toLowerCase();
  if (!source) {
    return (
      <ResourceDetailPage kind={kind} title="Not found" description={`This ${noun} no longer exists.`} onBack={onBack}>
        <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
          <Icon name={kind.icon} className="size-8 text-subtle-foreground" aria-hidden />
          <Button variant="outline" size="sm" onClick={onBack}>Back to {kind.title.toLowerCase()}</Button>
        </div>
      </ResourceDetailPage>
    );
  }

  const set = (change: Partial<ResourceForm>) => setForm((current) => ({ ...current, ...change }));
  const dirty = form !== sent && JSON.stringify(form) !== saved;
  const called = `${kind.prefix}${form.name.trim() || 'name'}`;
  const editable = !item?.readOnly;

  const save = async () => {
    const wanted = { ...form, name: form.name.trim().replace(/\s+/g, '-') };
    const problem = resourceFormProblem(kind.noun, wanted, directory);
    if (problem) {
      toast.error(problem);
      return;
    }
    setSaving(true);
    if (await onSave(wanted, JSON.parse(saved))) setSent(form);
    setSaving(false);
  };
  const remove = async () => {
    setDeleting(true);
    if (await onDelete()) setConfirming(false);
    setDeleting(false);
  };

  return (
    <>
      <ResourceDetailPage
        kind={kind}
        title={item ? `${kind.prefix}${item.name}` : `New ${noun}`}
        description={item ? item.description : newDescription}
        onBack={onBack}
      >
        {editable ? (
          <SettingsSection title="Identity" divider={false} settingsItem={kind.settingsItem}>
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 @xl:grid-cols-2">
                <Field
                  label="Name"
                  hint={<>Used as <ResourceCode>{called}</ResourceCode> in chat. Letters, numbers, dashes and underscores only.</>}
                >
                  {(id) => (
                    <div className="flex items-center gap-2">
                      <span className="typography-ui-label text-muted-foreground">{kind.prefix}</span>
                      <Input
                        id={id}
                        value={form.name}
                        onChange={(event) => set({ name: event.target.value })}
                        className="h-9 flex-1 font-mono"
                        spellCheck={false}
                        autoComplete="off"
                      />
                    </div>
                  )}
                </Field>
                <Field label="Scope" hint={scopeHint(form.scope)}>
                  {(id) => (
                    <Select value={form.scope} onValueChange={(value) => set({ scope: value as ResourceScope })}>
                      <SelectTrigger id={id} size={SETTINGS_SELECT_SIZE} className="w-full" aria-label={`${kind.noun} scope`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="global">Global</SelectItem>
                        <SelectItem value="project">Project</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                </Field>
              </div>
              <Field label="Description" hint={descriptionHint}>
                {(id) => (
                  <Input
                    id={id}
                    value={form.description}
                    onChange={(event) => set({ description: event.target.value })}
                    placeholder={descriptionPlaceholder}
                    className="h-9 w-full"
                  />
                )}
              </Field>
              {aliasesHint ? (
                <Field label="Aliases" hint={aliasesHint}>
                  {(id) => (
                    <Input
                      id={id}
                      value={form.aliases}
                      onChange={(event) => set({ aliases: event.target.value })}
                      placeholder="shortcut, alt-name"
                      className="h-9 w-full font-mono"
                      spellCheck={false}
                      autoComplete="off"
                    />
                  )}
                </Field>
              ) : null}
            </div>
          </SettingsSection>
        ) : (
          <SettingsSection title="Details" divider={false} settingsItem={kind.settingsItem}>
            <div className="flex flex-wrap gap-2">
              <ResourceScopePill scope={item.scope} />
              <ResourcePill>Read-only</ResourcePill>
            </div>
            <p className={cn(HINT_CLASS, 'pt-3')}>{readOnlyHint}</p>
          </SettingsSection>
        )}

        {children}

        <SettingsSection
          title="Content"
          settingsItem={kind.contentSettingsItem}
          info={contentInfo}
          headerAction={editable ? <ResourceDirtyLabel dirty={dirty} /> : undefined}
        >
          {editable ? (
            <>
              <SnippetMarkdownEditor
                key={item?.id ?? 'new'}
                value={form.content}
                onChange={(content) => set({ content })}
                initialMode={item ? 'preview' : 'write'}
                contentLabel={`${kind.noun} content`}
                triggerPreview={called}
                {...editor(form)}
              />
              <div className="flex items-center justify-between gap-3 pt-2">
                <Button variant="ghost" size="sm" onClick={onBack}>Cancel</Button>
                <Button
                  size="sm"
                  onClick={() => void save()}
                  disabled={!dirty || saving || !form.content.trim() || !form.name.trim()}
                >
                  {saving ? 'Saving…' : item ? 'Save changes' : `Create ${noun}`}
                </Button>
              </div>
            </>
          ) : item.content?.trim() ? (
            <ResourceMarkdown content={item.content} />
          ) : (
            <p className={HINT_CLASS}>No content.</p>
          )}
        </SettingsSection>

        {item && editable ? (
          <SettingsSection title="Danger zone">
            <div className="flex items-center justify-between gap-4 rounded-xl border border-dashed border-border/60 bg-muted/20 px-4 py-3">
              <div className="min-w-0">
                <div className="typography-ui-label font-medium text-foreground">Delete {noun}</div>
                <div className={HINT_CLASS}>Permanently remove {kind.prefix}{item.name}. This cannot be undone.</div>
              </div>
              <Button variant="destructive" size="sm" onClick={() => setConfirming(true)} disabled={deleting}>
                <Icon name="delete-bin" className="size-4" />
                Delete
              </Button>
            </div>
          </SettingsSection>
        ) : null}
      </ResourceDetailPage>

      <Dialog open={confirming} onOpenChange={(open) => !open && setConfirming(false)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete {noun}?</DialogTitle>
            <DialogDescription>
              This will permanently delete {kind.prefix}{item?.name}. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setConfirming(false)} disabled={deleting}>Cancel</Button>
            <Button variant="destructive" size="sm" onClick={() => void remove()} disabled={deleting}>
              {deleting ? 'Deleting…' : 'Delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
};
