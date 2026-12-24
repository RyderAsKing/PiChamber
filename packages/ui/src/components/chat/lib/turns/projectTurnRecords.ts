import { isHiddenUserMessage } from '../../message/hiddenUserMessage';
import { EXTENSION_NOTICE_CUSTOM_TYPE } from './applyExtensionNoticeOverlay';
import { projectTurnActivity } from './projectTurnActivity';
import { projectTurnIndexes } from './projectTurnIndexes';
import { projectTurnDiffStats, projectTurnSummary } from './projectTurnSummary';
import type {
    ChatMessageEntry,
    TurnMessageRecord,
    TurnProjectionResult,
    TurnRecord,
    TurnStreamState,
} from './types';
import { EMPTY_TURN_NOTICES } from './types';

const resolveMessageRole = (message: ChatMessageEntry): string => {
    const role = (message.info as { clientRole?: string | null; role?: string | null }).clientRole ?? message.info.role;
    return typeof role === 'string' ? role : '';
};

const getMessageParentId = (message: ChatMessageEntry): string | undefined => {
    const parentId = (message.info as { parentID?: unknown }).parentID;
    if (typeof parentId !== 'string' || parentId.trim().length === 0) {
        return undefined;
    }
    return parentId;
};

const getMessageCreatedAt = (message: ChatMessageEntry): number | undefined => {
    const created = (message.info as { time?: { created?: unknown } }).time?.created;
    return typeof created === 'number' ? created : undefined;
};

const getMessageCompletedAt = (message: ChatMessageEntry): number | undefined => {
    const completed = (message.info as { time?: { completed?: unknown } }).time?.completed;
    return typeof completed === 'number' ? completed : undefined;
};

const getUserSummaryBody = (message: ChatMessageEntry): string | undefined => {
    const summaryBody = (message.info as { summary?: { body?: unknown } | null | undefined })?.summary?.body;
    if (typeof summaryBody !== 'string') {
        return undefined;
    }

    const trimmed = summaryBody.trim();
    return trimmed.length > 0 ? summaryBody : undefined;
};

const isNoticeEntry = (message: ChatMessageEntry): boolean => {
    const info = message.info as { role?: unknown; customType?: unknown };
    return info.role === 'extension' && info.customType === EXTENSION_NOTICE_CUSTOM_TYPE;
};

const areSameNoticeRefs = (left: readonly ChatMessageEntry[], right: readonly ChatMessageEntry[]): boolean => {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
        if (left[index] !== right[index]) return false;
    }
    return true;
};

const createTurnMessageRecord = (message: ChatMessageEntry, order: number): TurnMessageRecord => {
    const role = resolveMessageRole(message);
    return {
        messageId: message.info.id,
        role,
        parentMessageId: getMessageParentId(message),
        message,
        order,
    };
};

const buildTurnStreamState = (userMessage: ChatMessageEntry, assistantMessages: ChatMessageEntry[]): TurnStreamState => {
    const startedAt = getMessageCreatedAt(userMessage);
    let completedAt: number | undefined;
    let isStreaming = false;

    assistantMessages.forEach((message) => {
        const completed = getMessageCompletedAt(message);
        if (typeof completed === 'number') {
            completedAt = Math.max(completedAt ?? 0, completed);
        } else {
            isStreaming = true;
        }
    });

    const durationMs = typeof startedAt === 'number' && typeof completedAt === 'number' && completedAt >= startedAt
        ? completedAt - startedAt
        : undefined;

    return {
        isStreaming,
        isRetrying: assistantMessages.length > 1,
        startedAt,
        completedAt,
        durationMs,
    };
};

interface ProjectTurnRecordsOptions {
    previousProjection?: TurnProjectionResult | null;
    showTextJustificationActivity: boolean;
    /** True also shows every mid-turn response above the reply; see projectTurnActivity. */
    revealAllJustification?: boolean;
    /**
     * When set, a turn whose user message is hidden (no visible display parts,
     * e.g. synthetic subagent-completion nudges) is merged into the previous
     * turn instead of starting a new one.
     */
    mergeHiddenUserTurns?: boolean;
}

const DEFAULT_OPTIONS: ProjectTurnRecordsOptions = {
    previousProjection: null,
    showTextJustificationActivity: false,
    revealAllJustification: false,
    mergeHiddenUserTurns: undefined,
};

const areSameMessageRefs = (left: ChatMessageEntry[], right: ChatMessageEntry[]): boolean => {
    if (left === right) {
        return true;
    }
    if (left.length !== right.length) {
        return false;
    }

    for (let index = 0; index < left.length; index += 1) {
        if (left[index] !== right[index]) {
            return false;
        }
    }

    return true;
};

const canReusePreviousTurn = (previous: TurnRecord, next: TurnRecord): boolean => {
    return previous.userMessage === next.userMessage
        && previous.headerMessageId === next.headerMessageId
        && areSameMessageRefs(previous.assistantMessages, next.assistantMessages);
};

