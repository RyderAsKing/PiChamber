import type { PiEventPayloads } from '../protocol';
import type { PiReducerSessionState, PiReducerState } from './reducerTypes';
import { nextExtensionFeedId, withSession } from './reducerHelpers';
import type { PiSessionId } from '../types';
import { parseExtensionPanel, type ExtensionPanel } from '../extension-blocks';

/** What an extension reported most recently; notices are chat rows, so more of them stay. */
const MAX_ERRORS = 10;
const MAX_NOTICES = 50;
const MAX_EDITOR_OPS = 32;

/** A changed copy of a map: `undefined` removes the entry. */
const withEntry = <T>(map: Map<string, T> | undefined, key: string, value: T | undefined): Map<string, T> => {
  const next = new Map(map);
  if (value === undefined) next.delete(key);
  else next.set(key, value);
  return next;
};

export const reduceExtensionStatus = (
  session: PiReducerSessionState,
  { key, text }: PiEventPayloads['extension.status'],
): void => {
  session.extensionStatuses = withEntry(session.extensionStatuses, key, text || undefined);
};

export const reduceExtensionControl = (
  session: PiReducerSessionState,
  { control, id }: PiEventPayloads['extension.control'],
): void => {
  session.extensionControls = withEntry(session.extensionControls, control?.id ?? id!, control);
};

/**
 * Apply one `extension.panel` event: the whole panel, its header with
 * `keepBody` (the body this client has stays, same reference, so readers of
 * the body do not re-render), new `data` with `keepHtml` (the page stays),
 * or its removal.
 */
export const reduceExtensionPanel = (
  session: PiReducerSessionState,
  payload: PiEventPayloads['extension.panel'],
): void => {
  if (payload.removed) {
    session.extensionPanels = withEntry(session.extensionPanels, payload.id, undefined);
    return;
  }
  const parsed = parseExtensionPanel(payload.panel);
  if (!parsed) return;
  const previous = session.extensionPanels?.get(parsed.id);
  let panel = parsed;
  if (payload.keepBody && previous) {
    // A header-only event parses with no page or data of its own.
    panel = { ...parsed, blocks: previous.blocks, html: previous.html, data: previous.data };
  } else if (payload.keepHtml) {
    // Without the page (this client missed it), there is nothing to draw
    // the data with: wait for the next snapshot.
    if (previous?.html === undefined) return;
    panel = { ...parsed, blocks: [], html: previous.html };
  }
  session.extensionPanels = withEntry(session.extensionPanels, panel.id, panel);
};

export const extensionPanelsFromSnapshot = (list: readonly unknown[]): Map<string, ExtensionPanel> => new Map(
  list.flatMap((raw) => {
    const panel = parseExtensionPanel(raw);
    return panel ? [[panel.id, panel]] : [];
  }),
);

export const widgetOf = (
  { lines, placement }: { lines: string[]; placement?: 'aboveEditor' | 'belowEditor' },
) => ({ lines, placement: placement ?? 'aboveEditor' });

export const reduceExtensionWidget = (
  session: PiReducerSessionState,
  { key, lines, placement }: PiEventPayloads['extension.widget'],
): void => {
  session.extensionWidgets = withEntry(
    session.extensionWidgets,
    key,
    lines?.length ? widgetOf({ lines, placement }) : undefined,
  );
};

export const reduceExtensionDialog = (
  session: PiReducerSessionState,
  payload: PiEventPayloads['extension.dialog'],
): void => {
  if (session.extensionDialogs.some((dialog) => dialog.requestId === payload.requestId)) return;
  session.extensionDialogs = [...session.extensionDialogs, payload];
};

export const reduceExtensionDialogDismiss = (session: PiReducerSessionState, requestId: string): void => {
  if (!session.extensionDialogs.some((dialog) => dialog.requestId === requestId)) return;
  session.extensionDialogs = session.extensionDialogs.filter((dialog) => dialog.requestId !== requestId);
};

export const reduceExtensionNotify = (
  session: PiReducerSessionState,
  { id, message, level, createdAt }: PiEventPayloads['extension.notify'],
): void => {
  // Older servers send no id and no time.
  const notice = { id: id || nextExtensionFeedId(), message, level, createdAt: createdAt ?? Date.now() };
  session.extensionNotices = [...session.extensionNotices, notice].slice(-MAX_NOTICES);
};

export const reduceExtensionEditor = (
  session: PiReducerSessionState,
  { text, mode = 'set' }: PiEventPayloads['extension.editor'],
  sequence: number,
): void => {
  const earlier = mode === 'set' ? [] : session.extensionEditorOps ?? [];
  session.extensionEditorOps = [...earlier, { text, mode, sequence }].slice(-MAX_EDITOR_OPS);
};

export const reduceExtensionError = (
  session: PiReducerSessionState,
  payload: PiEventPayloads['extension.error'],
): void => {
  const error = { ...payload, id: nextExtensionFeedId(), createdAt: Date.now() };
  session.extensionErrors = [...session.extensionErrors, error].slice(-MAX_ERRORS);
};

/** Both fields absent: the extension is done. */
export const reduceExtensionWorking = (
  session: PiReducerSessionState,
  { message, visible }: PiEventPayloads['extension.working'],
): void => {
  session.extensionWorking = message || visible !== undefined ? { message: message || undefined, visible } : undefined;
};

/** Drop a dialog this client answered. Returns the same state when it is already gone. */
export const dismissExtensionDialog = (
  state: PiReducerState,
  sessionId: PiSessionId,
  requestId: string,
): PiReducerState => {
  const session = state.bySession.get(sessionId);
  if (!session) return state;
  const next = { ...session };
  reduceExtensionDialogDismiss(next, requestId);
  return next.extensionDialogs === session.extensionDialogs ? state : withSession(state, next);
};
