// Files attached to a prompt: how the model gets them, and how their
// server-local paths are kept out of everything a client reads.
import { readFile, stat } from 'node:fs/promises';

import { SessionDaemonProtocolError } from './ipc-protocol.js';

const MAX_ATTACHMENTS = 32;
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;

/** The text of a Pi message's content, without images, thinking and tool calls. */
export const textFromContent = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('');
};

// A temporary attachment is named `pi-clipboard-<uuid>`. Its path is the run
// of characters around that name up to a delimiter on each side.
const MARKER = 'pi-clipboard-';
const ATTACHMENT_NAME = /pi-clipboard-[0-9a-f-]{36}/gi;
const PATH_DELIMITER = /[\s[\](){}"'`,;]/;

/** Where the path around `index` starts, not looking further back than `from`. */
const pathStart = (text, index, from = 0) => {
  let start = index;
  while (start > from && !PATH_DELIMITER.test(text[start - 1])) start -= 1;
  return start;
};

const redactBrackets = (text) => text.replace(/\[Attachment[^\]\r\n]*\]/gi, (note) => (
  note.search(ATTACHMENT_NAME) >= 0 ? '[attachment]' : note));

export const redactAttachmentPaths = (text) => {
  if (typeof text !== 'string') return '';
  if (text.search(ATTACHMENT_NAME) < 0) return text;
  const source = redactBrackets(text);
  let output = '';
  let cursor = 0;
  for (const { 0: name, index } of source.matchAll(ATTACHMENT_NAME)) {
    if (index < cursor) continue;
    output += `${source.slice(cursor, pathStart(source, index, cursor))}[attachment]`;
    cursor = index + name.length;
    while (cursor < source.length && !PATH_DELIMITER.test(source[cursor])) cursor += 1;
  }
  return output + source.slice(cursor);
};

export const redactAttachmentValues = (value) => {
  if (typeof value === 'string') return redactAttachmentPaths(value);
  if (Array.isArray(value)) return value.map(redactAttachmentValues);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactAttachmentValues(entry)]));
};

// Deltas can split an attachment's name anywhere. Only the text after the last
// delimiter can still grow into a path, so that much is held back once it
// holds the name, or ends the way the name starts.
const sendableLength = (text) => {
  const start = pathStart(text, text.length);
  const run = text.slice(start).toLowerCase();
  const couldBePath = run.includes(MARKER)
    || Array.from(MARKER, (_, index) => MARKER.slice(0, index + 1)).some((beginning) => run.endsWith(beginning));
  return couldBePath ? start : text.length;
};

/** How much of each text and thinking block of a session's running reply clients were sent. */
export const createStreamedText = () => {
  const blocks = new Map();
  const blockFor = (type, index) => {
    const key = `${type}:${index}`;
    if (!blocks.has(key)) blocks.set(key, { read: 0, held: '' });
    return blocks.get(key);
  };
  return {
    /**
     * What a delta adds to its block. Pi's running message is the authority:
     * the provider may already have written more into it than this chunk, and
     * some send the whole block again instead of what is new. Clients append
     * what they get, so every character goes out once.
     */
    next(type, { contentIndex, delta }, message) {
      const sent = blockFor(type, contentIndex);
      const block = message?.content?.[contentIndex]?.[type];
      const added = typeof block === 'string' ? block.slice(sent.read) : delta ?? '';
      sent.read += added.length;
      const pending = sent.held + added;
      const length = sendableLength(pending);
      sent.held = pending.slice(length);
      return redactAttachmentPaths(pending.slice(0, length));
    },
    /** The running message as far as clients have it; the rest still comes as deltas. */
    sentPart(message) {
      if (!Array.isArray(message.content)) return message;
      return {
        ...message,
        content: message.content.map((block, index) => {
          const type = block?.type;
          if ((type !== 'text' && type !== 'thinking') || typeof block[type] !== 'string') return block;
          const { read, held } = blockFor(type, index);
          return { ...block, [type]: block[type].slice(0, read - held.length) };
        }),
      };
    },
    clear: () => blocks.clear(),
  };
};

// The line `prepareAttachments` gives the model for a file it does not inline.
// Clients get the file instead of the line.
const ATTACHMENT_NOTE = /\s*\[Attachment\s+(.+?)\s+is available at\s+[^\]]+\]/gi;
export const withoutAttachmentNotes = (text) => redactAttachmentPaths(text.replace(ATTACHMENT_NOTE, '')).trim();
export const attachmentNoteNames = (text) => [...text.matchAll(ATTACHMENT_NOTE)].map(([, name]) => name.trim());

/** Read a prompt's attachments: images inline, other files as a line naming their path. */
export const prepareAttachments = async (attachments = []) => {
  const isValid = (attachment) => typeof attachment?.path === 'string' && typeof attachment.name === 'string'
    && typeof attachment.mime === 'string' && Number.isSafeInteger(attachment.size) && attachment.size > 0;
  if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS || !attachments.every(isValid)) {
    throw new SessionDaemonProtocolError('INVALID_PROMPT', 'The session attachments are invalid.');
  }
  const notes = [];
  const images = [];
  for (const { path, name, mime, size } of attachments) {
    try {
      if (mime.startsWith('image/') && size <= MAX_INLINE_IMAGE_BYTES) {
        images.push({ type: 'image', mimeType: mime, data: (await readFile(path)).toString('base64') });
      } else {
        await stat(path);
        notes.push(`[Attachment ${name} is available at ${path}]`);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      throw new SessionDaemonProtocolError('ATTACHMENT_MISSING', `The attached temporary file ${name} is no longer available.`);
    }
  }
  return { text: notes.join('\n'), images, files: attachments.map(({ mime, name }) => ({ mime, filename: name })) };
};
