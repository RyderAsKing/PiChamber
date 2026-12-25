import { useUIStore } from '@/stores/useUIStore';
import { DEFAULT_GLOBAL_STARTERS, type DraftStarterRef } from './draftStarters';
import { updateDesktopSettings } from './persistence';
import { changeProjectDraftStarters, getProjectDraftStarters, type ProjectRef } from './pichamberConfig';

/** A project's own list, or the one shown in every project. */
export type StarterScope = 'global' | 'project';
type Change = (current: DraftStarterRef[]) => DraftStarterRef[];

const globalStarters = (): DraftStarterRef[] => useUIStore.getState().globalDraftStarters ?? [...DEFAULT_GLOBAL_STARTERS];

export const changePinnedStarters = async (scope: StarterScope, project: ProjectRef | null, change: Change): Promise<DraftStarterRef[]> => {
  if (scope === 'project') {
    if (!project) throw new Error('No project open');
    return changeProjectDraftStarters(project, change);
  }
  const next = change(globalStarters());
  useUIStore.getState().setGlobalDraftStarters(next);
  void updateDesktopSettings({ draftStarters: next });
  return next;
};

type PinnedPrompt = { name: string; scope: StarterScope };

/** Keeps a prompt pinned after it was renamed or moved to the other list. */
export const movePinnedPrompt = async (from: PinnedPrompt, to: PinnedPrompt, project: ProjectRef | null): Promise<void> => {
  const isPrompt = (name: string) => (starter: DraftStarterRef) => starter.type === 'prompt' && starter.name === name;
  const pinned = from.scope === 'global' ? globalStarters() : project ? await getProjectDraftStarters(project) : [];
  if (!pinned.some(isPrompt(from.name))) return;

  const moved: DraftStarterRef = { type: 'prompt', name: to.name };
  if (from.scope === to.scope) {
    await changePinnedStarters(to.scope, project, (starters) => starters
      .filter((starter) => !isPrompt(to.name)(starter))
      .map((starter) => (isPrompt(from.name)(starter) ? moved : starter)));
    return;
  }
  // Added before it is removed, so a failure in between never unpins it.
  await changePinnedStarters(to.scope, project, (starters) => (starters.some(isPrompt(to.name)) ? starters : [...starters, moved]));
  await changePinnedStarters(from.scope, project, (starters) => starters.filter((starter) => !isPrompt(from.name)(starter)));
};
