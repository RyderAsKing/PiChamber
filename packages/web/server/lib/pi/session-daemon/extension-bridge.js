import { randomUUID } from 'node:crypto';

import { CARD_ENTRY_TYPE, normalizeExtensionCard } from '../extension-card.js';
import {
  projectExtensionChooseFields,
  sanitizeExtensionFormFields,
  validateExtensionChoiceAnswer,
  validateExtensionFormValues,
} from '../extension-protocol.js';
import { handleBrowserArguments, isHttpUrl } from '../../open-url/browser-handler.mjs';
import { textFromContent } from './attachments.js';
import { createComposerControls, parseComposerControl } from './extension-controls.js';
import { TUI_WITHOUT_TERMINAL, disposeComponent } from './extension-custom-host.js';
import { createExtensionPanels } from './extension-panels.js';
import { resolveExtensionName } from './extension-name.js';
import { createExtensionTheme } from './extension-theme.js';
import { invalidArgument } from './ipc-protocol.js';
import { PICHAMBER_API } from './pichamber-api.js';

const MAX_EDITOR_TEXT_CHARS = 100_000;
const MAX_TITLE_CHARS = 256;
const MAX_WORKING_CHARS = 200;
const MAX_STATUS_CHARS = 1000;
const MAX_WIDGET_LINES = 100;
const MAX_WIDGET_LINE_CHARS = 2000;
const COMPONENT_WIDGET_WIDTH = 100;
const COMPONENT_RENDER_THROTTLE_MS = 100;
const PROVIDER_OBSERVER = Symbol('pichamber.extension-provider-observer');
const LABEL_OBSERVER = Symbol('pichamber.extension-label-observer');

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
  const { id } = entry.data?.ui ?? entry.data ?? {};
  return typeof id === 'string' && id.length > 0;
};

const widgetLines = (lines) => lines.slice(0, MAX_WIDGET_LINES).map((line) => String(line).slice(0, MAX_WIDGET_LINE_CHARS));
const editorText = (value) => String(value ?? '').slice(0, MAX_EDITOR_TEXT_CHARS);

/** Keep the count of waiting requests. A failure there never holds back a dialog. */
const countDialog = (update) => {
  try {
    update();
  } catch {}
};

/** Runs `after` each time an object's method has returned. */
const afterCall = (target, method, after) => {
  const original = target[method].bind(target);
  target[method] = (...args) => {
    const result = original(...args);
    after();
    return result;
  };
};

/**
 * What Pi extensions show and ask in a session, as public stream events. Pi
 * runs them inside each session runtime; their dialogs, notices, statuses and
 * widgets are translated here, and `extensions.respond` answers a dialog.
 *
 * `findStartingSession` names a session Pi is still starting, as
 * `{ session, cwd }`: what its extensions publish from `session_start` carries
 * its own folder.
 */
