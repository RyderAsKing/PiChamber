import React from 'react';

import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { sessionEvents } from '@/lib/sessionEvents';
import { useGitStore } from '@/stores/useGitStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { buildAvailableWorktreesByProject, useWorktreeStore } from '@/stores/useWorktreeStore';
import { getActiveSyncSessions } from '@/sync/sync-refs';
import { draftBranchCheckoutReceiptMatches } from '@/sync/session-ui-draft-helpers';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { DraftBranchCheckoutReceipt, DraftBranchIntent } from '@/sync/session-ui-types';
import { toast } from '@/components/ui';
import type { DraftBranchCheckoutDialogState } from '../ui/DraftBranchCheckoutDialog';
import {
    buildDraftBranchProjectDirectories,
    hasNewActiveSessions,
    type DraftBranchActiveSession,
} from './draftBranchActiveSessions';
import { errorMessage } from '@/lib/errorMessage';

type PendingCheckout = DraftBranchCheckoutDialogState & {
    runtimeKey: string;
    projectId: string | null;
};

/** The checkout cannot be tried again as it stands: the user has to press Send again. */
class StaleCheckoutError extends Error {}

const getActiveProjectSessions = (
    directory: string,
    projectId?: string | null,
): DraftBranchActiveSession[] => {
    const projectsState = useProjectsStore.getState();
    const worktrees = buildAvailableWorktreesByProject(projectsState.projects, useWorktreeStore.getState());
    const projectDirectories = buildDraftBranchProjectDirectories({
        targetDirectory: directory,
        projectId,
        projects: projectsState.projects,
        availableWorktreesByProject: worktrees,
    });
    return getActiveSyncSessions()
        .filter((session) => projectDirectories.has(session.directory))
        .sort((left, right) => (
            (left.title ?? '').localeCompare(right.title ?? '') || left.id.localeCompare(right.id)
        ));
};

const branchGone = (branch: string, all: readonly string[]) => !all.includes(branch) || branch.startsWith('remotes/');
const goneMessage = (branch: string) => `Local branch ${branch} no longer exists.`;
const RUNTIME_CHANGED = 'The runtime changed. Select the branch again before sending.';

/**
 * Checks out the branch a new session was started for, before its first
 * message is sent. `ensure` resolves to the checkout Pi may rely on, or to
 * null when it did not happen, once the user has answered the dialog.
 */
