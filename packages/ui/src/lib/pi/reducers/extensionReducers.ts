import type {
  PiComposerControl,
  PiExtensionDialogPayload,
  PiExtensionEntryEvent,
  PiExtensionMessageEvent,
} from '../protocol';
import type {
  PiExtensionEditorOp,
  PiReducerMessage,
  PiReducerSessionState,
  PiReducerState,
} from './reducerTypes';
import {
  appendBoundedFeed,
  markMutation,
  MAX_EXTENSION_NOTICE_ITEMS,
  nextExtensionFeedId,
} from './reducerHelpers';
import type { PiSessionId } from '../types';
import { sanitizeExtensionMessageRender } from '../extension-ui';
import { parseExtensionPanel, type ExtensionPanel } from '../extension-blocks';

export const reduceExtensionEntry = (
  session: PiReducerSessionState,
  directory: string,
  sessionId: PiSessionId,
  payload: PiExtensionEntryEvent['payload'],
): void => {
  if (!payload.customType) return;
  const extensionMessage: PiReducerMessage = {
    id: payload.id,
    sessionId,
    directory,
    role: 'extension',
    customType: payload.customType,
    ...(payload.data !== undefined ? { data: payload.data } : {}),
    createdAt: payload.createdAt,
    text: '',
    thinking: '',
    streaming: false,
  };
  session.messages = new Map(session.messages);
  session.messages.set(extensionMessage.id, extensionMessage);
  markMutation(session, extensionMessage.id, 'structure');
};

export const reduceExtensionMessage = (
  session: PiReducerSessionState,
  directory: string,
  sessionId: PiSessionId,
  payload: PiExtensionMessageEvent['payload'],
): void => {
  if (!payload.customType) return;
  const render = sanitizeExtensionMessageRender(payload.render);
  const extensionMessage: PiReducerMessage = {
    id: payload.id,
    sessionId,
    directory,
    role: 'extension',
    customType: payload.customType,
    ...(payload.details !== undefined ? { details: payload.details } : {}),
    ...(render ? { render } : {}),
    createdAt: payload.createdAt,
    text: payload.text ?? '',
    thinking: '',
    streaming: false,
  };
  session.messages = new Map(session.messages);
  session.messages.set(extensionMessage.id, extensionMessage);
  markMutation(session, extensionMessage.id, 'structure');
};

export const reduceExtensionStatus = (
  session: PiReducerSessionState,
  payload: { key: string; text?: string },
): void => {
  session.extensionStatuses = new Map(session.extensionStatuses);
  if (typeof payload.text === 'string' && payload.text.length > 0) {
    session.extensionStatuses.set(payload.key, payload.text);
  } else {
    session.extensionStatuses.delete(payload.key);
  }
};

export const reduceExtensionControl = (
  session: PiReducerSessionState,
  payload: { control?: PiComposerControl; id?: string; removed?: true },
): void => {
  const id = payload.control?.id ?? payload.id;
  if (!id) return;
  if (!payload.control && !session.extensionControls?.has(id)) return;
  session.extensionControls = new Map(session.extensionControls);
  if (payload.control) session.extensionControls.set(id, payload.control);
  else session.extensionControls.delete(id);
};

/**
 * Apply one `extension.panel` event: the whole panel, its header with
 * `keepBody` (the body this client has stays, same reference, so readers of
 * the body do not re-render), new `data` with `keepHtml` (the page stays),
 * or its removal.
 */
export const reduceExtensionPanel = (
  session: PiReducerSessionState,
  payload: { panel?: unknown; id?: string; removed?: true; keepBody?: true; keepHtml?: true },
): void => {
  if (payload.removed === true) {
    if (!payload.id || !session.extensionPanels?.has(payload.id)) return;
    session.extensionPanels = new Map(session.extensionPanels);
    session.extensionPanels.delete(payload.id);
    return;
  }
  const parsed = parseExtensionPanel(payload.panel);
  if (!parsed) return;
  const previous = session.extensionPanels?.get(parsed.id);
  let panel = parsed;
  if (payload.keepBody === true && previous) {
    // A header-only event parses with no page or data of its own.
    panel = {
      ...parsed,
      blocks: previous.blocks,
      ...(previous.html !== undefined ? { html: previous.html } : {}),
      ...(previous.data !== undefined ? { data: previous.data } : {}),
    };
  } else if (payload.keepHtml === true) {
    // Without the page (this client missed it), there is nothing to draw
    // the data with: wait for the next snapshot.
    if (previous?.html === undefined) return;
    panel = { ...parsed, blocks: [], html: previous.html };
  }
  session.extensionPanels = new Map(session.extensionPanels);
  session.extensionPanels.set(panel.id, panel);
};

/** A snapshot's panel list (even empty) is the whole set. */
export const extensionPanelsFromSnapshot = (list: readonly unknown[]): Map<string, ExtensionPanel> => {
  const panels = new Map<string, ExtensionPanel>();
  for (const raw of list) {
    const panel = parseExtensionPanel(raw);
    if (panel) panels.set(panel.id, panel);
  }
  return panels;
};

