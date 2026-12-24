import { generateWithSmallModel } from './small-model-generation.js';

/**
 * Chat session titles, written by the small model or the session's own model.
 *
 * This module owns the whole title decision: what part of the conversation a
 * title is written from, the prompt the model receives, and how its answer is cleaned
 * before it becomes a session name. Callers (`session-titles.js`, and the
 * manual route behind it) only resolve a directory and persist the result, so
 * neither grows its own idea of what a title looks like.
 *
 * Failures are the caller's to present. A generated title never replaces an
 * existing one until the model actually answered, and an empty answer is a
 * failure, not a blank title.
 */

/** Titles are capped exactly like a derived first-prompt title. */
const SESSION_TITLE_MAX_CHARS = 50;

/** Bound the whole conversation a regeneration sends the model. */
const TITLE_CONTEXT_MAX_CHARS = 8_000;

/** Bound the first request inside it, so recent turns always get room. */
const TITLE_FIRST_MESSAGE_MAX_CHARS = 2_000;

/** Bound the current title quoted back to the model. */
const CURRENT_TITLE_MAX_CHARS = 100;

const TITLE_RULES = 'Write a short title (max ~6 words, no quotes or trailing punctuation)';

const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/g;
// A title is a label, not a quoted sentence: models answer with quotes and
// trailing punctuation anyway, so they are removed rather than requested away.
const SURROUNDING_DECORATION = /^[\s"'“”‘’«»]+|[\s"'“”‘’«»]+$/g;
// Pi records an attachment note in the user text; it is a path, not a topic.
const ATTACHMENT_NOTE = /\[Attachment\s+[^\]]*\]/gi;

const noCode = (code, message) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

/** Flatten text for a prompt: no attachment notes, controls, or whitespace runs. */
const cleanText = (value) => String(value ?? '')
  .replace(ATTACHMENT_NOTE, ' ')
  .replace(CONTROL_CHARACTERS, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/** The text parts of one message, whether Pi stored a string or parts. */
const messageText = (content) => cleanText(typeof content === 'string'
  ? content
  : (Array.isArray(content)
    ? content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join(' ')
    : ''));

const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

/** `text` up to `end`, or one less where that would split a surrogate pair. */
export const cutText = (text, end) => text.slice(0, isHighSurrogate(text.charCodeAt(end - 1)) ? end - 1 : end);

/** The first `max` characters, the ellipsis included. */
const head = (text, max) => (text.length <= max ? text : `${cutText(text, max - 1)}…`);

/** The last `max` characters, never splitting a surrogate pair. */
const tail = (text, max) => {
  if (text.length <= max) return text;
  if (max <= 1) return '';
  let start = text.length - (max - 1);
  if (isLowSurrogate(text.charCodeAt(start))) start += 1;
  return `…${text.slice(start)}`;
};

/**
 * The conversation a title is written from, oldest first: user text and
 * assistant reply text only. Thinking, tool calls, tool results, images, and
 * attachment notes are left out, and rows with no text are dropped. `messages`
 * is a resident Pi session's `messages`; `entries` is a parsed JSONL
 * transcript (pass its current branch). Pass one.
 */
export const titleConversation = ({ messages, entries } = {}) => {
  const rows = Array.isArray(messages)
    ? messages
    : (Array.isArray(entries)
      ? entries.filter((entry) => entry?.type === 'message').map((entry) => entry.message)
      : []);
  return rows
    .filter((message) => message?.role === 'user' || message?.role === 'assistant')
    .map((message) => ({ role: message.role, text: messageText(message.content) }))
    .filter((row) => row.text.length > 0);
};

const firstMessagePrompt = (text) => (
  `${TITLE_RULES} for a conversation that starts with the message below. Do not answer or carry out the message.\n\n`
  + `<message>\n${text}\n</message>\n\nReply with only the title.`
);

const conversationPrompt = (text, currentTitle) => (
  `${TITLE_RULES} for the conversation below. Do not answer or continue it.\n\n`
  + `<conversation>\n${text}\n</conversation>\n\n`
  + `Current title: ${currentTitle}\nReply with only a different title.`
);

/**
 * The title-only prompt. It asks for a title, never for the task.
 *
 * Without a current title (a first title, or a session never named) the model
 * reads the first user message alone, up to `TITLE_CONTEXT_MAX_CHARS`. With
 * one (a regeneration), it reads the original request (its first
 * `TITLE_FIRST_MESSAGE_MAX_CHARS`) and then the newest user and assistant text
 * that fits the `TITLE_CONTEXT_MAX_CHARS` budget, older turns cut first, and
 * is asked for a different title than the current one. A long session costs
 * no more than that budget.
 *
 * Returns `''` when the conversation has no user text, which is a failure for
 * a title, not an empty title.
 */
const buildTitlePrompt = ({ conversation, currentTitle }) => {
  const rows = Array.isArray(conversation)
    ? conversation
      .filter((row) => row?.role === 'user' || row?.role === 'assistant')
      .map((row) => ({ role: row.role, text: cleanText(row.text) }))
      .filter((row) => row.text.length > 0)
    : [];
  const firstIndex = rows.findIndex((row) => row.role === 'user');
  if (firstIndex < 0) return '';
  const first = rows[firstIndex].text;
  const title = cleanText(currentTitle);
  if (!title) return firstMessagePrompt(head(first, TITLE_CONTEXT_MAX_CHARS));

  const quotedTitle = head(title, CURRENT_TITLE_MAX_CHARS);
  const original = `Original request:\n${head(first, TITLE_FIRST_MESSAGE_MAX_CHARS)}`;
  const recent = rows
    .slice(firstIndex + 1)
    .map((row) => `${row.role === 'user' ? 'User' : 'Assistant'}: ${row.text}`)
    .join('\n\n');
  if (!recent) return conversationPrompt(original, quotedTitle);
  const prefix = `${original}\n\nRecent conversation:\n`;
  const budget = TITLE_CONTEXT_MAX_CHARS - conversationPrompt('', quotedTitle).length - prefix.length;
  return conversationPrompt(`${prefix}${tail(recent, budget)}`, quotedTitle);
};

/**
 * Clean a model answer into a session name: attachment paths redacted,
 * control characters and runs of whitespace collapsed, surrounding quotes and
 * decoration removed, then the shared title cap. Returns `''` for anything
 * unusable, which callers treat as a failure so a bad answer can never erase
 * the title a session already has.
 */
const sanitizeSessionTitle = (text, redact) => {
  if (typeof text !== 'string') return '';
  const cleaned = (typeof redact === 'function' ? redact(text) : text)
    .replace(CONTROL_CHARACTERS, ' ')
    .replace(/\s+/g, ' ')
    .replace(SURROUNDING_DECORATION, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= SESSION_TITLE_MAX_CHARS) return cleaned;
  return `${cutText(cleaned, SESSION_TITLE_MAX_CHARS).trim()}…`;
};

const normalizeModelRef = (value) => (
  value && typeof value === 'object'
  && typeof value.providerId === 'string' && value.providerId.trim().length > 0
  && typeof value.modelId === 'string' && value.modelId.trim().length > 0
    ? { providerId: value.providerId.trim(), modelId: value.modelId.trim() }
    : null
);

/**
 * What title generation needs from the PiChamber sidecar settings (written by
 * settings-store.js): whether automatic titles are on (on unless the user
 * turned them off), and the small model when one was picked. Anything
 * malformed reads as the defaults: on, with no model picked.
 */
export const titleSettingsFrom = (settings) => {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return { autoGenerateTitles: true, model: null };
  }
  return {
    autoGenerateTitles: settings.autoGenerateTitles !== false,
    model: normalizeModelRef(settings.smallModel),
  };
};