const hydrateTurnRecord = (
    turn: TurnRecord,
    effectiveOptions: ProjectTurnRecordsOptions,
): TurnRecord => {
    turn.summary = projectTurnSummary(turn.assistantMessages);
    turn.summaryText = turn.summary.text ?? getUserSummaryBody(turn.userMessage);
    turn.diffStats = projectTurnDiffStats(turn.userMessage);
    turn.changedFiles = undefined;

    const activity = projectTurnActivity({
        turnId: turn.turnId,
        assistantMessages: turn.assistantMessages,
        summarySourceMessageId: turn.summary.sourceMessageId,
        summarySourcePartId: turn.summary.sourcePartId,
        showTextJustificationActivity: effectiveOptions.showTextJustificationActivity,
        revealAllJustification: effectiveOptions.revealAllJustification,
    });
    turn.activityParts = activity.activityParts;
    turn.activitySegments = activity.activitySegments;
    turn.revealedPartIds = activity.revealedPartIds;
    turn.foldedReplyPartId = activity.foldedReplyPartId;
    turn.hasTools = activity.hasTools;
    turn.hasReasoning = activity.hasReasoning;

    turn.stream = buildTurnStreamState(turn.userMessage, turn.assistantMessages);
    turn.startedAt = turn.stream.startedAt;
    turn.completedAt = turn.stream.completedAt;
    turn.durationMs = turn.stream.durationMs;
    return turn;
};

const applySteeringBoundaries = (turns: TurnRecord[]): TurnRecord[] => {
    let changed = false;
    const nextTurns = [...turns];

    for (let index = 1; index < turns.length; index += 1) {
        const previous = nextTurns[index - 1];
        const current = nextTurns[index];
        const steerStartedAt = current.startedAt;
        if (!previous.stream.isStreaming || typeof steerStartedAt !== 'number') {
            continue;
        }

        const startedAt = previous.startedAt;
        const durationMs = typeof startedAt === 'number' && steerStartedAt >= startedAt
            ? steerStartedAt - startedAt
            : undefined;
        nextTurns[index - 1] = {
            ...previous,
            stream: {
                ...previous.stream,
                isStreaming: false,
                completedAt: steerStartedAt,
                durationMs,
                settledReason: 'steered',
            },
            completedAt: steerStartedAt,
            durationMs,
        };
        nextTurns[index] = current.isSteering ? current : { ...current, isSteering: true };
        changed = true;
    }

    return changed ? nextTurns : turns;
};

const hydrateStableTurnRecords = (
    turns: TurnRecord[],
    effectiveOptions: ProjectTurnRecordsOptions,
): TurnRecord[] => {
    const previousProjection = effectiveOptions.previousProjection;
    if (!previousProjection || previousProjection.turns.length === 0 || turns.length === 0) {
        return turns.map((turn) => hydrateTurnRecord(turn, effectiveOptions));
    }

    let canReuseTurnArray = previousProjection.turns.length === turns.length;
    let reusedAnyTurn = false;

    const nextTurns = turns.map((turn, index) => {
        const previousTurn = previousProjection.indexes.turnById.get(turn.turnId);
        if (previousTurn && canReusePreviousTurn(previousTurn, turn)) {
            reusedAnyTurn = true;
            if (previousProjection.turns[index] !== previousTurn) {
                canReuseTurnArray = false;
            }
            return previousTurn;
        }

        canReuseTurnArray = false;
        return hydrateTurnRecord(turn, effectiveOptions);
    });

    if (canReuseTurnArray && reusedAnyTurn) {
        return previousProjection.turns;
    }

    return nextTurns;
};

/**
 * In-turn notice placement: a notice renders inside the turn whose user
 * message most recently precedes it, only while that turn is still running
 * (`completedAt === undefined || notice.created <= turn.completedAt`).
 * Later notices, and notices before the first turn, stay ungrouped.
 * Element-wise comparison keeps turn identity stable when nothing changed.
 */
