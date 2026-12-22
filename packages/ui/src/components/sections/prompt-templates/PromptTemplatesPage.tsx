import React from 'react';

import {
  ResourceCode,
  ResourceEditorPage,
  ResourceListPage,
} from '@/components/sections/shared/ResourceLibrary';
import { freeResourceName, type ResourceForm, type ResourceScope } from '@/components/sections/shared/resourceItems';
import { SettingsSection } from '@/components/sections/shared/SettingsSection';
import { toast } from '@/components/ui';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { updateDesktopSettings } from '@/lib/persistence';
import { busySettingsMessage, deferredSettingsMessage } from '@/lib/pi/mutation-status';
import { getProjectDraftStarters, saveProjectDraftStarters } from '@/lib/pichamberConfig';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { invalidatePromptTemplatesLoadCache, usePromptTemplatesStore } from '@/stores/usePromptTemplatesStore';
import { useUIStore } from '@/stores/useUIStore';
import { promptVariableChips } from './promptVariables';

const KIND = {
  noun: 'Prompt',
  title: 'Prompt templates',
  description: 'Native Pi commands that run as /name with Pi argument expansion.',
  icon: 'terminal',
  prefix: '/',
  settingsItem: 'prompt-templates.create',
  contentSettingsItem: 'prompt-templates.content',
} as const;

const updatePinnedPromptReference = async ({
  previousName,
  nextName,
  previousLocation,
  nextLocation,
}: {
  previousName: string;
  nextName: string;
  previousLocation: ResourceScope;
  nextLocation: ResourceScope;
}): Promise<boolean> => {
  const projectsState = useProjectsStore.getState();
  const activeProject = projectsState.projects.find(
    (project) => project.id === projectsState.activeProjectId,
  );
  const projectRef = activeProject?.path
    ? { id: activeProject.id, path: activeProject.path }
    : null;
  const globalStarters = useUIStore.getState().globalDraftStarters ?? [];
  const projectStarters = projectRef
    ? await getProjectDraftStarters(projectRef)
    : [];
  const source = previousLocation === "project" ? projectStarters : globalStarters;
  const wasPinned = source.some(
    (starter) => starter.type === "prompt" && starter.name === previousName,
  );
  if (!wasPinned) return true;
  if (nextLocation === "project" && !projectRef) return false;

  const removePrevious = (starters: typeof globalStarters) =>
    starters.filter(
      (starter) => !(starter.type === "prompt" && starter.name === previousName),
    );
  let nextGlobal = previousLocation === "global"
    ? removePrevious(globalStarters)
    : globalStarters;
  let nextProject = previousLocation === "project"
    ? removePrevious(projectStarters)
    : projectStarters;
  const replacement = {
    type: "prompt" as const,
    name: nextName,
    scope: nextLocation,
  };
  if (nextLocation === "project") {
    if (!nextProject.some((starter) => starter.type === "prompt" && starter.name === nextName)) {
      nextProject = [...nextProject, replacement];
    }
  } else if (!nextGlobal.some((starter) => starter.type === "prompt" && starter.name === nextName)) {
    nextGlobal = [...nextGlobal, replacement];
  }

  if (JSON.stringify(nextGlobal) !== JSON.stringify(globalStarters)) {
    useUIStore.getState().setGlobalDraftStarters(nextGlobal);
    await updateDesktopSettings({ draftStarters: nextGlobal });
  }
  if (projectRef && JSON.stringify(nextProject) !== JSON.stringify(projectStarters)) {
    return saveProjectDraftStarters(projectRef, nextProject);
  }
  return true;
};