/**
 * The model a title is written with: the small model when one was picked,
 * otherwise the model the session itself uses. `sessionModel` is a
 * `{ providerId, modelId }` ref. Returns null only when neither is known.
 */
export const resolveTitleModel = ({ settings, sessionModel } = {}) => (
  normalizeModelRef(settings?.model) ?? normalizeModelRef(sessionModel)
);

/**
 * Validate the server's `titles.configure` payload, the shape
 * `titleSettingsFrom` returns. Returns `null` for anything else.
 */
export const parseTitleSettingsPayload = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (typeof payload.autoGenerateTitles !== 'boolean') return null;
  if (payload.model !== null && !normalizeModelRef(payload.model)) return null;
  return { autoGenerateTitles: payload.autoGenerateTitles, model: payload.model === null ? null : normalizeModelRef(payload.model) };
};

/**
 * Build the title generator. `directory` is the session's cwd: the model runs
 * as a stateless no-tools session there (see small-model-generation.js), so it
 * needs a real folder. `conversation` is `titleConversation` rows (a first
 * title passes just the first message); `currentTitle` is the session's name
 * when it has one, which turns the run into a regeneration (see
 * `buildTitlePrompt`). `model` is what `resolveTitleModel` chose, and
 * `sessionModels` the open session's models, for one an extension provides.
 *
 * Thinking is off (Pi clamps it to the lowest level a model allows), so a
 * reasoning model does not spend hidden tokens on a six-word label.
 *
 * Rejects with a `code` for every failure — `SMALL_MODEL_UNCONFIGURED` when
 * there is no model, `INVALID_SESSION` when there is no user text, otherwise
 * whatever the generator or the model reported — so the route can map it and
 * the daemon can log it.
 */
export const createSessionTitleGenerator = ({
  generate = generateWithSmallModel,
  redact,
} = {}) => async ({ directory, conversation, currentTitle, model, sessionModels }) => {
  if (!normalizeModelRef(model)) throw noCode('SMALL_MODEL_UNCONFIGURED', 'No model to write the title with');
  const prompt = buildTitlePrompt({ conversation, currentTitle });
  if (!prompt) throw noCode('INVALID_SESSION', 'The session has no user prompt to title');
  const result = await generate({
    directory,
    prompt,
    model: normalizeModelRef(model),
    thinkingLevel: 'off',
    sessionModels,
  });
  const title = sanitizeSessionTitle(result?.text, redact);
  if (!title) throw noCode('SMALL_MODEL_FAILED', 'The small model returned no usable title');
  return title;
};
