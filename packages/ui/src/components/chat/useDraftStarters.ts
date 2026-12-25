import React from 'react';
import { arrayMove } from '@dnd-kit/sortable';
import type { IconName } from '@/components/icon/icons';
import { toast } from '@/components/ui';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import {
  BUILTIN_TEXT_STARTERS,
  DEFAULT_GLOBAL_STARTERS,
  sanitizeStarterRefs,
  starterKey,
  starterLabel,
  type DraftStarterRef,
} from '@/lib/draftStarters';
import { errorMessage } from '@/lib/errorMessage';
import { getProjectDraftStarters } from '@/lib/pichamberConfig';
import { changePinnedStarters, type StarterScope } from '@/lib/pinnedStarters';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { promptTemplatesCacheKey, usePromptTemplatesStore, type PromptTemplate } from '@/stores/usePromptTemplatesStore';
import { useUIStore } from '@/stores/useUIStore';

export type Starter = {
  id: string;
  scope: StarterScope;
  label: string;
  icon: IconName;
  /** What it puts in the composer. */
  text: string;
};

export type PinnablePrompt = { name: string; label: string; scope: StarterScope };

const NO_PROMPTS: PromptTemplate[] = [];

/**
 * The starters of the new session's project and the global ones, and the
 * prompts that can still be pinned. A pinned prompt is left out only when a
 * list that did load does not have it: a failed read hides nothing.
 */
export const useDraftStarters = () => {
  const globalStarters = useUIStore((state) => state.globalDraftStarters) ?? DEFAULT_GLOBAL_STARTERS;
  const activeProject = useProjectsStore((state) => state.projects.find(({ id }) => id === state.activeProjectId));
  const { id: projectId, path: projectPath } = activeProject ?? {};
  const project = React.useMemo(
    () => (projectId && projectPath ? { id: projectId, path: projectPath } : null),
    [projectId, projectPath],
  );
  const runtimeKey = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeKey);

  const [projectStarters, setProjectStarters] = React.useState<DraftStarterRef[]>([]);
  // Counts changes to the list on screen, so an older save's answer does not replace what is shown now.
  const projectEdit = React.useRef(0);
  React.useEffect(() => {
    let isCurrent = true;
    projectEdit.current += 1;
    setProjectStarters([]);
    if (project) {
      getProjectDraftStarters(project).then((starters) => { if (isCurrent) setProjectStarters(starters); }, () => undefined);
    }
    return () => { isCurrent = false; };
  }, [project, runtimeKey]);

  const directory = useEffectiveDirectory();
  const loadPrompts = usePromptTemplatesStore((state) => state.loadPrompts);
  const promptsKey = promptTemplatesCacheKey(runtimeKey, directory);
  const listed = usePromptTemplatesStore((state) => (state.activeCacheKey === promptsKey ? state.prompts : NO_PROMPTS));
  const [loadedKey, setLoadedKey] = React.useState<string | null>(null);
  const refreshPrompts = React.useCallback(async () => {
    if (directory && await loadPrompts(directory)) setLoadedKey(promptsKey);
  }, [directory, loadPrompts, promptsKey]);
  React.useEffect(() => { void refreshPrompts(); }, [refreshPrompts]);

  /** What `/name` runs: the project's own prompt before a global one. */
  const promptByName = React.useMemo(() => {
    const rank = ({ location }: PromptTemplate) => ['global', 'project'].indexOf(location);
    const winners = new Map<string, PromptTemplate>();
    for (const prompt of listed) {
      const other = winners.get(prompt.name);
      if (!other || rank(prompt) > rank(other)) winners.set(prompt.name, prompt);
    }
    return winners;
  }, [listed]);

  const shown = React.useMemo(() => {
    const texts = new Set<string>();
    const resolve = (scope: StarterScope, starters: readonly DraftStarterRef[]) => starters.flatMap((ref): Starter[] => {
      const isGone = ref.type === 'prompt' && loadedKey === promptsKey && !promptByName.has(ref.name);
      const starter = ref.type === 'text'
        ? BUILTIN_TEXT_STARTERS[ref.key]
        : { label: starterLabel(ref.name), icon: 'book-open' as const, text: `/${ref.name} ` };
      // The project's is what `/name` would run, so a global twin is not shown.
      if (isGone || texts.has(starter.text)) return [];
      texts.add(starter.text);
      return [{ ...starter, id: `${scope}:${starterKey(ref)}`, scope }];
    });
    const own = resolve('project', projectStarters);
    return { project: own, global: resolve('global', globalStarters) };
  }, [globalStarters, loadedKey, projectStarters, promptByName, promptsKey]);

  const pinnable = React.useMemo(() => {
    const pinned = new Set([...globalStarters, ...projectStarters].map(starterKey));
    return [...promptByName.values()].flatMap(({ name, location, editable }): PinnablePrompt[] => (
      editable && (location === 'global' || location === 'project') && !pinned.has(`prompt:${name}`)
        ? [{ name, label: starterLabel(name), scope: location }]
        : []
    ));
  }, [globalStarters, projectStarters, promptByName]);

  const change = (scope: StarterScope, update: (starters: DraftStarterRef[]) => DraftStarterRef[]) => {
    const apply = (starters: DraftStarterRef[]) => sanitizeStarterRefs(update(starters));
    const before = projectStarters;
    const edit = scope === 'project' ? ++projectEdit.current : null;
    const show = (starters: DraftStarterRef[]) => { if (edit === projectEdit.current) setProjectStarters(starters); };
    show(apply(before));
    changePinnedStarters(scope, project, apply).then(
      show,
      (error) => {
        show(before);
        toast.error('Could not save the starters', { description: errorMessage(error) });
      },
    );
  };
  const idIn = (scope: StarterScope) => (ref: DraftStarterRef) => `${scope}:${starterKey(ref)}`;

  return {
    ...shown,
    pinnable,
    refreshPrompts,
    pin: ({ name, scope }: PinnablePrompt) => change(scope, (starters) => [...starters, { type: 'prompt', name }]),
    remove: ({ id, scope }: Starter) => change(scope, (starters) => starters.filter((ref) => idIn(scope)(ref) !== id)),
    move: ({ id, scope }: Starter, toId: string) => change(scope, (starters) => {
      const ids = starters.map(idIn(scope));
      return ids.includes(toId) ? arrayMove(starters, ids.indexOf(id), ids.indexOf(toId)) : starters;
    }),
  };
};