export function useDraftBranchCheckout(intent: DraftBranchIntent | null | undefined) {
    const { git } = useRuntimeAPIs();
    const [pending, setPending] = React.useState<PendingCheckout | null>(null);
    /** Goes up when a checkout ends, so what was still running for it is dropped. */
    const operationRef = React.useRef(0);
    const answerRef = React.useRef<((receipt: DraftBranchCheckoutReceipt | null) => void) | null>(null);

    const finish = React.useCallback((receipt: DraftBranchCheckoutReceipt | null) => {
        operationRef.current += 1;
        setPending(null);
        answerRef.current?.(receipt);
        answerRef.current = null;
    }, []);
    const cancel = React.useCallback(() => finish(null), [finish]);

    const intentKey = intent ? JSON.stringify([intent.runtimeKey, intent.directory, intent.branch]) : '';
    React.useEffect(() => cancel, [cancel, intentKey]);
    React.useEffect(() => subscribeRuntimeEndpointChanged(cancel), [cancel]);

    const ensure = async (wanted: DraftBranchIntent, projectId: string | null): Promise<DraftBranchCheckoutReceipt | null> => {
        if (answerRef.current) return null;
        if (!git) {
            toast.error('Git is not available for the selected runtime.');
            return null;
        }
        if (wanted.runtimeKey !== getRuntimeKey()) {
            toast.error(RUNTIME_CHANGED);
            return null;
        }
        const { runtimeKey, directory, branch } = wanted;
        const answer = new Promise<DraftBranchCheckoutReceipt | null>((resolve) => { answerRef.current = resolve; });
        const operation = operationRef.current;
        const refuse = (message: string) => { toast.error(message); finish(null); };
        try {
            const [branches, status] = await Promise.all([
                git.getGitBranches(directory),
                git.getGitStatus(directory, { mode: 'light' }),
            ]);
            if (operationRef.current !== operation) return answer;
            const currentBranch = status.current?.trim() || branches.current?.trim() || null;
            if (branchGone(branch, branches.all)) {
                refuse(goneMessage(branch));
                void useGitStore.getState().fetchBranches(directory, git);
            } else if (status.mergeInProgress || status.rebaseInProgress || status.attentionReason) {
                refuse(`Finish or abort the ${status.attentionReason ?? (status.rebaseInProgress ? 'rebase' : 'merge')} before switching branches.`);
            } else if (currentBranch === branch) {
                finish({ runtimeKey, directory, branch });
            } else {
                const project = useProjectsStore.getState().projects.find(({ id }) => id === projectId);
                setPending({
                    runtimeKey,
                    projectId,
                    directory,
                    branch,
                    currentBranch,
                    projectLabel: project?.label?.trim() || directory.split(/[\\/]/).filter(Boolean).pop() || directory,
                    changedFileCount: status.files.length,
                    activeSessions: getActiveProjectSessions(directory, projectId),
                    phase: 'ready',
                });
            }
        } catch (error) {
            if (operationRef.current === operation) refuse(errorMessage(error, 'Failed to inspect the selected branch.'));
        }
        return answer;
    };

    const confirm = async () => {
        if (!pending || pending.phase === 'checking' || pending.phase === 'terminal-error' || !git) return;
        const { runtimeKey, projectId, directory, branch, currentBranch } = pending;
        operationRef.current += 1;
        const operation = operationRef.current;
        const refresh = () => {
            const { clearDiffCache, fetchStatus, fetchBranches } = useGitStore.getState();
            clearDiffCache(directory);
            sessionEvents.requestGitRefresh({ directory });
            void fetchStatus(directory, git, { silent: true });
            void fetchBranches(directory, git);
        };
        setPending({ ...pending, phase: 'checking', activeSessionsChanged: false, error: undefined });

        try {
            const draft = useSessionUIStore.getState().newSessionDraft;
            if (!draft.open || !draftBranchCheckoutReceiptMatches(draft.branchIntent, pending)) {
                throw new StaleCheckoutError('The draft target changed. Press Send again to review the branch.');
            }
            if (runtimeKey !== getRuntimeKey()) throw new StaleCheckoutError(RUNTIME_CHANGED);
            const activeSessions = getActiveProjectSessions(directory, projectId);
            if (hasNewActiveSessions(pending.activeSessions, activeSessions)) {
                setPending({ ...pending, activeSessions, phase: 'ready', activeSessionsChanged: true, error: undefined });
                return;
            }

            const branches = await git.getGitBranches(directory);
            if (operationRef.current !== operation) return;
            const expectedCurrent = branches.current?.trim() || null;
            if (expectedCurrent !== currentBranch && expectedCurrent !== branch) {
                throw new StaleCheckoutError(`The current branch changed to ${expectedCurrent ?? 'detached HEAD'}. Press Send again to review it.`);
            }
            if (branchGone(branch, branches.all)) throw new StaleCheckoutError(goneMessage(branch));
            if (expectedCurrent !== branch) {
                const result = await git.checkoutBranch(directory, branch, { expectedCurrent, localOnly: true });
                if (result.currentBranch !== branch) throw new StaleCheckoutError(`Git did not confirm checkout of ${branch}.`);
            }
            if (operationRef.current !== operation) {
                if (runtimeKey !== getRuntimeKey()) toast.warning('The branch may have changed on the previous runtime. The message was not sent.');
                return;
            }
            refresh();
            finish({ runtimeKey, directory, branch });
        } catch (error) {
            // Git can switch the branch and still report an error, from a hook for example.
            const now = await git.getGitBranches(directory).then(({ current }) => current?.trim() || null, () => undefined);
            if (operationRef.current !== operation) return;
            refresh();
            const message = errorMessage(error, 'Failed to check out the selected branch.');
            const stale = error instanceof StaleCheckoutError || (error as { code?: string } | null)?.code === 'BRANCH_CHANGED';
            setPending({
                ...pending,
                phase: stale || now === branch || now === undefined ? 'terminal-error' : 'retryable-error',
                error: now === branch
                    ? `Git switched to ${branch}, but reported an error: ${message} Review the repository, then press Send again.`
                    : message,
            });
        }
    };

    return { dialogState: pending, ensure, confirm, cancel };
}
