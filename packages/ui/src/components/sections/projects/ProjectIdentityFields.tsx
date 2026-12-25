import React from 'react';
import { SettingsModelPicker } from '@/components/sections/shared/SettingsModelPicker';
import { SETTINGS_FIELDS_STACK_CLASS, SettingsSection, SettingsStackedField } from '@/components/sections/shared/SettingsSection';
import { useAutoSave } from '@/components/sections/shared/useAutoSave';
import { Input } from '@/components/ui/input';
import type { ProjectEntry } from '@/lib/api/types';
import { parseModelIdentifier } from '@/lib/modelIdentifier';
import { useConfigStore } from '@/stores/useConfigStore';
import { useProjectsStore } from '@/stores/useProjectsStore';

const CONTROL_CLASS = 'w-full max-w-[24rem]';

export const ProjectIdentityFields = ({ project }: { project: ProjectEntry }) => {
  const [name, setName] = React.useState(project.label ?? '');
  const loadProviders = useConfigStore((state) => state.loadProviders);
  const update = useProjectsStore((state) => state.updateProjectMeta);
  React.useEffect(() => { void loadProviders(); }, [loadProviders]);

  // A name saved from another device replaces this one, or the next save would undo it.
  const [known, setKnown] = React.useState(project.label);
  if (known !== project.label) {
    setKnown(project.label);
    if (name.trim() !== project.label) setName(project.label ?? '');
  }

  const label = name.trim();
  useAutoSave(label && label !== project.label ? label : null, () => update(project.id, { label }));

  return (
    <SettingsSection title="Project" divider={false}>
      <div className={SETTINGS_FIELDS_STACK_CLASS}>
        <SettingsStackedField label="Name" settingsItem="projects.name" controlClassName={CONTROL_CLASS}>
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Project name"
            aria-label="Project name"
            className="h-8 w-full rounded-md px-3"
          />
        </SettingsStackedField>
        <SettingsStackedField
          label="Default model"
          info="Used when starting a new chat in this project. Unset keeps the global session default."
          settingsItem="projects.default-model"
          controlClassName={CONTROL_CLASS}
        >
          <SettingsModelPicker
            value={parseModelIdentifier(project.defaultModel)}
            noneLabel="Use global default"
            ariaLabel="Default model for new chats"
            className={CONTROL_CLASS}
            onChange={(model) => update(project.id, { defaultModel: model && `${model.providerId}/${model.modelId}` })}
          />
        </SettingsStackedField>
      </div>
    </SettingsSection>
  );
};
