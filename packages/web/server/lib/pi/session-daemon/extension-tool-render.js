// Draws the tool calls of extensions that bring their own renderer, as Pi's
// terminal would, into ANSI lines a browser can show.
export const TOOL_RENDER_WIDTH = 100;
export const MAX_TOOL_RENDER_LINES = 200;
export const MAX_TOOL_RENDER_LINE_CHARS = 2000;
export const TOOL_RENDER_THROTTLE_MS = 250;

const THEME_KEYS = ['@earendil-works/pi-coding-agent:theme', '@mariozechner/pi-coding-agent:theme'].map((name) => Symbol.for(name));

/** Extensions that import Pi's theme read it from here. */
export const installExtensionGlobalTheme = (theme) => {
  if (globalThis[THEME_KEYS[0]]) return;
  for (const key of THEME_KEYS) globalThis[key] = theme;
};

/**
 * The `KeybindingHints` Pi passes to renderers. Pi's keybindings are terminal
 * shortcuts, and PiChamber binds none of them: a row expands on click, not
 * with `ctrl+o`. So there is no key, and a hint is only its description: Pi's
 * `(40 more lines, ctrl+o to expand)` reads `(40 more lines, to expand)`.
 */
export const createKeybindingHints = (theme) => ({
  keyText: () => '',
  keyHint: (_keybinding, description) => {
    const text = String(description ?? '');
    return theme ? theme.fg('muted', text) : text;
  },
});

/** The lines of a TUI component, bounded. Undefined when it draws nothing or fails. */
export const renderComponentLines = (createComponent) => {
  try {
    const lines = createComponent()?.render(TOOL_RENDER_WIDTH);
    if (!Array.isArray(lines) || lines.length === 0) return undefined;
    // pi-tui pads lines to the render width; the UI wraps nothing, so drop the padding.
    return lines.slice(0, MAX_TOOL_RENDER_LINES).map((line) => String(line ?? '').replace(/ +$/, '').slice(0, MAX_TOOL_RENDER_LINE_CHARS));
  } catch {
    return undefined;
  }
};

/** A renderer an extension registered, asked of its session's runner. */
export const findRenderer = (ask) => {
  try {
    return ask();
  } catch {
    return undefined;
  }
};

/** A render of `{ call?, result?, resultExpanded? }`, or undefined when nothing was drawn. */
const withoutEmpty = (slots) => {
  const drawn = Object.entries(slots).filter(([, lines]) => lines);
  return drawn.length > 0 ? Object.fromEntries(drawn) : undefined;
};

export const createExtensionToolRenderer = ({ theme }) => {
  /** Running calls: what Pi keeps for a renderer between draws, and the last update. */
  const running = new Map();
  /** Renders of finished calls, by their result message: a result belongs to one call. */
  const settled = new WeakMap();
  const hints = createKeybindingHints(theme);
  const keyOf = ({ sessionId, toolCallId }) => `${sessionId}\u0000${toolCallId}`;
  const createEntry = (call) => ({ call, state: {}, components: {}, callLines: undefined, lastRenderAt: 0, timer: undefined, publish: undefined });
  const entryFor = (call) => {
    const key = keyOf(call);
    if (!running.has(key)) running.set(key, createEntry(call));
    return running.get(key);
  };

  const drawSlot = (entry, slot, { isPartial = false, isError = false }, draw) => renderComponentLines(() => {
    const { toolCallId, args, cwd } = entry.call;
    const component = draw(args, {
      args,
      toolCallId,
      invalidate: () => scheduleRender(entry),
      lastComponent: entry.components[slot],
      state: entry.state,
      cwd,
      executionStarted: true,
      argsComplete: true,
      isPartial,
      expanded: slot === 'resultExpanded',
      showImages: false,
      isError,
      ...hints,
    });
    entry.components[slot] = component;
    return component;
  });

  const drawCall = (entry) => {
    const { definition } = entry.call;
    entry.callLines = definition.renderCall && drawSlot(entry, 'call', {}, (args, context) => definition.renderCall(args, theme, context));
  };

  /** Both forms of the result: an expanded row never shows the folded one, and its "expand" hints, while the tool runs. */
  const draw = (entry, result, options = {}) => {
    const { definition } = entry.call;
    if (!entry.callLines) drawCall(entry);
    const drawResult = (slot) => definition.renderResult && drawSlot(entry, slot, options, (_args, context) => (
      definition.renderResult(result, { expanded: context.expanded, isPartial: context.isPartial }, theme, context)));
    return withoutEmpty({ call: entry.callLines, result: drawResult('result'), resultExpanded: drawResult('resultExpanded') });
  };

  const drawUpdate = (entry) => {
    entry.lastRenderAt = Date.now();
    const render = draw(entry, entry.result, { isPartial: true });
    if (render) entry.live = render;
    return render;
  };
  function scheduleRender(entry) {
    if (!entry.publish) return;
    entry.timer ??= setTimeout(() => {
      entry.timer = undefined;
      const render = drawUpdate(entry);
      if (render) entry.publish?.(render);
    }, Math.max(0, TOOL_RENDER_THROTTLE_MS - (Date.now() - entry.lastRenderAt)));
  }

  const stop = (entry) => {
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.publish = undefined;
    running.delete(keyOf(entry.call));
  };

  return {
    /** The definition of a tool that draws itself. */
    resolve(session, toolName) {
      const definition = findRenderer(() => session?.extensionRunner?.getToolDefinition(toolName));
      return definition?.renderCall || definition?.renderResult ? definition : undefined;
    },

    onStart(call) {
      const entry = entryFor(call);
      entry.lastRenderAt = Date.now();
      drawCall(entry);
      entry.live = withoutEmpty({ call: entry.callLines });
      return entry.live;
    },
    /** The render of an update, or undefined when it follows the last one too closely: `publish` gets it later. */
    onUpdate({ partialResult, publish, ...call }) {
      const entry = entryFor(call);
      Object.assign(entry, { call, result: partialResult, publish });
      if (Date.now() - entry.lastRenderAt >= TOOL_RENDER_THROTTLE_MS) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
        return drawUpdate(entry);
      }
      scheduleRender(entry);
      return undefined;
    },
    onEnd({ result, isError, ...call }) {
      const entry = running.get(keyOf(call)) ?? createEntry(call);
      stop(entry);
      return draw(entry, result, { isError });
    },
    /** The latest render of a running tool, for a client that opens the session mid-run. */
    getLiveRender: (sessionId, toolCallId) => running.get(keyOf({ sessionId, toolCallId }))?.live,

    renderSettled(definition, { result, isError, ...call }) {
      if (!settled.has(result)) settled.set(result, draw(createEntry({ ...call, definition }), result, { isError }));
      return settled.get(result);
    },

    clearSession(sessionId) {
      for (const entry of [...running.values()]) if (entry.call.sessionId === sessionId) stop(entry);
    },
    dispose() {
      for (const entry of [...running.values()]) stop(entry);
    },
  };
};