export const reduceExtensionWidget = (
  session: PiReducerSessionState,
  payload: { key: string; lines?: string[]; placement?: 'aboveEditor' | 'belowEditor' },
): void => {
  session.extensionWidgets = new Map(session.extensionWidgets);
  if (Array.isArray(payload.lines) && payload.lines.length > 0) {
    session.extensionWidgets.set(payload.key, {
      lines: payload.lines,
      placement: payload.placement === 'belowEditor' ? 'belowEditor' : 'aboveEditor',
    });
  } else {
    session.extensionWidgets.delete(payload.key);
  }
};

export const reduceExtensionDialog = (
  session: PiReducerSessionState,
  payload: PiExtensionDialogPayload,
): void => {
  if (session.extensionDialogs.some((dialog) => dialog.requestId === payload.requestId)) return;
  session.extensionDialogs = [...session.extensionDialogs, payload];
};

export const reduceExtensionDialogDismiss = (
  session: PiReducerSessionState,
  payload: { requestId: string },
): void => {
  if (!session.extensionDialogs.some((dialog) => dialog.requestId === payload.requestId)) return;
  session.extensionDialogs = session.extensionDialogs.filter(
    (dialog) => dialog.requestId !== payload.requestId,
  );
};

export const reduceExtensionNotify = (
  session: PiReducerSessionState,
  payload: { message: string; level: 'info' | 'warning' | 'error'; id?: string; createdAt?: number },
): void => {
  // Prefer the daemon's stable id so a replay after resync dedupes instead
  // of duplicating the row. Older servers omit it; fall back to a local id.
  const id = typeof payload.id === 'string' && payload.id.length > 0
    ? payload.id
    : nextExtensionFeedId();
  if (session.extensionNotices.some((notice) => notice.id === id)) return;
  session.extensionNotices = appendBoundedFeed(session.extensionNotices, {
    id,
    message: payload.message,
    level: payload.level,
    createdAt: typeof payload.createdAt === 'number' && Number.isFinite(payload.createdAt)
      ? payload.createdAt
      : Date.now(),
  }, MAX_EXTENSION_NOTICE_ITEMS);
};

export const reduceExtensionCatalog = (
  session: PiReducerSessionState,
  payload: { commands?: boolean },
): void => {
  if (payload.commands === true) {
    session.extensionCatalogRevision = (session.extensionCatalogRevision ?? 0) + 1;
  }
};

export const reduceExtensionEditor = (
  session: PiReducerSessionState,
  payload: { text: string; mode?: 'set' | 'paste' },
  sequence: number,
): void => {
  const mode = payload.mode === 'paste' ? 'paste' : 'set';
  const op: PiExtensionEditorOp = { text: payload.text, mode, sequence };
  if (mode === 'set') {
    session.extensionEditorOps = [op];
  } else {
    const existing = session.extensionEditorOps ?? (session.extensionEditor ? [session.extensionEditor] : []);
    const nextOps = [...existing, op];
    if (nextOps.length > 32) {
      nextOps.splice(0, nextOps.length - 32);
    }
    session.extensionEditorOps = nextOps;
  }
  session.extensionEditor = op;
};

export const reduceExtensionTitle = (
  session: PiReducerSessionState,
  payload: { title?: string },
): void => {
  session.extensionTitle = payload.title;
};

export const reduceExtensionError = (
  session: PiReducerSessionState,
  payload: { source: string; event?: string; message: string },
): void => {
  session.extensionErrors = appendBoundedFeed(session.extensionErrors, {
    id: nextExtensionFeedId(),
    source: payload.source,
    ...(payload.event !== undefined ? { event: payload.event } : {}),
    message: payload.message,
    createdAt: Date.now(),
  });
};

export const reduceExtensionWorking = (
  session: PiReducerSessionState,
  payload: { message?: string; visible?: boolean },
): void => {
  const message = payload.message || undefined;
  const visible = payload.visible;
  if (message === undefined && visible === undefined) {
    delete session.extensionWorking;
  } else {
    session.extensionWorking = {
      ...(message !== undefined ? { message } : {}),
      ...(visible !== undefined ? { visible } : {}),
    };
  }
};

/**
 * Remove an extension dialog from a session's pending queue after the client
 * successfully answered it. Returns the original state when the dialog is
 * absent so callers can skip store writes.
 */
export const dismissExtensionDialog = (
  state: PiReducerState,
  sessionId: PiSessionId,
  requestId: string,
): PiReducerState => {
  const session = state.bySession.get(sessionId);
  if (!session) return state;
  const index = session.extensionDialogs.findIndex((dialog) => dialog.requestId === requestId);
  if (index === -1) return state;
  const nextSession: PiReducerSessionState = {
    ...session,
    extensionDialogs: session.extensionDialogs.filter((dialog) => dialog.requestId !== requestId),
  };
  return {
    bySession: new Map(state.bySession).set(sessionId, nextSession),
    lastSequence: new Map(state.lastSequence),
  };
};