export const createExtensionBridge = ({
  publish,
  resolveDirectory,
  redactAttachmentPaths,
  redactAttachmentValues,
  findRuntimeBySessionId,
  findStartingSession = () => undefined,
  getDefaultDirectory,
  getSequence,
  renderExtensionMessage,
  appendSessionEntry,
  requestSessionShutdown,
  pendingInput,
  customHost,
  // The `ctx.mode` new bindings report (extension-ui-mode.js).
  resolveExtensionMode = () => 'tui',
}) => {
  /** What the extensions of each session have on screen. */
  const sessions = new Map();
  const stateOf = (sessionId) => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        statuses: new Map(),
        widgets: new Map(),
        /** Widgets a Pi component draws: key -> `{ component, placement, lines }`. */
        components: new Map(),
        renderTimer: undefined,
        title: '',
        working: {},
        /** The composer's text, once an extension asked for it: browsers then keep it in sync. */
        draft: { text: '', revision: -1 },
        tracksDraft: false,
      };
      sessions.set(sessionId, state);
    }
    return state;
  };

  /** Dialogs that wait for an answer, by request id. */
  const dialogs = new Map();
  const cancelDialogs = (sessionId, reason) => {
    for (const dialog of dialogs.values()) {
      if (sessionId === undefined || dialog.sessionId === sessionId) dialog.settle({}, reason);
    }
  };

  const directoryForSession = (sessionId) => findRuntimeBySessionId(sessionId)?.cwd
    || findStartingSession(sessionId)?.cwd
    || getDefaultDirectory();
  const publishForSession = (event, payload, sessionId) => publish(event, payload, sessionId, directoryForSession(sessionId));

  const composerControls = createComposerControls({
    publish: (sessionId, payload) => publishForSession('extension.control', payload, sessionId),
  });
  const extensionPanels = createExtensionPanels({
    publish: (sessionId, payload) => publishForSession('extension.panel', payload, sessionId),
  });

  // Widgets.

  const showWidget = (sessionId, key, lines, placement) => {
    const { widgets } = stateOf(sessionId);
    const widget = lines.length > 0 ? { lines, placement } : undefined;
    if (widget) widgets.set(key, widget);
    else widgets.delete(key);
    publishForSession('extension.widget', { key, ...widget }, sessionId);
  };

  const dropComponent = (sessionId, key) => {
    const { components } = stateOf(sessionId);
    const drawn = components.get(key);
    components.delete(key);
    disposeComponent(drawn?.component);
  };

  const failWidget = (sessionId, key, event, error) => {
    publishForSession('extension.error', {
      source: 'extension.widget',
      event,
      message: String(error?.message ?? error ?? `Extension widget ${event} error.`),
    }, sessionId);
    dropComponent(sessionId, key);
    showWidget(sessionId, key, []);
  };

  const renderComponent = (sessionId, key, drawn) => {
    let lines;
    try {
      const rendered = drawn.component.render(COMPONENT_WIDGET_WIDTH);
      lines = widgetLines(Array.isArray(rendered) ? rendered : []);
    } catch (error) {
      failWidget(sessionId, key, 'render', error);
      return;
    }
    if (drawn.lines?.length === lines.length && lines.every((line, index) => line === drawn.lines[index])) return;
    drawn.lines = lines;
    showWidget(sessionId, key, lines, drawn.placement);
  };
  const renderComponents = (sessionId) => {
    for (const [key, drawn] of sessions.get(sessionId)?.components ?? []) renderComponent(sessionId, key, drawn);
  };

  const createWidgetTui = (sessionId) => ({
    ...TUI_WITHOUT_TERMINAL,
    terminal: { columns: COMPONENT_WIDGET_WIDTH, rows: 30 },
    requestRender: () => {
      const state = sessions.get(sessionId);
      if (!state?.components.size) return;
      state.renderTimer ??= setTimeout(() => {
        state.renderTimer = undefined;
        renderComponents(sessionId);
      }, COMPONENT_RENDER_THROTTLE_MS);
    },
    renderNow: () => renderComponents(sessionId),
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
  });

  // The end of a session's extensions.

  /** `reason`: `reload` and `recreate` start the same session's extensions again; anything else ends them. */
  const clearSession = (sessionId, reason) => {
    // custom() surfaces end first: their promises resolve `undefined` and
    // their dismiss events go out before the rest of the state is dropped.
    customHost?.clear(sessionId, reason === 'reload' ? 'reload' : 'session-closed');
    const state = sessions.get(sessionId);
    if (state) {
      clearTimeout(state.renderTimer);
      sessions.delete(sessionId);
      for (const { component } of state.components.values()) disposeComponent(component);
      for (const key of state.statuses.keys()) publishForSession('extension.status', { key }, sessionId);
      for (const key of state.widgets.keys()) publishForSession('extension.widget', { key }, sessionId);
      if (state.title) publishForSession('extension.title', {}, sessionId);
      if (Object.keys(state.working).length > 0) publishForSession('extension.working', {}, sessionId);
      // Stop browser draft sync; a later getEditorText() call re-enables it.
      if (state.tracksDraft) publishForSession('extension.editor.track', { enabled: false }, sessionId);
    }
    composerControls.clear(sessionId);
    // A reload or runtime recreation keeps panels, marked stale, so an open
    // panel does not flash closed; `extensionSessionStarted` gives the new
    // runtime 3 seconds to declare them again.
    if (reason === 'reload' || reason === 'recreate') extensionPanels.markStale(sessionId);
    else extensionPanels.clear(sessionId);
    cancelDialogs(sessionId, 'session-closed');
  };

  /** Without a session: every one, for a daemon that stops or creates all its runtimes again. */
  const clearExtensionState = (sessionId, reason) => {
    if (sessionId) {
      clearSession(sessionId, reason);
      return;
    }
    customHost?.clear(undefined, 'daemon-stopped');
    for (const id of new Set([...sessions.keys(), ...composerControls.sessionIds(), ...extensionPanels.sessionIds()])) {
      clearSession(id, reason);
    }
    cancelDialogs(undefined, 'daemon-stopped');
  };

  /** Tell clients when an extension changes the model providers or a label in the session tree. */
  const watchSession = ({ sessionId, modelRuntime, sessionManager }) => {
    if (modelRuntime?.[PROVIDER_OBSERVER]) modelRuntime[PROVIDER_OBSERVER].sessionId = sessionId;
    else if (modelRuntime) {
      const observer = { sessionId, paused: false };
      Object.defineProperty(modelRuntime, PROVIDER_OBSERVER, { value: observer });
      for (const method of ['registerProvider', 'registerNativeProvider', 'unregisterProvider']) {
        if (modelRuntime[method]) {
          afterCall(modelRuntime, method, () => {
            if (!observer.paused) publishForSession('extension.catalog', { providers: true }, observer.sessionId);
          });
        }
      }
    }
    if (sessionManager?.appendLabelChange && !sessionManager[LABEL_OBSERVER]) {
      Object.defineProperty(sessionManager, LABEL_OBSERVER, { value: true });
      afterCall(sessionManager, 'appendLabelChange', () => publishForSession('session.tree.updated', {}, sessionId));
    }
  };

  const createUiContext = (session) => {
    const { sessionId } = session;
    const theme = createExtensionTheme();
    const tui = createWidgetTui(sessionId);

    /** Ask the person. `read` turns the answer, `{}` when there is none, into what the call resolves. */
    const dialog = (method, fields, opts, read) => {
      const signal = opts?.signal;
      // An already-aborted signal never fires `abort`, so the dialog would
      // never settle. Cancel up front like Pi's TUI: nothing is shown and no
      // pending input is recorded. The same goes for a turn being stopped.
      if (signal?.aborted || session.agent?.signal?.aborted) return Promise.resolve(read({}));
      const requestId = randomUUID();
      return new Promise((resolve) => {
        const settle = (response, reason = 'answered') => {
          if (!dialogs.delete(requestId)) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          publishForSession('extension.dialog.dismiss', { requestId, reason }, sessionId);
          countDialog(() => pendingInput?.close(sessionId, requestId));
          resolve(read(response));
        };
        const onAbort = () => settle({}, 'aborted');
        const timer = opts?.timeout ? setTimeout(() => settle({}, 'timeout'), opts.timeout) : undefined;
        signal?.addEventListener('abort', onAbort, { once: true });
        const payload = {
          requestId,
          method,
          ...fields,
          ...(Number.isFinite(opts?.timeout) ? { timeoutMs: opts.timeout } : {}),
        };
        dialogs.set(requestId, { sessionId, settle, payload });
        publishForSession('extension.dialog', payload, sessionId);
        countDialog(() => pendingInput?.open({ sessionId, directory: directoryForSession(sessionId), requestId, kind: 'input' }));
      });
    };
    const valueOf = ({ value }) => value;

    const setWorking = (field, value) => {
      const state = stateOf(sessionId);
      const { [field]: _previous, ...rest } = state.working;
      state.working = value === undefined ? rest : { ...rest, [field]: value };
      publishForSession('extension.working', state.working, sessionId);
    };

    /**
     * Put text in the composer. The browser inserts pasted text at its
     * selection; the mirror appends. The revision stays as it is (browser
     * revisions are client-clock based, so a daemon bump could reject a skewed
     * client): the browser's next draft sync corrects any difference.
     */
    const writeDraft = (mode, value) => {
      const { draft } = stateOf(sessionId);
      const text = editorText(value);
      draft.text = mode === 'paste' ? editorText(draft.text + text) : text;
      publishForSession('extension.editor', { text, mode }, sessionId);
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
          ({ values }) => values,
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
          ({ value, note }) => (value === undefined ? undefined : { id: value, ...(note ? { note } : {}) }),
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
      select: (title, options, opts) => dialog('select', { title, options: options.map((option) => String(option)) }, opts, valueOf),
      confirm: (title, message, opts) => dialog('confirm', { title, message }, opts, ({ confirmed }) => confirmed === true),
      input: (title, placeholder, opts) => dialog(
        'input',
        { title, ...(typeof placeholder === 'string' ? { placeholder } : {}) },
        opts,
        valueOf,
      ),
      editor: (title, prefill) => dialog('editor', { title, ...(typeof prefill === 'string' ? { prefill } : {}) }, undefined, valueOf),
      // Nothing PiChamber-only goes on `ctx.ui` under a string name, so a
      // method Pi adds later is never shadowed; see `pichamber-api.js`.
      [PICHAMBER_API]: pichamberApi,
      notify: (message, level) => publishForSession('extension.notify', {
        // Random, not a counter: clients keep notices across a daemon restart,
        // and a restarted counter would collide with them and be deduped.
        id: `notice-${sessionId}-${randomUUID()}`,
        message: String(message ?? ''),
        level: level === 'warning' || level === 'error' ? level : 'info',
        // Daemon wall clock, same clock as extension.message createdAt.
        createdAt: Date.now(),
      }, sessionId),
      setStatus: (key, value) => {
        if (typeof key !== 'string' || key.length === 0) return;
        const text = typeof value === 'string' ? value.slice(0, MAX_STATUS_CHARS) : '';
        const { statuses } = stateOf(sessionId);
        if (text) statuses.set(key, text);
        else statuses.delete(key);
        publishForSession('extension.status', { key, ...(text ? { text } : {}) }, sessionId);
      },
      setWidget: (key, content, options) => {
        if (typeof key !== 'string' || key.length === 0) return;
        const placement = options?.placement === 'belowEditor' ? 'belowEditor' : 'aboveEditor';
        dropComponent(sessionId, key);
        if (typeof content !== 'function') {
          if (Array.isArray(content) || content === undefined || content === null) {
            showWidget(sessionId, key, widgetLines(content ?? []), placement);
          }
          return;
        }
        let component;
        try {
          component = content(tui, theme);
        } catch (error) {
          failWidget(sessionId, key, 'factory', error);
          return;
        }
        if (typeof component?.render !== 'function') {
          showWidget(sessionId, key, []);
          return;
        }
        const drawn = { component, placement };
        stateOf(sessionId).components.set(key, drawn);
        renderComponent(sessionId, key, drawn);
      },
      setWorkingMessage: (message) => setWorking('message', typeof message === 'string'
        ? message.replace(/[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f]/g, '').slice(0, MAX_WORKING_CHARS) || undefined
        : undefined),
      setWorkingVisible: (visible) => setWorking('visible', typeof visible === 'boolean' ? visible : undefined),
      setTitle: (value) => {
        const title = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
        stateOf(sessionId).title = title;
        publishForSession('extension.title', title ? { title } : {}, sessionId);
      },
      custom: (factory, options) => customHost.open(sessionId, factory, options),
      pasteToEditor: (value) => writeDraft('paste', value),
      setEditorText: (value) => writeDraft('set', value),
      getEditorText: () => {
        const state = stateOf(sessionId);
        if (!state.tracksDraft) {
          state.tracksDraft = true;
          publishForSession('extension.editor.track', { enabled: true }, sessionId);
        }
        return state.draft.text;
      },
      // Terminal-only parts have no PiChamber equivalent.
      onTerminalInput: () => () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setFooter: () => {},
      setHeader: () => {},
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: 'Theme switching is not supported in PiChamber sessions.' }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
      // Extensions style status and widget strings with it: its colours are
      // names the browser turns into its own (extension-theme.js).
      theme,
    };
  };

  const reloadSession = async (session) => {
    clearExtensionState(session.sessionId, 'reload');
    const observer = session.modelRuntime?.[PROVIDER_OBSERVER];
    if (observer) observer.paused = true;
    try {
      await session.reload();
    } finally {
      if (observer) observer.paused = false;
      // `session_start` ran inside reload(); a failed reload starts the
      // grace too, so stale panels never outlive it.
      extensionPanels.sessionStarted(session.sessionId);
    }
    publishForSession('extension.catalog', { providers: true, resources: true, commands: true }, session.sessionId);
  };

  const buildExtensionBindings = (session) => {
    watchSession(session);
    const owner = () => {
      const runtime = findRuntimeBySessionId(session.sessionId);
      if (!runtime) throw new Error('Session runtime is no longer available.');
      return runtime;
    };
    return {
      uiContext: createUiContext(session),
      // PiChamber hosts `ctx.ui.custom()` components and draws them in the
      // browser (extension-custom-host.js), so extensions see a TUI by
      // default. The "Extension interface" setting can report RPC instead, so
      // extensions that branch on the mode use standard dialogs; custom()
      // stays hosted.
      mode: resolveExtensionMode(),
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: async (options) => owner().newSession(options),
        fork: async (entryId, options) => {
          const { cancelled } = await owner().fork(entryId, options);
          return { cancelled };
        },
        navigateTree: async (targetId, options) => {
          const { cancelled } = await session.navigateTree(targetId, options);
          return { cancelled };
        },
        switchSession: async (sessionPath, options) => owner().switchSession(sessionPath, options),
        reload: () => reloadSession(session),
      },
      shutdownHandler: () => requestSessionShutdown(session.sessionId),
      onError: ({ extensionPath, event, error }) => publishForSession('extension.error', {
        // The extension's display name, never its path on the server.
        source: extensionPath ? resolveExtensionName(session, extensionPath) : 'unknown',
        ...(event ? { event } : {}),
        message: String(error ?? 'Unknown extension error.'),
      }, session.sessionId),
    };
  };

  /** What an answer from a browser settles a dialog with. Throws for one the dialog cannot take. */
  const readAnswer = ({ method, fields, ...dialog }, { confirmed, value, note, values }) => {
    if (confirmed === true) return { confirmed };
    if (method === 'choose') {
      // Only an id the dialog offered resolves it; anything else is a bad
      // request and leaves the question open for a real answer.
      if (value === undefined && note === undefined) return {};
      const answer = validateExtensionChoiceAnswer(dialog, value, note);
      if (!answer) throw invalidArgument('The extension choice response is invalid.');
      return { value: answer.id, note: answer.note };
    }
    if (typeof value === 'string') return { value };
    if (!values || typeof values !== 'object' || Array.isArray(values)) return {};
    const known = Object.fromEntries(Object.entries(values).filter(([key, entry]) => (
      key.length > 0 && key.length <= 128 && typeof entry === 'string' && entry.length <= 8_000)));
    if (method !== 'form' || !validateExtensionFormValues(fields, known)) {
      throw invalidArgument('The extension form response is invalid.');
    }
    return { values: known };
  };

  /**
   * Answer a dialog. One that is unknown or already settled is
   * `{ resolved: false }`, not an error: another device may have answered.
   */
  const resolveExtensionDialog = async (payload) => {
    if (typeof payload.requestId !== 'string' || payload.requestId.length === 0) {
      throw invalidArgument('The extension dialog response is invalid.');
    }
    if (!dialogs.has(payload.requestId)) return { resolved: false };
    if (payload.directory !== undefined) await resolveDirectory(payload.directory);
    const dialog = dialogs.get(payload.requestId);
    if (!dialog) return { resolved: false };
    if (payload.cancelled === true) dialog.settle({}, 'cancelled');
    else dialog.settle(readAnswer(dialog.payload, payload));
    return { resolved: true };
  };

  /** An extension's own message, `pi.sendMessage()`. One with `display: false` is only for the model. */
  const publishExtensionCustomMessage = (sessionId, message, directory) => {
    if (!message.customType || message.display === false) return;
    const session = findRuntimeBySessionId(sessionId)?.session;
    const render = session && renderExtensionMessage(session, message);
    publish('extension.message', {
      id: `custom-${sessionId}-${getSequence() + 1}`,
      customType: message.customType,
      text: redactAttachmentPaths(textFromContent(message.content)),
      ...(message.details !== undefined ? { details: redactAttachmentValues(message.details) } : {}),
      ...(render ? { render } : {}),
      createdAt: Number.isFinite(message.timestamp) ? message.timestamp : Date.now(),
    }, sessionId, directory);
  };

  /** The composer's text in a browser. Only a newer revision counts, and only once an extension asked. */
  const updateExtensionDraft = (sessionId, text, revision) => {
    const state = sessions.get(sessionId);
    if (!state?.tracksDraft || text.length > MAX_EDITOR_TEXT_CHARS || revision <= state.draft.revision) return { accepted: false };
    state.draft = { text, revision };
    return { accepted: true };
  };

  /** The prompt was sent, so the composer is empty. */
  const resetExtensionDraft = (sessionId) => {
    const state = sessions.get(sessionId);
    if (state) state.draft.text = '';
  };

  const getSnapshotState = (sessionId) => {
    const { statuses, widgets, title, working, tracksDraft } = sessions.get(sessionId) ?? {};
    const waiting = [...dialogs.values()].filter((dialog) => dialog.sessionId === sessionId).map(({ payload }) => payload);
    const surfaces = customHost?.snapshot(sessionId);
    const controls = composerControls.snapshot(sessionId);
    const panels = extensionPanels.snapshot(sessionId);
    return {
      ...(statuses?.size ? { statuses: [...statuses].map(([key, text]) => ({ key, text })) } : {}),
      ...(controls ? { controls } : {}),
      ...(panels ? { panels } : {}),
      ...(widgets?.size ? { widgets: [...widgets].map(([key, widget]) => ({ key, ...widget })) } : {}),
      ...(waiting.length ? { dialogs: waiting } : {}),
      ...(title ? { title } : {}),
      ...(working && Object.keys(working).length ? { working } : {}),
      ...(tracksDraft ? { draftTracked: true } : {}),
      ...(surfaces ? { surfaces } : {}),
    };
  };

  return {
    buildExtensionBindings,
    clearExtensionState,
    cancelDialogs,
    getSnapshotState,
    publishExtensionCustomMessage,
    reloadSession,
    resetExtensionDraft,
    resolveExtensionDialog,
    updateExtensionDraft,
    resolveComposerControl: composerControls.resolve,
    /** A recreated runtime's `session_start` has run: stale panels get their grace. */
    extensionSessionStarted: extensionPanels.sessionStarted,
    /** After a recreation, drop stale panels of sessions that did not come back. */
    removeStaleExtensionPanels: extensionPanels.removeStaleWhere,
    /** A draft dies with a recreation: its panels end at once. */
    clearExtensionPanels: extensionPanels.clear,
  };
};