/** Pi-owned prompt templates. Pi expands their native `/name` commands. */
export const PromptTemplatesPage: React.FC = () => {
  const directory = useEffectiveDirectory();
  const store = usePromptTemplatesStore();
  const { loadPrompts, promptDraft: draft, selectedPromptId } = store;
  const items = React.useMemo(
    () => store.prompts
      .map((prompt) => ({ ...prompt, scope: prompt.location, readOnly: !prompt.editable }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    [store.prompts],
  );
  const selected = items.find((prompt) => prompt.id === selectedPromptId) ?? null;

  React.useEffect(() => {
    void loadPrompts(directory);
  }, [directory, loadPrompts]);

  if (selectedPromptId !== null || draft) {
    const save = async (form: ResourceForm, saved: ResourceForm) => {
      const { name, content, description, scope } = form;
      const result = selected
        ? await store.updatePrompt(selected.id, {
          ...(name !== saved.name ? { name } : {}),
          ...(content !== saved.content ? { content } : {}),
          ...(description !== saved.description ? { description } : {}),
          ...(scope !== saved.scope ? { location: scope } : {}),
        }, directory)
        : await store.createPrompt(name, content, { description, location: scope, directory });
      if (result === false) {
        toast.error(selected ? 'Failed to update prompt template' : 'Failed to create prompt template');
        return;
      }
      if (result === 'busy') {
        toast.info(busySettingsMessage(`Prompt /${name}`));
        return;
      }
      if (result === 'deferred') toast.info(deferredSettingsMessage(`Prompt /${name}`));
      else toast.success(`Prompt /${name} ${selected ? 'updated' : 'created'}`);
      if (selected && (name !== saved.name || scope !== saved.scope)) {
        const startersUpdated = await updatePinnedPromptReference({
          previousName: saved.name,
          nextName: name,
          previousLocation: saved.scope,
          nextLocation: scope,
        }).catch(() => false);
        if (!startersUpdated) {
          toast.warning('The prompt was updated, but one or more pinned starters could not be updated.');
        }
      }
    };
    return (
      <ResourceEditorPage
        kind={KIND}
        item={selected}
        draft={draft && { ...draft, scope: draft.location }}
        directory={directory}
        onBack={() => {
          store.setPromptDraft(null);
          store.setSelectedPrompt(null);
        }}
        onSave={save}
        onDelete={async () => {
          const result = selected !== null && await store.deletePrompt(selected.id, directory);
          if (result === 'busy') toast.info(busySettingsMessage('Prompt template'));
          else if (result === 'deferred') toast.info(deferredSettingsMessage('Prompt template'));
          else if (result) toast.success('Prompt template deleted');
          else toast.error('Failed to delete prompt template');
          return result === true || result === 'deferred';
        }}
        newDescription="Create a native Pi command"
        scopeHint={(scope) => (scope === 'project'
          ? 'Available only in this project, which has to be trusted.'
          : 'Available in every project.')}
        descriptionPlaceholder="What does this command do?"
        contentInfo="Prompt content supports Pi argument syntax such as $1 and $@. Pi expands it when the / command runs."
        readOnlyHint="This prompt was discovered from a package or path and cannot be edited."
        editor={(form) => ({
          placeholder: 'Enter prompt content... Use markdown and Pi argument syntax such as $1 and $@.',
          triggerActionLabel: 'Runs as',
          variableChips: promptVariableChips(form.content),
        })}
      >
        <SettingsSection
          title="Arguments"
          info="Pi expands prompt arguments natively. PiChamber only inserts the /name command."
        >
          <ul className="typography-micro list-disc space-y-1 pl-5 text-muted-foreground">
            <li><ResourceCode>$1</ResourceCode>, <ResourceCode>$2</ResourceCode> — positional arguments</li>
            <li><ResourceCode>$@</ResourceCode> — all arguments</li>
            <li><ResourceCode>{'${1:-default}'}</ResourceCode> — defaults when an argument is missing</li>
            <li><ResourceCode>{'${@:2}'}</ResourceCode> — slices such as arguments from position 2 onward</li>
          </ul>
          <p className="typography-micro pt-2 text-muted-foreground">
            Example: <ResourceCode>/review auth tests</ResourceCode> supplies arguments that Pi substitutes into the template.
          </p>
        </SettingsSection>
      </ResourceEditorPage>
    );
  }

  return (
    <ResourceListPage
      kind={KIND}
      items={items}
      isLoading={store.isLoading}
      onRefresh={() => {
        invalidatePromptTemplatesLoadCache(directory);
        return loadPrompts(directory);
      }}
      onSelect={(prompt) => store.setSelectedPrompt(prompt.id)}
      onCreate={() => {
        store.setPromptDraft({ name: freeResourceName('new-prompt', items), location: 'global' });
        store.setSelectedPrompt(null);
      }}
      createHint="Native / command"
      emptyHint={<>Prompt templates are native Pi commands. Create one and run it in chat as <ResourceCode>/my-prompt</ResourceCode>.</>}
    />
  );
};
