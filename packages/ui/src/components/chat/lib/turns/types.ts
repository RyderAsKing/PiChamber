import type { Message, Part } from '@/lib/chat/types';

export interface ChatMessageEntry {
    info: Message;
    parts: Part[];
}

type TurnActivityKind = 'tool' | 'reasoning' | 'justification';

export interface TurnMessageRecord {
    messageId: string;
    role: string;
    parentMessageId?: string;
    message: ChatMessageEntry;
    order: number;
}

export interface TurnPartRecord {
    id: string;
    turnId: string;
    messageId: string;
    part: Part;
    partIndex: number;
    endedAt?: number;
}

export interface TurnActivityRecord extends TurnPartRecord {
    kind: TurnActivityKind;
}

export interface TurnDiffStats {
    additions: number;
    deletions: number;
    files: number;
}

export interface TurnChangedFile {
    file: string;
    additions: number;
    deletions: number;
}

export interface TurnActivityGroup {
    id: string;
    anchorMessageId: string;
    afterToolPartId: string | null;
    parts: TurnActivityRecord[];
}

export interface TurnSummaryRecord {
    text?: string;
    sourceMessageId?: string;
    sourcePartId?: string;
}

export interface TurnStreamState {
    isStreaming: boolean;
    isRetrying: boolean;
    startedAt?: number;
    completedAt?: number;
    durationMs?: number;
    settledReason?: 'steered';
}

/** Shared empty notices list so turns without notices keep a stable reference. */
export const EMPTY_TURN_NOTICES: ChatMessageEntry[] = [];

export interface TurnRecord {
    turnId: string;
    /** A user turn that superseded an assistant which had not completed. */
    isSteering: boolean;
    userMessageId: string;
    userMessage: ChatMessageEntry;
    /** Live extension notices (`pichamber.notice`) created while this turn was running. */
    notices: ChatMessageEntry[];
    headerMessageId?: string;
    messages: TurnMessageRecord[];
    assistantMessageIds: string[];
    assistantMessages: ChatMessageEntry[];
    activityParts: TurnActivityRecord[];
    activitySegments: TurnActivityGroup[];
    /** Mid-turn response part ids that Show all agent responses also renders
     *  in the response body, muted; they stay in the activity rail too. */
    revealedPartIds?: ReadonlySet<string>;
    /** The turn's latest text, while activity after it keeps it in the rail.
     *  `settleTurnReply` returns it to the body once the turn stops working. */
    foldedReplyPartId?: string;
    summary: TurnSummaryRecord;
    summaryText?: string;
    hasTools: boolean;
    hasReasoning: boolean;
    diffStats?: TurnDiffStats;
    changedFiles?: TurnChangedFile[];
    stream: TurnStreamState;
    startedAt?: number;
    completedAt?: number;
    durationMs?: number;
}

interface TurnMessageMeta {
    turnId: string;
    messageId: string;
    userMessageId: string;
    isUserMessage: boolean;
    isAssistantMessage: boolean;
    isFirstAssistantInTurn: boolean;
    isLastAssistantInTurn: boolean;
    headerMessageId?: string;
}

export interface TurnIndexes {
    turnById: Map<string, TurnRecord>;
    messageToTurnId: Map<string, string>;
    messageMetaById: Map<string, TurnMessageMeta>;
}

export interface TurnProjectionResult {
    turns: TurnRecord[];
    indexes: TurnIndexes;
    lastTurnId: string | null;
    lastTurnMessageIds: Set<string>;
    ungroupedMessageIds: Set<string>;
}

export type Turn = Pick<TurnRecord, 'turnId' | 'userMessage' | 'assistantMessages'>;

export interface TurnGroupingContext {
    turnId: string;
    activityOwnerMessageId?: string;
    isFirstAssistantInTurn: boolean;
    isLastAssistantInTurn: boolean;
    isLatestTurn: boolean;
    summaryBody?: string;
    activityParts?: TurnActivityRecord[];
    activityGroupSegments?: TurnActivityGroup[];
    headerMessageId?: string;
    hasTools: boolean;
    hasReasoning: boolean;
    /** Mid-turn response part ids that Show all agent responses also renders
     *  in the response body, muted; they stay in the activity rail too. */
    revealedPartIds?: ReadonlySet<string>;
    diffStats?: TurnDiffStats;
    changedFiles?: TurnChangedFile[];
    userMessageCreatedAt?: number;
    userMessageVariant?: string;
    /** True only while this assistant is in the live `streamingMessages` set. Catalog busy is not enough. */
    isWorking: boolean;
}
