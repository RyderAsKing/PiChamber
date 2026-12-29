import React from 'react';
import { cn } from '@/lib/utils';
import { DraftPresetChips } from './DraftPresetChips';
import { useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { resolveDraftWelcomeProjectLabel } from './composer/state/draftTargetProjects';

/** What a new session asks. On phones it sits above the starters; on desktop, right over the composer. */
export const DraftHeading: React.FC<{ className?: string }> = ({ className }) => {
  const selectedProjectId = useSessionUIStore(
    (state) => state.newSessionDraft.selectedProjectId ?? null
  );
  const projectLabel = useProjectsStore(
    React.useCallback(
      (state) =>
        resolveDraftWelcomeProjectLabel({
          selectedProjectId,
          activeProjectId: state.activeProjectId,
          projects: state.projects,
        }),
      [selectedProjectId]
    )
  );

  return (
    <h1 className={cn('text-balance text-center text-[1.75rem] font-medium leading-tight tracking-[-0.022em] text-foreground', className)}>
      {projectLabel ? <>What are we working on in <span className="whitespace-nowrap">{projectLabel}?</span></> : 'What are we working on?'}
    </h1>
  );
};

export const DraftWelcome: React.FC = () => (
  <div className="oc-draft-center flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
    <DraftHeading />
    <DraftPresetChips
      onInsert={(text) => useInputStore.getState().requestStarterInsert(text)}
      className="oc-draft-starters mt-8 max-w-md"
    />
  </div>
);
