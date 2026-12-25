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
    /** The turn's latest text, while activity after it keeps it in the rail.
     *  `settleTurnReply` returns it to the body once the turn stops working. */
    foldedReplyPartId?: string;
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
    ungroupedMessageIds: Set<string>;
}

/** What the open session is doing. Only its last turn can be part of it. */
export interface SessionActivity {
    isWorking: boolean;
    /** Last seen working, while the connection cannot confirm that it still is. */
    isAwaitingRecovery: boolean;
    /** A prompt was sent and its message has not come back from the server yet. */
    awaitingPromptEcho: boolean;
    /** The reply being written, when the connection is verified. */
    streamingMessageId: string | null;
}

/** One row of the message list. */
export type RenderEntry =
    | { kind: 'extension'; key: string; message: ChatMessageEntry }
    | { kind: 'history-gate'; key: string; turns: TurnRecord[] }
    | { kind: 'turn'; key: string; turn: TurnRecord };
