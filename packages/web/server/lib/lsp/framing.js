/**
 * LSP base-protocol framing: `Content-Length: <bytes>\r\n\r\n<JSON body>`.
 *
 * The reader accepts arbitrary chunk boundaries (headers or bodies split
 * across chunks, several frames in one chunk) and counts Content-Length in
 * bytes, not characters, so multibyte UTF-8 bodies survive.
 */

export const LSP_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

// A header block is a handful of short ASCII lines. Refusing an oversized one
// keeps a peer that never sends the blank line from growing the buffer forever.
const MAX_HEADER_BYTES = 8 * 1024;
const HEADER_END = Buffer.from('\r\n\r\n', 'ascii');

const toBuffer = (chunk) => {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  throw new TypeError('LSP message chunks must be bytes or strings');
};

const parseContentLength = (headerBlock) => {
  let contentLength;
  for (const line of headerBlock.split('\r\n')) {
    if (!line) continue;
    const separator = line.indexOf(':');
    if (separator < 0) throw new Error('Invalid LSP header');
    const name = line.slice(0, separator).trim().toLowerCase();
    if (name !== 'content-length') continue;
    const value = line.slice(separator + 1).trim();
    if (!/^\d+$/.test(value)) throw new Error('Invalid LSP Content-Length');
    contentLength = Number(value);
  }
  if (contentLength === undefined) throw new Error('Missing LSP Content-Length');
  return contentLength;
};

export class LspMessageReader {
  constructor({ maxMessageBytes = LSP_MAX_MESSAGE_BYTES } = {}) {
    if (!Number.isInteger(maxMessageBytes) || maxMessageBytes <= 0) {
      throw new Error('Invalid LSP maximum message size');
    }
    this.maxMessageBytes = maxMessageBytes;
    this.buffer = Buffer.alloc(0);
    this.expectedLength = null;
  }

  /** Consume a stdout chunk and return every complete JSON body it finished. */
  push(chunk) {
    const incoming = toBuffer(chunk);
    this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);
    const bodies = [];
    for (;;) {
      if (this.expectedLength === null) {
        const headerEnd = this.buffer.indexOf(HEADER_END);
        if (headerEnd < 0) {
          if (this.buffer.length > MAX_HEADER_BYTES) throw new Error('LSP header exceeds maximum size');
          break;
        }
        const contentLength = parseContentLength(this.buffer.subarray(0, headerEnd).toString('ascii'));
        if (contentLength > this.maxMessageBytes) throw new Error('LSP message exceeds maximum size');
        this.expectedLength = contentLength;
        this.buffer = this.buffer.subarray(headerEnd + HEADER_END.length);
      }
      if (this.buffer.length < this.expectedLength) break;
      const body = this.buffer.subarray(0, this.expectedLength).toString('utf8');
      this.buffer = this.buffer.subarray(this.expectedLength);
      this.expectedLength = null;
      bodies.push(body);
    }
    return bodies;
  }
}

/** Frame one JSON body for a language server's stdin. */
export const encodeLspMessage = (body) => {
  const payload = toBuffer(body);
  return Buffer.concat([
    Buffer.from(`Content-Length: ${payload.byteLength}\r\n\r\n`, 'ascii'),
    payload,
  ]);
};
