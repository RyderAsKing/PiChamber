import { randomUUID } from 'node:crypto';

import { CARD_ENTRY_TYPE, normalizeExtensionCard } from '../extension-card.js';
import {
  projectExtensionChooseFields,
  sanitizeExtensionFormFields,
  validateExtensionChoiceAnswer,
  validateExtensionFormValues,
} from '../extension-protocol.js';
import { handleBrowserArguments, isHttpUrl } from '../../open-url/browser-handler.mjs';
import { createComposerControls, parseComposerControl } from './extension-controls.js';
import { createExtensionPanels } from './extension-panels.js';
import { resolveExtensionName } from './extension-name.js';
import { createExtensionTheme } from './extension-theme.js';
import { PICHAMBER_API } from './pichamber-api.js';

const MAX_EXTENSION_EDITOR_TEXT_CHARS = 100_000;
const MAX_EXTENSION_TITLE_CHARS = 256;
const MAX_EXTENSION_WORKING_CHARS = 200;
const DEFAULT_COMPONENT_WIDGET_WIDTH = 100;
const COMPONENT_RENDER_THROTTLE_MS = 100;
const PROVIDER_OBSERVER = Symbol('pichamber.extension-provider-observer');
const LABEL_OBSERVER = Symbol('pichamber.extension-label-observer');

const textFromContent = (content) => (
  Array.isArray(content)
    ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('')
    : ''
);

// Pi keeps `appendEntry` custom entries out of the TUI transcript; they
// persist extension state. Only PiChamber GUI entries are meant to render.
// `pichamber.card` is what `pichamber.card()` saves; cards saved before the
// function existed carry `pichamber.ui` and read the same way.

export const isDisplayedExtensionEntryType = (customType) => (
  typeof customType === 'string' && customType.startsWith('pichamber.')
);

// 1.0.6 and 1.0.7 kept two more entry kinds that no client ever drew: live
// panels (`pichamber.ui` with an `id`) and app surfaces (`pichamber.app`).
// Sessions saved then still hold them; they stay out of the transcript, as
// they always were.
export const isRetiredExtensionEntry = (entry) => {
  if (entry?.type !== 'custom') return false;
  if (entry.customType === 'pichamber.app') return true;
  if (entry.customType !== 'pichamber.ui') return false;
  const data = entry.data && typeof entry.data === 'object' ? entry.data : {};
  const descriptor = data.ui && typeof data.ui === 'object' ? data.ui : data;
  return typeof descriptor.id === 'string' && descriptor.id.length > 0;
};

