import { describe, expect, test } from 'vitest';

import { LspMessageReader, encodeLspMessage } from './framing.js';

const frameFor = (body) => Buffer.concat([
  Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`, 'utf8'),
  Buffer.from(body, 'utf8'),
]);

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

describe('LSP message framing', () => {
  test('reads a header split across chunks', () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const bytes = frameFor(body);
    const reader = new LspMessageReader();

    expect(reader.push(bytes.subarray(0, 10))).toEqual([]);
    expect(reader.push(bytes.subarray(10))).toEqual([body]);
  });

  test('reads a body split across chunks', () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'textDocument/hover',
      params: { position: { line: 3, character: 4 } },
    });
    const bytes = frameFor(body);
    const headerEnd = bytes.indexOf('\r\n\r\n') + 4;
    const reader = new LspMessageReader();

    expect(reader.push(bytes.subarray(0, headerEnd + 5))).toEqual([]);
    expect(reader.push(bytes.subarray(headerEnd + 5, headerEnd + 11))).toEqual([]);
    expect(reader.push(bytes.subarray(headerEnd + 11))).toEqual([body]);
  });

  test('reads several frames from one chunk', () => {
    const bodies = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }),
      JSON.stringify({ jsonrpc: '2.0', method: 'window/logMessage', params: { type: 3, message: 'ready' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, result: { ok: true } }),
    ];
    const reader = new LspMessageReader();

    expect(reader.push(Buffer.concat(bodies.map(frameFor)))).toEqual(bodies);
  });

  test('accepts extra and case-insensitive headers', () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 3, result: [] });
    const bytes = Buffer.concat([
      Buffer.from(
        `content-length: ${Buffer.byteLength(body)}\r\n`
        + 'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n'
        + 'X-Trace: abc\r\n\r\n',
        'utf8',
      ),
      Buffer.from(body, 'utf8'),
    ]);
    const reader = new LspMessageReader();

    expect(reader.push(bytes)).toEqual([body]);
  });

  test('counts Content-Length in bytes for multibyte UTF-8 bodies', () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      method: 'window/showMessage',
      params: { message: 'héllo ✓ 日本語' },
    });
    const bytes = frameFor(body);
    const reader = new LspMessageReader();
    const received = [];

    // Feed one byte at a time so splits land inside multibyte characters.
    for (const byte of bytes) received.push(...reader.push(Buffer.from([byte])));

    expect(received).toEqual([body]);
  });

  test('rejects invalid, missing, and negative Content-Length', () => {
    const invalidReader = new LspMessageReader();
    const missingReader = new LspMessageReader();
    const negativeReader = new LspMessageReader();

    expect(() => invalidReader.push(Buffer.from('Content-Length: nope\r\n\r\n{}'))).toThrow();
    expect(() => missingReader.push(Buffer.from('Content-Type: application/json\r\n\r\n{}'))).toThrow();
    expect(() => negativeReader.push(Buffer.from('Content-Length: -1\r\n\r\n{}'))).toThrow();
  });

  test('rejects a message above the maximum size', () => {
    const reader = new LspMessageReader();

    expect(() => reader.push(Buffer.from(`Content-Length: ${MAX_MESSAGE_BYTES + 1}\r\n\r\n`))).toThrow();
  });

  test('encodeLspMessage round-trips through the reader', () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'workspace/symbol',
      params: { query: 'héllo' },
    });
    const encoded = encodeLspMessage(body);
    const text = encoded.toString('utf8');
    const [header] = text.split('\r\n\r\n');

    expect(header.toLowerCase()).toBe(`content-length: ${Buffer.byteLength(body)}`);
    expect(new LspMessageReader().push(encoded)).toEqual([body]);
  });
});
