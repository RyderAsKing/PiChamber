// What a terminal printed, without the questions and answers that would
// confuse the program replaying it: device status, attributes, cursor
// position, colours, and theme mode.

const CSI = 0x5b;
const OSC = 0x5d;
const STRING_SEQUENCES = new Set([OSC, 0x50, 0x5e, 0x5f]); // OSC, DCS, PM, APC
// The one-byte forms of `ESC [`, `ESC ]`, `ESC P`, `ESC ^`, and `ESC _`.
const ONE_BYTE_FORMS = { 0x9b: CSI, 0x9d: OSC, 0x90: 0x50, 0x9e: 0x5e, 0x9f: 0x5f };

const isQueryOrReply = (kind, content) => {
  if (kind === CSI) return /^(?:.*n|[0-9;?]*R|[>0-9;?]*c|\?2031(?:;[0-9]+)?\$[py]|\?2031[hl])$/s.test(content);
  return kind === OSC && /^(?:10|11|12);(?:\?|rgb:)/.test(content);
};

/** Where the CSI sequence whose parameters begin at `start` ends, or null when it is cut off. */
const csiEnd = (input, start) => {
  for (let index = start; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    if (code >= 0x40 && code <= 0x7e) return index + 1;
  }
  return null;
};
const stringEnd = (input, start) => {
  for (let index = start; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    if (code === 0x07 || code === 0x9c) return index + 1;
    if (code === 0x1b && input[index + 1] === '\\') return index + 2;
  }
  return null;
};
const escapeEnd = (input, start) => {
  let index = start;
  while (index < input.length && input.charCodeAt(index) >= 0x20 && input.charCodeAt(index) <= 0x2f) index += 1;
  if (index >= input.length) return null;
  return input.charCodeAt(index) >= 0x30 && input.charCodeAt(index) <= 0x7e ? index + 1 : start + 1;
};

/** `pending` is the cut-off sequence the last chunk ended in, to pass with the next one. */
export const sanitizeTerminalHistoryChunk = (pending, data) => {
  const input = `${pending}${data}`;
  let visible = '';
  let index = 0;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    const escaped = code === 0x1b;
    const kind = escaped ? input.charCodeAt(index + 1) : ONE_BYTE_FORMS[code];
    if (kind === undefined) {
      visible += input[index];
      index += 1;
      continue;
    }
    const contentStart = index + (escaped ? 2 : 1);
    let end;
    if (kind === CSI) end = csiEnd(input, contentStart);
    else if (STRING_SEQUENCES.has(kind)) end = stringEnd(input, contentStart);
    else end = escapeEnd(input, index + 1);
    if (end === null) return { visible, pending: input.slice(index) };
    if (!isQueryOrReply(kind, input.slice(contentStart, end))) visible += input.slice(index, end);
    index = end;
  }
  return { visible, pending: '' };
};
