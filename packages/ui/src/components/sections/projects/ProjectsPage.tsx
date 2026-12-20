import React from 'react';
import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Icon } from '@/components/icon/Icon';
import { ProjectIcon } from '@/components/ui/ProjectIcon';
import { sessionEvents } from '@/lib/sessionEvents';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { SETTINGS_HELPER_CLASS, SettingsSection } from '@/components/sections/shared/SettingsSection';
import { ProjectCard } from '@/components/sections/projects/ProjectCard';
import { ProjectSettingsPanel } from '@/components/sections/projects/ProjectSettingsPanel';
import { DefaultProjectsFolderSection } from '@/components/sections/projects/DefaultProjectsFolderSection';
import { SandboxingSection } from '@/components/sections/projects/SandboxingSection';
import { useProjectSandboxStore } from '@/stores/useProjectSandboxStore';
import { useDeviceInfo } from '@/lib/device';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import type { ProjectIdentitySaveData } from '@/components/sections/projects/useProjectIdentityForm';

/** Projects settings — browse grid + detail, like Providers/Skills/Snippets. */
export const ProjectsPage: React.FC = () => {
  const { isMobile } = useDeviceInfo();
  const projects = useProjectsStore((state) => state.projects);
  const updateProjectMeta = useProjectsStore((state) => state.updateProjectMeta);
  const selectedId = useUIStore((state) => state.settingsProjectsSelectedId);
  const setSelectedId = useUIStore((state) => state.setSettingsProjectsSelectedId);

  const [projectQuery, setProjectQuery] = React.useState('');
  const sandboxes = useProjectSandboxStore((state) => state.projects);
  const sandboxesStatus = useProjectSandboxStore((state) => state.projectsStatus);
  const loadSandboxes = useProjectSandboxStore((state) => state.loadProjects);

  React.useEffect(() => {
    if (sandboxesStatus === 'idle') void loadSandboxes();
  }, [loadSandboxes, sandboxesStatus]);

  // A project added after the store loaded has no sandbox state yet: reload
  // once per set of unknown ids, so one the server never reports cannot loop.
  const unknownIds = projects.filter((p) => !sandboxes[p.id]).map((p) => p.id).sort().join('\n');
  const attemptedUnknownRef = React.useRef('');
  React.useEffect(() => {
    if (!unknownIds) {
      attemptedUnknownRef.current = '';
      return;
    }
    if (sandboxesStatus === 'ready' && attemptedUnknownRef.current !== unknownIds) {
      attemptedUnknownRef.current = unknownIds;
      void loadSandboxes();
    }
  }, [unknownIds, sandboxesStatus, loadSandboxes]);

  const handleAddProject = React.useCallback(() => {
    sessionEvents.requestDirectoryDialog();
  }, []);

  const selectedProject = React.useMemo(() => {
    if (!selectedId) return null;
    return projects.find((p) => p.id === selectedId) ?? null;
  }, [projects, selectedId]);

  // Clear stale selection (e.g. project removed) — don't auto-select first;
  // browse grid is the default empty state like Providers/Skills.
  React.useEffect(() => {
    if (selectedId && !projects.some((p) => p.id === selectedId)) {
      setSelectedId(null);
    }
  }, [projects, selectedId, setSelectedId]);

  const handleIdentitySave = React.useCallback(
    async (data: ProjectIdentitySaveData) => {
      if (!selectedProject) return;
      updateProjectMeta(selectedProject.id, {
        label: data.label,
        defaultModel: data.defaultModel ?? null,
      });
    },
    [selectedProject, updateProjectMeta],
  );

  const sortedProjects = React.useMemo(() => {
    return [...projects].sort((a, b) => {
      const aLabel = (a.label?.trim() || a.path).toLowerCase();
      const bLabel = (b.label?.trim() || b.path).toLowerCase();
      return aLabel.localeCompare(bLabel, undefined, { sensitivity: 'base' });
    });
  }, [projects]);

  const filteredProjects = React.useMemo(() => {
    const q = projectQuery.trim().toLowerCase();
    if (!q) return sortedProjects;
    return sortedProjects.filter((p) => {
      const label = (p.label ?? '').toLowerCase();
      const path = p.path.toLowerCase();
      return label.includes(q) || path.includes(q);
    });
  }, [sortedProjects, projectQuery]);

  // ── Detail view ──────────────────────────────────────────────────────────
  if (selectedProject) {
    const label = getProjectDisplayLabel(selectedProject);

    return (
      <SettingsPageLayout
        title={
          <span className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setSelectedId(null)}
              aria-label="Back to projects"
              className="-ml-1 h-7 w-7 p-0"
            >
              <Icon name="arrow-left-s" className="size-4" />
            </Button>
            <ProjectIcon directory={selectedProject.path} label={label} className="size-5" />
            <span className="truncate">{label}</span>
          </span>
        }
        description={<span className="font-mono typography-settings-description text-muted-foreground">{selectedProject.path}</span>}
      >
        <ProjectSettingsPanel project={selectedProject} onIdentitySave={handleIdentitySave} />
      </SettingsPageLayout>
    );
  }

  // ── Browse grid ──────────────────────────────────────────────────────────
  // Empty state — no projects at all
  if (projects.length === 0) {
    return (
      <SettingsPageLayout
        title={isMobile ? undefined : 'Projects'}
        description={isMobile ? undefined : 'Manage your projects and worktrees. Add a folder to configure its defaults and actions.'}
        headerEnd={
          <Button variant="outline" size="sm" onClick={handleAddProject}>
            <Icon name="add" className="size-4" />
            Add folder
          </Button>
        }
      >
        <SettingsSection divider={false} settingsItem="projects.browse">
          <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
            <Icon name="folders" className="size-8 text-subtle-foreground" aria-hidden />
            <p className="typography-meta text-muted-foreground">No projects yet</p>
            <p className="typography-micro max-w-sm text-muted-foreground">Add a folder to start saving per-project defaults, session history, and header actions.</p>
            <Button variant="outline" size="sm" onClick={handleAddProject}>
              <Icon name="add" className="size-4" />
              Add folder
            </Button>
          </div>
        </SettingsSection>
        <DefaultProjectsFolderSection />
        <SandboxingSection />
      </SettingsPageLayout>
    );
  }

  return (
    <SettingsPageLayout
      title={isMobile ? undefined : 'Projects'}
      description={isMobile ? undefined : 'Manage your projects and worktrees. Click a card to configure its defaults and actions.'}
      headerEnd={
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 max-w-full">
            <Icon
              name="search"
              className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              value={projectQuery}
              onChange={(event) => setProjectQuery(event.target.value)}
              placeholder="Search projects"
              aria-label="Search projects"
              className="h-9 w-[18rem] max-w-full pl-8"
            />
            {projectQuery ? (
              <button
                type="button"
                onClick={() => setProjectQuery('')}
                aria-label="Clear search"
                className="absolute right-1 top-1/2 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-interactive-hover hover:text-foreground"
              >
                <Icon name="close" className="size-4" />
              </button>
            ) : null}
          </div>
          <Button variant="outline" size="sm" onClick={handleAddProject}>
            <Icon name="add" className="size-4" />
            Add folder
          </Button>
        </div>
      }
    >
      <SettingsSection divider={false} settingsItem="projects.browse">
        {sandboxesStatus === 'failed' ? (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <p className={SETTINGS_HELPER_CLASS}>Sandbox state could not be loaded.</p>
            <Button variant="outline" size="xs" onClick={() => void loadSandboxes()}>Try again</Button>
          </div>
        ) : null}
        {filteredProjects.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
            <p className="typography-meta text-muted-foreground">No projects match “{projectQuery}”.</p>
            <Button variant="ghost" size="xs" onClick={() => setProjectQuery('')}>
              Clear search
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @3xl:grid-cols-3">
            {filteredProjects.map((project) => (
              <ProjectCard key={project.id} project={project} sandbox={sandboxes[project.id]} onSelect={setSelectedId} />
            ))}
          </div>
        )}
      </SettingsSection>
      <DefaultProjectsFolderSection />
      <SandboxingSection />
    </SettingsPageLayout>
  );
};
