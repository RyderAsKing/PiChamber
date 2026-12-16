import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { resolvePiChamberDataDir } from '../pichamber-data-dir.js';
import { generateWithSmallModel } from './small-model-generation.js';

/**
 * Chat session titles, written by the configured small model.
 *
 * This module owns the whole title decision: what one prompt is turned into a
 * title from, the prompt the model receives, and how its answer is cleaned
 * before it becomes a session name. Callers (`session-daemon.js`, and the
 * manual route behind it) only resolve a directory and persist the result, so
 * neither grows its own idea of what a title looks like.
 *
 * Failures are the caller's to present. A generated title never replaces an
 * existing one until the model actually answered, and an empty answer is a
 * failure, not a blank title.
 */

/** Titles are capped exactly like a derived first-prompt title. */
export const SESSION_TITLE_MAX_CHARS = 50;

/** Bound what one user prompt can ask the model to read. */
export const TITLE_PROMPT_SOURCE_MAX_CHARS = 8_000;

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

/** The text of one user message, whether Pi stored it as a string or parts. */
const promptText = (content) => {
  const raw = typeof content === 'string'
    ? content
    : (Array.isArray(content)
      ? content
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join(' ')
      : '');
  return raw.replace(ATTACHMENT_NOTE, ' ').replace(/\s+/g, ' ').trim();
};

const userPromptRows = ({ messages, entries }) => {
  if (Array.isArray(messages)) {
    return messages
      .filter((message) => message?.role === 'user')
      .map((message) => promptText(message.content));
  }
  if (Array.isArray(entries)) {
    return entries
      .filter((entry) => entry?.type === 'message' && entry.message?.role === 'user')
      .map((entry) => promptText(entry.message.content));
  }
  return [];
};

/**
 * The one prompt a title is written from: the newest user message that has
 * text, else the first one. The whole transcript is never sent to the model,
 * so a long session costs the same as a short one. `messages` is a resident
 * Pi session's `messages`; `entries` is a parsed JSONL transcript. Pass one.
 *
 * Returns `''` when the session holds no user text at all, which is a
 * failure for a title, not an empty title.
 */
export const promptSourceText = ({ messages, entries } = {}) => {
  const prompts = userPromptRows({ messages, entries }).filter((text) => text.length > 0);
  return prompts.length > 0 ? prompts[prompts.length - 1] : '';
};

/** The title-only prompt. It asks for a title, never for the task. */
export const buildTitlePrompt = (sourceText, maxSourceChars = TITLE_PROMPT_SOURCE_MAX_CHARS) => {
  const source = String(sourceText ?? '').replace(CONTROL_CHARACTERS, ' ').trim().slice(0, maxSourceChars);
  return `Write a short title (max ~6 words, no quotes or trailing punctuation) for this conversation:\n\n${source}`;
};

/**
 * Clean a model answer into a session name: attachment paths redacted,
 * control characters and runs of whitespace collapsed, surrounding quotes and
 * decoration removed, then the shared title cap. Returns `''` for anything
 * unusable, which callers treat as a failure so a bad answer can never erase
 * the title a session already has.
 */
export const sanitizeSessionTitle = (text, { maxLength = SESSION_TITLE_MAX_CHARS, redact } = {}) => {
  if (typeof text !== 'string') return '';
  const cleaned = (typeof redact === 'function' ? redact(text) : text)
    .replace(CONTROL_CHARACTERS, ' ')
    .replace(/\s+/g, ' ')
    .replace(SURROUNDING_DECORATION, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength).trim()}…`;
};

const normalizeModelRef = (value) => (
  value && typeof value === 'object'
  && typeof value.providerId === 'string' && value.providerId.trim().length > 0
  && typeof value.modelId === 'string' && value.modelId.trim().length > 0
    ? { providerId: value.providerId.trim(), modelId: value.modelId.trim() }
    : null
);

/**
 * What title generation needs from the PiChamber sidecar
 * (`<dataDir>/pi/settings.json`, written by settings-store.js): whether the
 * user turned automatic titles on, and the model to use — the small model,
 * falling back to the default model, exactly like every other utility
 * generation.
 *
 * A missing or unreadable file means the feature is off and no model is
 * chosen. It never fails the caller: the settings page reports an invalid
 * file itself when it loads.
 */
export const readPiChamberTitleSettings = async ({ dataDir, readSettingsFile = readFile } = {}) => {
  const file = join(dataDir ?? resolvePiChamberDataDir(), 'pi', 'settings.json');
  let parsed;
  try {
    parsed = JSON.parse(await readSettingsFile(file, 'utf8'));
  } catch {
    return { autoGenerateTitles: false, model: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { autoGenerateTitles: false, model: null };
  }
  return {
    autoGenerateTitles: parsed.autoGenerateTitles === true,
    model: normalizeModelRef(parsed.smallModel) ?? normalizeModelRef(parsed.defaultModel),
  };
};

/**
 * Build the title generator. `directory` is the session's cwd: the small
 * model runs as a stateless no-tools session there (see
 * small-model-generation.js), so it needs a real folder.
 *
 * Rejects with a `code` for every failure — `SMALL_MODEL_UNCONFIGURED` when
 * no model is configured, otherwise whatever the generator or the model
 * reported — so the route can map it and the daemon can log it.
 */
export const createSessionTitleGenerator = ({
  generate = generateWithSmallModel,
  readSettings = readPiChamberTitleSettings,
  redact,
  maxSourceChars = TITLE_PROMPT_SOURCE_MAX_CHARS,
} = {}) => async ({ directory, sourceText }) => {
  const settings = await readSettings();
  const model = settings?.model ?? null;
  if (!model) throw noCode('SMALL_MODEL_UNCONFIGURED', 'No small model is configured');
  const result = await generate({ directory, prompt: buildTitlePrompt(sourceText, maxSourceChars), model });
  const title = sanitizeSessionTitle(result?.text, { redact });
  if (!title) throw noCode('SMALL_MODEL_FAILED', 'The small model returned no usable title');
  return title;
};