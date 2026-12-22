import { ProjectActionsSection } from '@/components/sections/projects/ProjectActionsSection';
import { ProjectIdentityFields } from '@/components/sections/projects/ProjectIdentityFields';
import { ProjectSandboxSection } from '@/components/sections/projects/ProjectSandboxSection';
import type { ProjectEntry } from '@/lib/api/types';

/** One project's settings. Changes save themselves. */
export const ProjectSettingsPanel = ({ project }: { project: ProjectEntry }) => (
  // A form per project, so an edit is never saved to another one.
  <div key={project.id}>
    <ProjectIdentityFields project={project} />
    <ProjectActionsSection projectId={project.id} path={project.path} />
    <ProjectSandboxSection projectId={project.id} />
  </div>
);