/** Owns extension UI bridge state and translation for one daemon instance. */
export const createExtensionBridge = ({
  publish,
  resolveDirectory,
  redactAttachmentPaths,
  redactAttachmentValues,
  findRuntimeBySessionId,
  // A session Pi is still starting, as `{ session, cwd }`: what its
  // extensions publish from `session_start` carries its own folder (#332).
  findStartingSession = () => undefined,
  getDefaultDirectory,
  getSequence,
  protocolError,
  renderExtensionMessage,
  appendSessionEntry,
  requestSessionShutdown,
  pendingInput,
  customHost,
  // The `ctx.mode` new bindings report (extension-ui-mode.js).
  resolveExtensionMode = () => 'tui',
  // Clock and timers for panel coalescing and the stale grace (tests inject them).
  panelTimers,
}) => {
  const extensionStatusesBySession = new Map();
  const extensionWidgetsBySession = new Map();
  const extensionComponentWidgetsBySession = new Map();
  const extensionWidgetRenderTimersBySession = new Map();
  const extensionTitlesBySession = new Map();
  const extensionWorkingBySession = new Map();
  const extensionDraftBySession = new Map();
  const extensionDraftTrackedSessions = new Set();
  // --- Extension bridging -------------------------------------------------
  // Pi extensions run inside each session runtime. Their user-interaction
  // surface (dialogs, notifications, statuses, widgets) is translated here
  // into public stream events; blocking dialogs are resolved by the
  // `extensions.respond` daemon command.
  const pendingExtensionDialogs = new Map();
  // Composer controls extensions declare with `pichamber.control` (extension-controls.js).
  const composerControls = createComposerControls({
    publish: (sessionId, payload) => publishForSession('extension.control', payload, sessionId),
  });
  // Rail panels extensions declare with `pichamber.panel` (extension-panels.js).
  const extensionPanels = createExtensionPanels({
    publish: (sessionId, payload) => publishForSession('extension.panel', payload, sessionId),
    ...panelTimers,
  });

  const cancelPendingExtensionDialogs = (sessionId, reason = 'aborted') => {
    for (const pending of pendingExtensionDialogs.values()) {
      if (sessionId !== undefined && pending.sessionId !== sessionId) continue;
      pending.settle({}, reason);
    }
  };

  const directoryForSession = (sessionId) => findRuntimeBySessionId(sessionId)?.cwd
    || findStartingSession(sessionId)?.cwd
    || getDefaultDirectory();
  const publishForSession = (event, payload, sessionId) => publish(event, payload, sessionId, directoryForSession(sessionId));

  const disposeComponentWidget = (sessionId, key) => {
    const sessionComponents = extensionComponentWidgetsBySession.get(sessionId);
    if (!sessionComponents) return;
    const entry = sessionComponents.get(key);
    if (!entry) return;
    sessionComponents.delete(key);
    if (sessionComponents.size === 0) {
      extensionComponentWidgetsBySession.delete(sessionId);
      const timer = extensionWidgetRenderTimersBySession.get(sessionId);
      if (timer) {
        clearTimeout(timer);
        extensionWidgetRenderTimersBySession.delete(sessionId);
      }
    }
    try {
      entry.component?.dispose?.();
    } catch {
      // Harmless component disposal error
    }
  };

  const renderAndPublishComponentWidget = (sessionId, key) => {
    const sessionComponents = extensionComponentWidgetsBySession.get(sessionId);
    const entry = sessionComponents?.get(key);
    if (!entry) return;

    try {
      const rawLines = entry.component.render(DEFAULT_COMPONENT_WIDGET_WIDTH);
      const lines = Array.isArray(rawLines)
        ? rawLines.map((line) => String(line).slice(0, 2000)).slice(0, 100)
        : [];

      const prevLines = entry.lastRenderedLines;
      const unchanged = prevLines && prevLines.length === lines.length && prevLines.every((l, i) => l === lines[i]);
      if (unchanged) return;

      entry.lastRenderedLines = lines;

      const widgets = extensionWidgetsBySession.get(sessionId) ?? new Map();
      if (lines.length > 0) {
        widgets.set(key, { lines, placement: entry.placement });
      } else {
        widgets.delete(key);
      }
      if (widgets.size === 0) extensionWidgetsBySession.delete(sessionId);
      else extensionWidgetsBySession.set(sessionId, widgets);

      publishForSession('extension.widget', {
        key,
        ...(lines.length > 0 ? { lines, placement: entry.placement } : {}),
      }, sessionId);
    } catch (error) {
      publishForSession('extension.error', {
        source: 'extension.widget',
        event: 'render',
        message: String(error?.message ?? error ?? 'Extension widget render error.'),
      }, sessionId);
      disposeComponentWidget(sessionId, key);
      const widgets = extensionWidgetsBySession.get(sessionId);
      if (widgets) {
        widgets.delete(key);
        if (widgets.size === 0) extensionWidgetsBySession.delete(sessionId);
      }
      publishForSession('extension.widget', { key }, sessionId);
    }
  };

  const scheduleComponentWidgetsRender = (sessionId) => {
    if (!extensionComponentWidgetsBySession.has(sessionId)) return;
    if (extensionWidgetRenderTimersBySession.has(sessionId)) return;
    const timer = setTimeout(() => {
      extensionWidgetRenderTimersBySession.delete(sessionId);
      const sessionComponents = extensionComponentWidgetsBySession.get(sessionId);
      if (!sessionComponents) return;
      for (const key of sessionComponents.keys()) {
        renderAndPublishComponentWidget(sessionId, key);
      }
    }, COMPONENT_RENDER_THROTTLE_MS);
    extensionWidgetRenderTimersBySession.set(sessionId, timer);
  };

  const createTuiStub = (sessionId) => ({
    terminal: {
      columns: DEFAULT_COMPONENT_WIDGET_WIDTH,
      rows: 30,
    },
    requestRender: () => {
      scheduleComponentWidgetsRender(sessionId);
    },
    renderNow: () => {
      const sessionComponents = extensionComponentWidgetsBySession.get(sessionId);
      if (!sessionComponents) return;
      for (const key of sessionComponents.keys()) {
        renderAndPublishComponentWidget(sessionId, key);
      }
    },
    // Harmless minimal TUI no-ops that component implementations may query or call
    mode: 'regular',
    fullRedraws: 0,
    addChild: () => {},
    removeChild: () => {},
    clear: () => {},
    invalidate: () => {},
    getShowHardwareCursor: () => false,
    setShowHardwareCursor: () => {},
    getClearOnShrink: () => false,
    setClearOnShrink: () => {},
    setFocus: () => {},
    getFocusedComponent: () => null,
    showOverlay: () => ({
      hide: () => {},
      setHidden: () => {},
      isHidden: () => false,
      focus: () => {},
      unfocus: () => {},
      isFocused: () => false,
      getBounds: () => undefined,
    }),
    hideOverlay: () => {},
    hasOverlay: () => false,
    start: () => {},
    stop: () => {},
    addInputListener: () => () => {},
    removeInputListener: () => {},
    onTerminalColorSchemeChange: () => () => {},
    setTerminalColorSchemeNotifications: () => {},
    queryTerminalBackgroundColor: async () => undefined,
    queryTerminalColorScheme: async () => undefined,
  });

  const clearOneExtensionState = (sessionId, reason = 'session-closed') => {
    // custom() surfaces end first: their promises resolve `undefined` and
    // their dismiss events go out before the rest of the state is dropped.
    customHost?.clear(sessionId, reason === 'reload' ? 'reload' : 'session-closed');
    const timer = extensionWidgetRenderTimersBySession.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      extensionWidgetRenderTimersBySession.delete(sessionId);
    }
    const sessionComponents = extensionComponentWidgetsBySession.get(sessionId);
    if (sessionComponents) {
      for (const entry of sessionComponents.values()) {
        try {
          entry.component?.dispose?.();
        } catch {
          // ignore
        }
      }
      extensionComponentWidgetsBySession.delete(sessionId);
    }

    const statuses = extensionStatusesBySession.get(sessionId);
    const widgets = extensionWidgetsBySession.get(sessionId);
    if (statuses) for (const key of statuses.keys()) publishForSession('extension.status', { key }, sessionId);
    if (widgets) for (const key of widgets.keys()) publishForSession('extension.widget', { key }, sessionId);
    if (extensionTitlesBySession.has(sessionId)) publishForSession('extension.title', {}, sessionId);
    if (extensionWorkingBySession.has(sessionId)) publishForSession('extension.working', {}, sessionId);
    // Stop browser draft sync; a later getEditorText() call re-enables it.
    if (extensionDraftTrackedSessions.has(sessionId)) publishForSession('extension.editor.track', { enabled: false }, sessionId);
    extensionStatusesBySession.delete(sessionId);
    extensionWidgetsBySession.delete(sessionId);
    extensionTitlesBySession.delete(sessionId);
    extensionWorkingBySession.delete(sessionId);
    extensionDraftBySession.delete(sessionId);
    extensionDraftTrackedSessions.delete(sessionId);
    composerControls.clear(sessionId);
    // A reload or runtime recreation keeps panels, marked stale, so an open
    // panel does not flash closed; `extensionSessionStarted` gives the new
    // runtime 3 seconds to declare them again. Anything else ends them.
    if (reason === 'reload' || reason === 'recreate') extensionPanels.markStale(sessionId);
    else extensionPanels.clear(sessionId);
    cancelPendingExtensionDialogs(sessionId, 'session-closed');
  };

  const clearExtensionState = (sessionId, reason) => {
    if (sessionId) {
      clearOneExtensionState(sessionId, reason);
      return;
    }
    customHost?.clear(undefined, 'daemon-stopped');
    const sessionIds = new Set([
      ...extensionStatusesBySession.keys(),
      ...extensionWidgetsBySession.keys(),
      ...extensionComponentWidgetsBySession.keys(),
      ...extensionTitlesBySession.keys(),
      ...extensionWorkingBySession.keys(),
      ...extensionDraftBySession.keys(),
      ...extensionDraftTrackedSessions.keys(),
      ...composerControls.sessionIds(),
      ...extensionPanels.sessionIds(),
    ]);
    // `recreate` (every runtime disposed to be created again) keeps panels
    // stale; a daemon stop drops them.
    for (const id of sessionIds) clearOneExtensionState(id, reason === 'recreate' ? 'recreate' : undefined);
    cancelPendingExtensionDialogs(undefined, 'daemon-stopped');
  };

  const publishCatalogChange = (sessionId, flags) => {
    publishForSession('extension.catalog', flags, sessionId);
  };

  const installMutationObservers = (session) => {
    const modelRuntime = session?.modelRuntime;
    if (modelRuntime) {
      const observer = modelRuntime[PROVIDER_OBSERVER];
      if (observer) {
        observer.sessionId = session.sessionId;
      } else {
        const state = { sessionId: session.sessionId };
        Object.defineProperty(modelRuntime, PROVIDER_OBSERVER, { value: state });
        for (const method of ['registerProvider', 'registerNativeProvider', 'unregisterProvider']) {
          if (typeof modelRuntime[method] !== 'function') continue;
          const original = modelRuntime[method].bind(modelRuntime);
          modelRuntime[method] = (...args) => {
            const result = original(...args);
            if (!state.suppress) publishCatalogChange(state.sessionId, { providers: true });
            return result;
          };
        }
      }
    }

    const manager = session?.sessionManager;
    if (manager && !manager[LABEL_OBSERVER] && typeof manager.appendLabelChange === 'function') {
      Object.defineProperty(manager, LABEL_OBSERVER, { value: true });
      const original = manager.appendLabelChange.bind(manager);
      manager.appendLabelChange = (...args) => {
        const result = original(...args);
        publishForSession('session.tree.updated', {}, session.sessionId);
        return result;
      };
    }
  };

  const createExtensionUIContext = (sessionId, session) => {
    const extensionTheme = createExtensionTheme();
    const tuiStub = createTuiStub(sessionId);

    const dialog = (method, fields, opts, parseResponse) => {
      // An already-aborted signal never fires `abort`, so the dialog would
      // never settle. Cancel up front like Pi's TUI: nothing is shown and no
      // pending input is recorded.
      if (opts?.signal?.aborted) return Promise.resolve(parseResponse({}));
      const requestId = randomUUID();
      return new Promise((resolve) => {
        const settle = (response, reason = 'answered') => {
          if (pendingExtensionDialogs.get(requestId)?.settle !== settle) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          pendingExtensionDialogs.delete(requestId);
          publishForSession('extension.dialog.dismiss', { requestId, reason }, sessionId);
          try {
            pendingInput?.close(sessionId, requestId);
          } catch {
            // Pending-input bookkeeping never blocks dialog settlement.
          }
          resolve(parseResponse(response));
        };
        const onAbort = () => settle({}, 'aborted');
        const timer = opts?.timeout
          ? setTimeout(() => settle({}, 'timeout'), opts.timeout)
          : undefined;
        const signal = opts?.signal;
        signal?.addEventListener('abort', onAbort, { once: true });
        const payload = {
          requestId,
          method,
          ...fields,
          ...(Number.isFinite(opts?.timeout) ? { timeoutMs: opts.timeout } : {}),
        };
        pendingExtensionDialogs.set(requestId, { sessionId, settle, timer, payload });
        publishForSession('extension.dialog', payload, sessionId);
        try {
          pendingInput?.open({ sessionId, directory: directoryForSession(sessionId), requestId, kind: 'input' });
        } catch {
          // Pending-input bookkeeping never blocks dialog delivery.
        }
      });
    };

    // PiChamber's own calls, reached through `pichamber.x(ctx, ...)`.
    const pichamberApi = {
      // Structured multi-input dialog resolved with a values object keyed by
      // field id.
      form: (title, fields, opts) => {
        const sanitizedFields = sanitizeExtensionFormFields(fields);
        return dialog(
          'form',
          { title, ...(sanitizedFields.length > 0 ? { fields: sanitizedFields } : {}) },
          opts,
          (response) => (response?.values && typeof response.values === 'object' && !Array.isArray(response.values)
            ? response.values
            : undefined),
        );
      },
      // One question with choices that carry an id, a label and an optional
      // description, and an optional note. Resolves `{ id, note? }`, or
      // `undefined` when it is dismissed. `opts.toolCallId` names the tool
      // call that asks, so a plugin's chat component can draw the question.
      choose: (title, choices, opts) => {
        const fields = projectExtensionChooseFields({
          choices,
          allowNote: opts?.allowNote,
          toolCallId: opts?.toolCallId,
        });
        // The public event needs a title; without one no client would show
        // the question and the caller would wait forever.
        const question = typeof title === 'string' ? title.trim().slice(0, 512) : '';
        if (!question || fields.choices.length === 0) {
          return Promise.reject(new TypeError('pichamber.choose needs a title and at least one choice with an id and a label.'));
        }
        return dialog(
          'choose',
          { title: question, ...(typeof opts?.message === 'string' ? { message: opts.message } : {}), ...fields },
          opts,
          (response) => (typeof response?.value === 'string'
            ? { id: response.value, ...(typeof response.note === 'string' ? { note: response.note } : {}) }
            : undefined),
        );
      },
      // Show a URL to the person, attributed to exactly this session. Same
      // path as `$BROWSER` (lib/open-url), so with no device connected it
      // opens on the server machine instead. Resolves whether it was shown
      // or opened.
      openUrl: async (url) => {
        if (process.platform === 'win32' || typeof url !== 'string' || !isHttpUrl(url)) return false;
        const code = await handleBrowserArguments({
          args: [url],
          env: { ...process.env, PI_SESSION_ID: sessionId },
        });
        return code === 0;
      },
      // A card in the chat: saved in the session as a `pichamber.card` entry,
      // the same entry `pi.appendEntry('pichamber.card', card)` writes.
      card: async (card) => {
        const checked = normalizeExtensionCard(card);
        if (checked.error) throw new TypeError(`pichamber.card: ${checked.error}.`);
        appendSessionEntry(session, CARD_ENTRY_TYPE, checked.card);
      },
      // A control in the composer; `{ id, remove: true }` takes it away.
      control: async (control) => {
        if (!parseComposerControl(control)) {
          throw new TypeError('pichamber.control needs a valid control: an id, a kind (toggle, cycle, action or menu), a label, and a command (for a menu, one per item).');
        }
        composerControls.set(sessionId, control);
      },
      // A panel on the rail. Given top-level fields replace, missing ones
      // stay; `{ id, remove: true }` takes it away.
      panel: async (panel) => {
        const result = extensionPanels.set(sessionId, panel);
        if (result.error) throw new TypeError(`pichamber.panel: ${result.error}.`);
      },
    };

    return {
      select: (title, options, opts) => dialog(
        'select',
        { title, options: options.map((option) => String(option)) },
        opts,
        (response) => (typeof response?.value === 'string' ? response.value : undefined),
      ),
      confirm: (title, message, opts) => dialog(
        'confirm',
        { title, message },
        opts,
        (response) => response?.confirmed === true,
      ),
      input: (title, placeholder, opts) => dialog(
        'input',
        { title, ...(typeof placeholder === 'string' ? { placeholder } : {}) },
        opts,
        (response) => (typeof response?.value === 'string' ? response.value : undefined),
      ),
      // Nothing PiChamber-only goes on `ctx.ui` under a string name, so a
      // method Pi adds later is never shadowed; see `pichamber-api.js`.
      [PICHAMBER_API]: pichamberApi,
      editor: (title, prefill) => dialog(
        'editor',
        { title, ...(typeof prefill === 'string' ? { prefill } : {}) },
        undefined,
        (response) => (typeof response?.value === 'string' ? response.value : undefined),
      ),
      notify: (message, level) => {
        publishForSession('extension.notify', {
          // Random, not a counter: clients keep notices across a daemon restart,
          // and a restarted counter would collide with them and be deduped.
          id: `notice-${sessionId}-${randomUUID()}`,
          message: String(message ?? ''),
          ...(level === 'warning' || level === 'error' ? { level } : { level: 'info' }),
          // Daemon wall clock, same clock as extension.message createdAt.
          createdAt: Date.now(),
        }, sessionId);
      },
      setStatus: (key, text) => {
        if (typeof key !== 'string' || key.length === 0) return;
        // Mirror into server-side normalized state for snapshot / reconnect.
        const statuses = extensionStatusesBySession.get(sessionId) ?? new Map();
        if (typeof text === 'string' && text.length > 0) statuses.set(key, String(text).slice(0, 1000));
        else statuses.delete(key);
        if (statuses.size === 0) extensionStatusesBySession.delete(sessionId);
        else extensionStatusesBySession.set(sessionId, statuses);
        publishForSession('extension.status', {
          key,
          ...(typeof text === 'string' && text.length > 0 ? { text: String(text).slice(0, 1000) } : {}),
        }, sessionId);
      },
      setWidget: (key, content, options) => {
        if (typeof key !== 'string' || key.length === 0) return;
        const placement = options?.placement === 'belowEditor' ? 'belowEditor' : 'aboveEditor';

        // Dispose previous component if any
        disposeComponentWidget(sessionId, key);

        if (typeof content === 'function') {
          try {
            const component = content(tuiStub, extensionTheme);
            if (component && typeof component.render === 'function') {
              const sessionComponents = extensionComponentWidgetsBySession.get(sessionId) ?? new Map();
              sessionComponents.set(key, { component, placement, lastRenderedLines: undefined });
              extensionComponentWidgetsBySession.set(sessionId, sessionComponents);
              renderAndPublishComponentWidget(sessionId, key);
            } else {
              const widgets = extensionWidgetsBySession.get(sessionId);
              if (widgets) {
                widgets.delete(key);
                if (widgets.size === 0) extensionWidgetsBySession.delete(sessionId);
              }
              publishForSession('extension.widget', { key }, sessionId);
            }
          } catch (error) {
            publishForSession('extension.error', {
              source: 'extension.widget',
              event: 'factory',
              message: String(error?.message ?? error ?? 'Extension widget factory error.'),
            }, sessionId);
            const widgets = extensionWidgetsBySession.get(sessionId);
            if (widgets) {
              widgets.delete(key);
              if (widgets.size === 0) extensionWidgetsBySession.delete(sessionId);
            }
            publishForSession('extension.widget', { key }, sessionId);
          }
          return;
        }

        if (content !== undefined && content !== null && !Array.isArray(content)) return;

        const widgets = extensionWidgetsBySession.get(sessionId) ?? new Map();
        const hasLines = Array.isArray(content) && content.length > 0;
        if (hasLines) {
          const lines = content.map((line) => String(line).slice(0, 2000)).slice(0, 100);
          widgets.set(key, { lines, placement });
        } else {
          widgets.delete(key);
        }
        if (widgets.size === 0) extensionWidgetsBySession.delete(sessionId);
        else extensionWidgetsBySession.set(sessionId, widgets);
        publishForSession('extension.widget', {
          key,
          ...(hasLines ? {
            lines: content.map((line) => String(line).slice(0, 2000)).slice(0, 100),
            placement,
          } : {}),
        }, sessionId);
      },
      // Terminal-only surfaces have no PiChamber equivalent yet.
      onTerminalInput: () => () => {},
      setWorkingMessage: (message) => {
        const existing = extensionWorkingBySession.get(sessionId) ?? {};
        const sanitized = typeof message === 'string'
          ? message.replace(/[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f]/g, '').slice(0, MAX_EXTENSION_WORKING_CHARS)
          : undefined;
        const next = { ...existing };
        if (sanitized !== undefined && sanitized.length > 0) {
          next.message = sanitized;
        } else {
          delete next.message;
        }
        if (next.message === undefined && next.visible === undefined) {
          extensionWorkingBySession.delete(sessionId);
        } else {
          extensionWorkingBySession.set(sessionId, next);
        }
        publishForSession('extension.working', {
          ...(next.message !== undefined ? { message: next.message } : {}),
          ...(next.visible !== undefined ? { visible: next.visible } : {}),
        }, sessionId);
      },
      setWorkingVisible: (visible) => {
        const existing = extensionWorkingBySession.get(sessionId) ?? {};
        const next = { ...existing };
        if (typeof visible === 'boolean') {
          next.visible = visible;
        } else {
          delete next.visible;
        }
        if (next.message === undefined && next.visible === undefined) {
          extensionWorkingBySession.delete(sessionId);
        } else {
          extensionWorkingBySession.set(sessionId, next);
        }
        publishForSession('extension.working', {
          ...(next.message !== undefined ? { message: next.message } : {}),
          ...(next.visible !== undefined ? { visible: next.visible } : {}),
        }, sessionId);
      },
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (value) => {
        const title = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_EXTENSION_TITLE_CHARS);
        if (title) extensionTitlesBySession.set(sessionId, title);
        else extensionTitlesBySession.delete(sessionId);
        publishForSession('extension.title', title ? { title } : {}, sessionId);
      },
      // Pi components render on the daemon; browsers show the lines and
      // send keys back (extension-custom-host.js).
      custom: (factory, options) => (customHost ? customHost.open(sessionId, factory, options) : Promise.resolve(undefined)),
      // The browser inserts pasted text at its selection; the mirror appends.
      // The revision is intentionally left unchanged (browser revisions are
      // client-clock based, so a daemon bump could reject a skewed client): any
      // divergence or older in-flight update is corrected by the browser's next
      // draft sync, which follows the paste/set it applies.
      pasteToEditor: (value) => {
        const text = String(value ?? '').slice(0, MAX_EXTENSION_EDITOR_TEXT_CHARS);
        const current = extensionDraftBySession.get(sessionId);
        const currentText = current?.text ?? '';
        const nextText = (currentText + text).slice(0, MAX_EXTENSION_EDITOR_TEXT_CHARS);
        extensionDraftBySession.set(sessionId, {
          text: nextText,
          revision: current?.revision ?? 0,
        });
        publishForSession('extension.editor', {
          text,
          mode: 'paste',
        }, sessionId);
      },
      setEditorText: (value) => {
        const text = String(value ?? '').slice(0, MAX_EXTENSION_EDITOR_TEXT_CHARS);
        const current = extensionDraftBySession.get(sessionId);
        extensionDraftBySession.set(sessionId, {
          text,
          revision: current?.revision ?? 0,
        });
        publishForSession('extension.editor', {
          text,
          mode: 'set',
        }, sessionId);
      },
      getEditorText: () => {
        if (!extensionDraftTrackedSessions.has(sessionId)) {
          extensionDraftTrackedSessions.add(sessionId);
          publishForSession('extension.editor.track', { enabled: true }, sessionId);
        }
        return extensionDraftBySession.get(sessionId)?.text ?? '';
      },
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: 'Theme switching is not supported in PiChamber sessions.' }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
      // Extensions style status/widget strings with Theme helpers. Semantic
      // colors are encoded as truecolor escape markers decoded by PiChamber UI.
      get theme() {
        return extensionTheme;
      },
    };
  };

  const reloadSession = async (session) => {
    clearExtensionState(session.sessionId, 'reload');
    const providerObserver = session.modelRuntime?.[PROVIDER_OBSERVER];
    if (providerObserver) providerObserver.suppress = true;
    try {
      await session.reload();
    } finally {
      if (providerObserver) providerObserver.suppress = false;
      // `session_start` ran inside reload(); a failed reload starts the
      // grace too, so stale panels never outlive it.
      extensionPanels.sessionStarted(session.sessionId);
    }
    publishCatalogChange(session.sessionId, { providers: true, resources: true, commands: true });
  };

  const buildExtensionBindings = (session) => {
    installMutationObservers(session);
    return {
      uiContext: createExtensionUIContext(session.sessionId, session),
      // PiChamber hosts `ctx.ui.custom()` components and draws them in the
      // browser (extension-custom-host.js), so extensions see a TUI by
      // default. The "Extension interface" setting can report RPC instead, so
      // extensions that branch on the mode use standard dialogs; custom()
      // stays hosted. Header, footer, editor and raw terminal input stay
      // no-ops (plan 5.5).
      mode: resolveExtensionMode(),
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: async (options) => {
          const owner = findRuntimeBySessionId(session.sessionId);
          if (!owner) throw new Error('Session runtime is no longer available.');
          return owner.newSession(options);
        },
        fork: async (entryId, forkOptions) => {
          const owner = findRuntimeBySessionId(session.sessionId);
          if (!owner) throw new Error('Session runtime is no longer available.');
          const result = await owner.fork(entryId, forkOptions);
          return { cancelled: result.cancelled };
        },
        navigateTree: async (targetId, navigateOptions) => {
          const result = await session.navigateTree(targetId, {
            summarize: navigateOptions?.summarize,
            customInstructions: navigateOptions?.customInstructions,
            replaceInstructions: navigateOptions?.replaceInstructions,
            label: navigateOptions?.label,
          });
          return { cancelled: result.cancelled };
        },
        switchSession: async (sessionPath, switchOptions) => {
          const owner = findRuntimeBySessionId(session.sessionId);
          if (!owner) throw new Error('Session runtime is no longer available.');
          return owner.switchSession(sessionPath, switchOptions);
        },
        reload: () => reloadSession(session),
      },
      shutdownHandler: () => requestSessionShutdown?.(session.sessionId),
      onError: (error) => {
        publishForSession('extension.error', {
          // Publish the extension display name instead of the server path.
          source: typeof error?.extensionPath === 'string' && error.extensionPath.length > 0
            ? resolveExtensionName(session, error.extensionPath)
            : 'unknown',
          ...(typeof error?.event === 'string' ? { event: error.event } : {}),
          message: String(error?.error ?? 'Unknown extension error.'),
        }, session.sessionId);
      },
    };
  };


  // Resolves a pending extension dialog. Unknown or already-settled request
  // ids resolve to `{ resolved: false }` instead of throwing: a stale client
  // retry must never tear down the shared daemon socket.
  const resolveExtensionDialog = async (payload) => {
    if (!payload || typeof payload.requestId !== 'string' || payload.requestId.length === 0) {
      throw protocolError('INVALID_ARGUMENT', 'The extension dialog response is invalid.');
    }
    const pending = pendingExtensionDialogs.get(payload.requestId);
    if (!pending) {
      return { resolved: false };
    }
    if (payload.directory !== undefined) await resolveDirectory(payload.directory);
    if (payload.cancelled === true) {
      // Dialog closures derive their typed result (undefined/false) from an
      // empty response, which mirrors a timeout or explicit cancellation.
      pending.settle({}, 'cancelled');
    } else if (payload.confirmed === true) {
      pending.settle({ confirmed: true });
    } else if (pending.payload?.method === 'choose') {
      // Only an id the dialog offered resolves it; anything else is a bad
      // request and leaves the question open for a real answer.
      if (payload.value === undefined && payload.note === undefined) {
        pending.settle({});
      } else {
        const answer = validateExtensionChoiceAnswer(pending.payload, payload.value, payload.note);
        if (!answer) throw protocolError('INVALID_ARGUMENT', 'The extension choice response is invalid.');
        pending.settle({ value: answer.id, ...(answer.note ? { note: answer.note } : {}) });
      }
    } else if (typeof payload.value === 'string') {
      pending.settle({ value: payload.value });
    } else if (payload.values && typeof payload.values === 'object' && !Array.isArray(payload.values)) {
      const values = {};
      for (const [key, entry] of Object.entries(payload.values)) {
        if (typeof key === 'string' && key.length > 0 && key.length <= 128 && typeof entry === 'string' && entry.length <= 8_000) {
          values[key] = entry;
        }
      }
      if (pending.payload?.method !== 'form' || !validateExtensionFormValues(pending.payload.fields, values)) {
        throw protocolError('INVALID_ARGUMENT', 'The extension form response is invalid.');
      }
      pending.settle({ values });
    } else {
      pending.settle({});
    }
    return { resolved: true };
  };

  const publishExtensionCustomMessage = (sessionId, message, directory = getDefaultDirectory()) => {
    if (typeof message.customType !== 'string' || message.customType.length === 0) return;
    // Context-only custom messages (display: false) are not user-visible content.
    if (message.display === false) return;
    const text = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? textFromContent(message.content)
        : '';
    const timestamp = Number.isFinite(message.timestamp) ? message.timestamp : Date.now();
    // A throwing renderer never breaks publication: the message still goes
    // out with text/details and other sessions are unaffected.
    let render;
    try {
      const ownerSession = findRuntimeBySessionId(sessionId)?.session;
      if (ownerSession && typeof renderExtensionMessage === 'function') {
        render = renderExtensionMessage(ownerSession, message);
      }
    } catch {
      render = undefined;
    }
    publish('extension.message', {
      id: `custom-${sessionId}-${getSequence() + 1}`,
      customType: message.customType,
      text: redactAttachmentPaths(text),
      ...(message.details !== undefined ? { details: redactAttachmentValues(message.details) } : {}),
      ...(render ? { render } : {}),
      createdAt: timestamp,
    }, sessionId, directory);
  };

  const updateExtensionDraft = (sessionId, text, revision) => {
    if (typeof sessionId !== 'string' || !sessionId) return { accepted: false };
    if (!extensionDraftTrackedSessions.has(sessionId)) return { accepted: false };
    if (typeof text !== 'string' || text.length > MAX_EXTENSION_EDITOR_TEXT_CHARS) return { accepted: false };
    if (!Number.isSafeInteger(revision) || revision < 0) return { accepted: false };
    const current = extensionDraftBySession.get(sessionId);
    if (current && Number.isSafeInteger(current.revision) && revision <= current.revision) {
      return { accepted: false };
    }
    extensionDraftBySession.set(sessionId, { text, revision });
    return { accepted: true };
  };

  const resetExtensionDraft = (sessionId) => {
    if (!sessionId) return;
    // Untracked sessions without a mirror stay untouched, so ordinary prompts
    // never allocate draft state.
    const current = extensionDraftBySession.get(sessionId);
    if (current) extensionDraftBySession.set(sessionId, { text: '', revision: current.revision });
  };

  const getSnapshotState = (sessionId) => {
    if (!sessionId) return {};
    const statuses = extensionStatusesBySession.get(sessionId);
    const widgets = extensionWidgetsBySession.get(sessionId);
    const title = extensionTitlesBySession.get(sessionId);
    const dialogs = [...pendingExtensionDialogs.values()]
      .filter((pending) => pending.sessionId === sessionId)
      .map((pending) => pending.payload);
    const working = extensionWorkingBySession.get(sessionId);
    const draftTracked = extensionDraftTrackedSessions.has(sessionId);
    const surfaces = customHost?.snapshot(sessionId);
    const controls = composerControls.snapshot(sessionId);
    const panels = extensionPanels.snapshot(sessionId);
    return {
      ...(statuses?.size ? { statuses: [...statuses.entries()].map(([key, text]) => ({ key, text })) } : {}),
      ...(controls ? { controls } : {}),
      ...(panels ? { panels } : {}),
      ...(widgets?.size ? { widgets: [...widgets.entries()].map(([key, widget]) => ({ key, ...widget })) } : {}),
      ...(dialogs.length ? { dialogs } : {}),
      ...(title ? { title } : {}),
      ...(working ? { working: { ...working } } : {}),
      ...(draftTracked ? { draftTracked: true } : {}),
      ...(surfaces ? { surfaces } : {}),
    };
  };

  return {
    buildExtensionBindings,
    clearExtensionState,
    getSnapshotState,
    publishExtensionCustomMessage,
    reloadSession,
    resetExtensionDraft,
    resolveExtensionDialog,
    updateExtensionDraft,
    resolveComposerControl: composerControls.resolve,
    // A recreated runtime's `session_start` has run (the daemon calls this
    // for each runtime once a recreation ends; `reloadSession` calls
    // `sessionStarted` itself).
    extensionSessionStarted: extensionPanels.sessionStarted,
    // After a recreation, drop stale panels of sessions that did not come back.
    removeStaleExtensionPanels: extensionPanels.removeStaleWhere,
    // A draft dies with a recreation: its panels end at once (marked draft).
    clearExtensionPanels: extensionPanels.clear,
  };
};
