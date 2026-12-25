import { createKeybindingHints, findRenderer, renderComponentLines } from './extension-tool-render.js';

/**
 * Draws the messages of extensions that called
 * `pi.registerMessageRenderer(customType, renderer)`, as Pi's terminal would:
 * the renderer gets the full message, `{ expanded, outputPad: 0, keyText,
 * keyHint }` and the theme, once folded and once expanded. A message whose
 * renderer is missing or throws goes out with its text alone.
 */
export const createExtensionMessageRenderer = ({ theme, redactAttachmentPaths = (value) => value } = {}) => {
  const hints = createKeybindingHints(theme);
  // By saved entry, which never changes, and session, since a replaced session
  // has its own renderers.
  const settled = new WeakMap();

  const renderMessage = (session, message) => {
    const renderer = findRenderer(() => session?.extensionRunner?.getMessageRenderer(message.customType));
    if (!renderer) return undefined;
    const draw = (expanded) => renderComponentLines(() => renderer(message, { expanded, outputPad: 0, ...hints }, theme))
      ?.map((line) => redactAttachmentPaths(line));
    const folded = draw(false);
    if (!folded) return undefined;
    const expanded = draw(true);
    const differs = expanded && (expanded.length !== folded.length || expanded.some((line, index) => line !== folded[index]));
    return { message: folded, ...(differs ? { messageExpanded: expanded } : {}) };
  };

  return {
    renderMessage,
    /** Draw a saved `custom_message` entry as the live message was. */
    renderEntry(session, entry) {
      if (!entry) return undefined;
      const cached = settled.get(entry);
      if (cached?.session === session) return cached.render;
      const { customType, content, display, details } = entry;
      const timestamp = Date.parse(entry.timestamp);
      const render = renderMessage(session, {
        role: 'custom', customType, content, display, details, timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
      });
      settled.set(entry, { session, render });
      return render;
    },
  };
};