const attachTurnNotices = (
    turns: TurnRecord[],
    messages: ChatMessageEntry[],
    noticeOwnerTurnIdByNoticeId: Map<string, string>,
): TurnRecord[] => {
    // Turns reused from the previous projection carry their old notices, so
    // only skip reconciliation when no turn has notices to clear.
    if (noticeOwnerTurnIdByNoticeId.size === 0 && turns.every((turn) => turn.notices.length === 0)) {
        return turns;
    }
    const turnById = new Map<string, TurnRecord>();
    turns.forEach((turn) => turnById.set(turn.turnId, turn));
    const bucketByTurnId = new Map<string, ChatMessageEntry[]>();
    messages.forEach((message) => {
        if (!isNoticeEntry(message)) return;
        const ownerTurnId = noticeOwnerTurnIdByNoticeId.get(message.info.id);
        if (!ownerTurnId) return;
        const turn = turnById.get(ownerTurnId);
        if (!turn) return;
        if (turn.completedAt !== undefined) {
            const created = getMessageCreatedAt(message);
            if (created === undefined || created > turn.completedAt) return;
        }
        const bucket = bucketByTurnId.get(ownerTurnId);
        if (bucket) {
            bucket.push(message);
        } else {
            bucketByTurnId.set(ownerTurnId, [message]);
        }
    });
    let changed = false;
    const nextTurns = turns.map((turn) => {
        const bucket = bucketByTurnId.get(turn.turnId);
        const current = turn.notices ?? EMPTY_TURN_NOTICES;
        if (!bucket) {
            if (current.length === 0) return turn;
            changed = true;
            return { ...turn, notices: EMPTY_TURN_NOTICES };
        }
        if (areSameNoticeRefs(current, bucket)) return turn;
        changed = true;
        return { ...turn, notices: bucket };
    });
    return changed ? nextTurns : turns;
};

export const projectTurnRecords = (
    messages: ChatMessageEntry[],
    options?: Partial<ProjectTurnRecordsOptions>,
): TurnProjectionResult => {
    const effectiveOptions: ProjectTurnRecordsOptions = {
        ...DEFAULT_OPTIONS,
        ...options,
    };

    const turns: TurnRecord[] = [];
    const turnByUserId = new Map<string, TurnRecord>();
    const groupedMessageIds = new Set<string>();

    const mergeHiddenUserTurns = effectiveOptions.mergeHiddenUserTurns;

    messages.forEach((message, index) => {
        const role = resolveMessageRole(message);
        if (role !== 'user') {
            return;
        }

        const previousTurn = turns[turns.length - 1];
        if (
            mergeHiddenUserTurns
            && previousTurn
            && isHiddenUserMessage(message)
        ) {
            turnByUserId.set(message.info.id, previousTurn);
            previousTurn.messages.push(createTurnMessageRecord(message, index));
            groupedMessageIds.add(message.info.id);
            return;
        }

        const turnId = message.info.id;
        const turn: TurnRecord = {
            turnId,
            isSteering: false,
            userMessageId: message.info.id,
            userMessage: message,
            notices: EMPTY_TURN_NOTICES,
            headerMessageId: undefined,
            messages: [createTurnMessageRecord(message, index)],
            assistantMessageIds: [],
            assistantMessages: [],
            activityParts: [],
            activitySegments: [],
            summary: {},
            summaryText: undefined,
            hasTools: false,
            hasReasoning: false,
            diffStats: undefined,
            changedFiles: undefined,
            stream: {
                isStreaming: false,
                isRetrying: false,
            },
        };
        turns.push(turn);
        turnByUserId.set(turn.userMessageId, turn);
        groupedMessageIds.add(message.info.id);
    });

    messages.forEach((message, index) => {
        const role = resolveMessageRole(message);
        if (role !== 'assistant') {
            return;
        }

        const parentId = getMessageParentId(message);
        const targetTurn = parentId ? turnByUserId.get(parentId) : undefined;
        if (!targetTurn) {
            return;
        }

        targetTurn.assistantMessages.push(message);
        targetTurn.assistantMessageIds.push(message.info.id);
        targetTurn.messages.push(createTurnMessageRecord(message, index));
        if (!targetTurn.headerMessageId) {
            targetTurn.headerMessageId = message.info.id;
        }
        groupedMessageIds.add(message.info.id);
    });

    // Ownership pass in display order: a notice belongs to the span opened by
    // the most recent user message (hidden-user merges resolve to the previous
    // turn via turnByUserId). Timing is applied after hydration/steering.
    const noticeOwnerTurnIdByNoticeId = new Map<string, string>();
    {
        let currentTurn: TurnRecord | null = null;
        messages.forEach((message) => {
            if (resolveMessageRole(message) === 'user') {
                currentTurn = turnByUserId.get(message.info.id) ?? null;
                return;
            }
            if (isNoticeEntry(message) && currentTurn) {
                noticeOwnerTurnIdByNoticeId.set(message.info.id, currentTurn.turnId);
            }
        });
    }

    const stableTurns = applySteeringBoundaries(hydrateStableTurnRecords(turns, effectiveOptions));
    const withNotices = attachTurnNotices(stableTurns, messages, noticeOwnerTurnIdByNoticeId);
    withNotices.forEach((turn) => {
        if (turn.notices.length === 0) return;
        turn.notices.forEach((notice) => groupedMessageIds.add(notice.info.id));
    });
    const projection = projectTurnIndexes(withNotices);
    const ungroupedMessageIds = new Set<string>();
    messages.forEach((message) => {
        if (resolveMessageRole(message) === 'assistant') {
            return;
        }
        if (!groupedMessageIds.has(message.info.id)) {
            ungroupedMessageIds.add(message.info.id);
        }
    });

    return {
        ...projection,
        ungroupedMessageIds,
    };
};
