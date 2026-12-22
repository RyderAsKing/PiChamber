import React from 'react';

import { Icon } from '@/components/icon/Icon';
import {
  ResourceDetailPage,
  ResourceDirtyLabel,
  ResourceListPage,
  ResourceMarkdown,
  ResourcePill,
  ResourceScopePill,
} from '@/components/sections/shared/ResourceLibrary';
import { SettingsSection } from '@/components/sections/shared/SettingsSection';
import { SnippetMarkdownEditor } from '@/components/sections/snippets/SnippetMarkdownEditor';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui';
import { invalidateSkillsLoadCache, useSkillsStore, type DiscoveredSkill } from '@/stores/useSkillsStore';

const KIND = {
  noun: 'Skill',
  title: 'Skills',
  description: 'Browse skills discovered by Pi. Click a card to read its guide.',
  icon: 'book-open',
  settingsItem: 'skills.discovery',
  contentSettingsItem: 'skills.content',
} as const;

const SCOPE_RANK: Record<string, number> = { project: 0, global: 1 };
const scopeRank = (location: string) => SCOPE_RANK[location] ?? 2;

const SkillDetail: React.FC<{ skill: DiscoveredSkill; onBack: () => void }> = ({ skill, onBack }) => {
  const updateSkillContent = useSkillsStore((state) => state.updateSkillContent);
  const content = skill.content ?? '';
  const [draft, setDraft] = React.useState(content);
  const [editing, setEditing] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const editable = skill.editable === true;

  const save = async () => {
    setSaving(true);
    const ok = await updateSkillContent(skill.name, draft);
    setSaving(false);
    if (!ok) {
      toast.error('Failed to save skill');
      return;
    }
    toast.success('Skill saved');
    setEditing(false);
  };
  const editButton = editable && !editing ? (
    <Button variant="outline" size="xs" onClick={() => setEditing(true)}>
      <Icon name="edit" className="size-3.5" />
      {content.trim() ? 'Edit' : 'Add content'}
    </Button>
  ) : undefined;

  return (
    <ResourceDetailPage kind={KIND} title={skill.name} description={skill.description} headerEnd={editButton} onBack={onBack}>
      <SettingsSection title="Details" divider={false} settingsItem={KIND.settingsItem}>
        <div className="flex flex-wrap gap-2">
          <ResourceScopePill scope={skill.location} />
          {editable ? <ResourcePill tone="success">Editable</ResourcePill> : <ResourcePill>Read-only</ResourcePill>}
        </div>
        {editable ? null : (
          <p className="typography-micro pt-3 text-muted-foreground">
            This skill is provided by a package or template and cannot be edited. Create a new skill in your project to customize it.
          </p>
        )}
      </SettingsSection>

      <SettingsSection
        title="Skill guide"
        settingsItem={KIND.contentSettingsItem}
        info={editing ? 'Markdown supported. Preview your changes before saving.' : 'Rendered from the SKILL.md markdown file discovered by Pi.'}
        headerAction={editing ? <ResourceDirtyLabel dirty={draft !== content} /> : undefined}
      >
        {editing ? (
          <>
            <SnippetMarkdownEditor
              value={draft}
              onChange={setDraft}
              contentLabel="Skill guide"
              placeholder="Write the skill guide in markdown..."
              hideExpandsNote
              minHeight={360}
            />
            <div className="flex items-center justify-between gap-2 pt-3">
              <Button variant="ghost" size="xs" disabled={saving} onClick={() => { setDraft(content); setEditing(false); }}>
                Cancel
              </Button>
              <Button size="xs" onClick={() => void save()} disabled={saving || draft === content}>
                {saving ? 'Saving...' : 'Save changes'}
              </Button>
            </div>
          </>
        ) : content.trim() ? (
          <ResourceMarkdown content={content} />
        ) : (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/60 bg-muted/20 px-4 py-10 text-center">
            <Icon name="book-open" className="size-6 text-subtle-foreground" aria-hidden />
            <p className="typography-meta text-muted-foreground">No guide content available for this skill.</p>
          </div>
        )}
      </SettingsSection>
    </ResourceDetailPage>
  );
};

/** Pi-native skill discovery: browse them, read one, and edit it where Pi marks it editable. */
export const SkillsPage: React.FC = () => {
  const selectedSkillName = useSkillsStore((state) => state.selectedSkillName);
  const setSelectedSkill = useSkillsStore((state) => state.setSelectedSkill);
  const skills = useSkillsStore((state) => state.skills);
  const isLoading = useSkillsStore((state) => state.isLoading);
  const loadSkills = useSkillsStore((state) => state.loadSkills);

  React.useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  const items = React.useMemo(
    () => skills
      .map(({ id, name, description, location }) => ({ id, name, description, scope: location }))
      .sort((a, b) => scopeRank(a.scope) - scopeRank(b.scope) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
    [skills],
  );

  const skill = skills.find((item) => item.name === selectedSkillName);
  if (skill) {
    return <SkillDetail key={`${skill.id}\n${skill.content ?? ''}`} skill={skill} onBack={() => setSelectedSkill(null)} />;
  }

  return (
    <ResourceListPage
      kind={KIND}
      items={items}
      isLoading={isLoading}
      onRefresh={() => {
        invalidateSkillsLoadCache();
        return loadSkills();
      }}
      onSelect={(item) => setSelectedSkill(item.name)}
      emptyHint="Skills appear here when Pi discovers SKILL.md files."
    />
  );
};
