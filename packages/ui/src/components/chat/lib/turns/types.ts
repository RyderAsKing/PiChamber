import type { Message, Part } from '@/lib/chat/types';

export interface ChatMessageEntry {
    info: Message;
    parts: Part[];
}

export interface TurnActivityRecord {
    /** The part's own id. */
    id: string;
    messageId: string;
    part: Part;
    /** `justification` is reply text that belongs to the work, not the answer. */
    kind: 'tool' | 'reasoning' | 'justification';
    endedAt?: number;
}

/** The reply text a turn ends on, when it has any. */
export interface TurnSummaryRecord {
    sourceMessageId?: string;
    sourcePartId?: string;
}

/** Shared empty notices list so turns without notices keep a stable reference. */
export const EMPTY_TURN_NOTICES: ChatMessageEntry[] = [];

export interface TurnRecord {
    /** The id of the user message that opened the turn. */
    turnId: string;
    /** A user turn that superseded an assistant which had not completed. */
    isSteering: boolean;
    /** This turn ended because the next user message steered the agent away. */
    wasSteered: boolean;
    userMessage: ChatMessageEntry;
    /** Live extension notices (`pichamber.notice`) created while this turn was running. */
    notices: ChatMessageEntry[];
    assistantMessages: ChatMessageEntry[];
    activityParts: TurnActivityRecord[];
    /** Mid-turn response part ids that Show all agent responses also renders
     *  in the response body, muted; they stay in the activity rail too. */
    revealedPartIds?: ReadonlySet<string>;
    summary: TurnSummaryRecord;
    /** An assistant message of this turn has not completed. */
    isStreaming: boolean;
    startedAt?: number;
    completedAt?: number;
    durationMs?: number;
}

export interface TurnProjectionResult {
    turns: TurnRecord[];
    turnById: Map<string, TurnRecord>;
    messageToTurnId: Map<string, string>;
    lastTurnId: string | null;
    ungroupedMessageIds: Set<string>;
}

/** What an assistant message row needs to know about its turn. */
export interface TurnGroupingContext {
    isLastAssistantInTurn: boolean;
    /** This message's own activity parts. */
    activityParts: TurnActivityRecord[];
    /** Mid-turn response part ids that Show all agent responses also renders
     *  in the response body, muted; they stay in the activity rail too. */
    revealedPartIds?: ReadonlySet<string>;
    userMessageVariant?: string;
    /** True only while this assistant is in the live `streamingMessages` set. Catalog busy is not enough. */
    isWorking: boolean;
}
