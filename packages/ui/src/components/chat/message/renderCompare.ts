import type { Message, Part } from '@/lib/chat/types';
import type { TurnActivityRecord, TurnGroupingContext } from '../lib/turns/types';

type MessageRecord = {
  info: Message;
  parts: Part[];
};

const RENDERED_PART_FIELDS = [
  'id', 'type', 'text',
  // The projection builds a new state object whenever a tool changes.
  'tool', 'state',
  'filename', 'mime', 'url', 'size',
] as const;

export const areRenderRelevantPartsEqual = (left: Part[], right: Part[]): boolean => (
  left === right || (left.length === right.length && left.every((part, index) => {
    const other = right[index];
    return part === other || RENDERED_PART_FIELDS.every((field) => (
      (part as Record<string, unknown>)[field] === (other as Record<string, unknown>)[field]
    ));
  }))
);

const RENDERED_INFO_FIELDS = [
  'id', 'role', 'sessionID', 'finish', 'providerID', 'modelID', 'variant',
  // Extension message renders ride on `info` (not parts); without this a
  // late-arriving render for the same message id never re-renders the row.
  'render',
  // Live shell rows ride on `info.bashExecution`; the reducer replaces the
  // object on every output or phase change.
  'bashExecution',
] as const;

const areRenderRelevantMessageInfoEqual = (left: Message, right: Message): boolean => (
  left === right || (
    RENDERED_INFO_FIELDS.every((field) => left[field] === right[field])
    && left.time?.created === right.time?.created
    && left.time?.completed === right.time?.completed
  )
);

export const areRenderRelevantMessagesEqual = (left: MessageRecord, right: MessageRecord): boolean => {
  return areRenderRelevantMessageInfoEqual(left.info, right.info)
    && left.info.error === right.info.error
    && areRenderRelevantPartsEqual(left.parts, right.parts);
};

/**
 * Neighbors only affect grouping/hidden-user layout. Streaming assistant
 * text must not invalidate the previous user (or sibling) ChatMessage.
 */
export const areOptionalNeighborMessagesEqual = (left?: MessageRecord, right?: MessageRecord): boolean => {
  if (left === right) return true;
  if (!left || !right) return false;
  return areRenderRelevantMessageInfoEqual(left.info, right.info);
};

export const areTurnActivityRecordsEqual = (left: TurnActivityRecord, right: TurnActivityRecord): boolean => {
  return left.id === right.id
    && left.messageId === right.messageId
    && left.kind === right.kind
    && left.endedAt === right.endedAt
    && areRenderRelevantPartsEqual([left.part], [right.part]);
};

// Each projection builds a new set, so compare members: a reply that moves
// into or out of the revealed set must re-render to change its color.
const areRevealedPartIdsEqual = (
  left: ReadonlySet<string> | undefined,
  right: ReadonlySet<string> | undefined,
): boolean => {
  if (left === right) return true;
  if ((left?.size ?? 0) !== (right?.size ?? 0)) return false;
  if (!left || !right) return true;
  for (const id of left) {
    if (!right.has(id)) return false;
  }
  return true;
};

export const areTurnGroupingContextsEqual = (
  left: TurnGroupingContext | undefined,
  right: TurnGroupingContext | undefined,
): boolean => {
  if (left === right) return true;
  if (!left || !right) return false;

  return left.isLastAssistantInTurn === right.isLastAssistantInTurn
    && left.isWorking === right.isWorking
    && left.userMessageVariant === right.userMessageVariant
    && areRevealedPartIdsEqual(left.revealedPartIds, right.revealedPartIds)
    && left.activityParts.length === right.activityParts.length
    && left.activityParts.every((activity, index) => areTurnActivityRecordsEqual(activity, right.activityParts[index]));
};
