import type { Message, Part } from '@/lib/chat/types';
import type { ChatMessageEntry } from '../lib/turns/types';

const RENDERED_PART_FIELDS = [
  'id', 'type', 'text',
  // The projection builds a new state object whenever a tool changes.
  'tool', 'state',
  'filename', 'mime', 'url', 'size',
] as const;

export const arePartsEqual = (left: Part[], right: Part[]): boolean => (
  left === right || (left.length === right.length && left.every((part, index) => {
    const other = right[index];
    return part === other || RENDERED_PART_FIELDS.every((field) => (
      (part as Record<string, unknown>)[field] === (other as Record<string, unknown>)[field]
    ));
  }))
);

const RENDERED_INFO_FIELDS = [
  'id', 'role', 'sessionID', 'finish', 'providerID', 'modelID', 'variant', 'error',
  // Extension rows (`pichamber.card` in-place updates and `extension.message`
  // rows) replace `data`/`details`/`text`/`customType` under the anchor entry's
  // `id` and `createdAt`; without these, in-place card updates never repaint.
  'customType', 'data', 'details', 'text',
  // Extension message renders ride on `info` (not parts); without this a
  // late-arriving render for the same message id never re-renders the row.
  'render',
  // Live shell rows ride on `info.bashExecution`; the reducer replaces the
  // object on every output or phase change.
  'bashExecution',
] as const;

const isInfoEqual = (left: Message, right: Message): boolean => (
  left === right || (
    RENDERED_INFO_FIELDS.every((field) => left[field] === right[field])
    && left.time?.created === right.time?.created
    && left.time?.completed === right.time?.completed
  )
);

/** Whether a message would draw the same, so its row can be left alone. */
export const areMessagesEqual = (left: ChatMessageEntry, right: ChatMessageEntry): boolean =>
  isInfoEqual(left.info, right.info) && arePartsEqual(left.parts, right.parts);
