import { expect, it } from 'vitest';

import { createTerminalWsControlFrame, readTerminalWsControlFrame } from './terminal-ws-protocol.js';

const frame = createTerminalWsControlFrame({ t: 'b', v: 1 });
const tagged = (text) => Buffer.concat([frame.subarray(0, 1), Buffer.from(text)]);

it.each([
  ['chunks', [frame.subarray(0, 2), new Uint8Array(frame.subarray(2))], { t: 'b', v: 1 }],
  ['an array buffer', new Uint8Array(frame).buffer, { t: 'b', v: 1 }],
  ['a frame without the tag', frame.subarray(1), null],
  ['broken JSON', tagged('{not json'), null],
  ['JSON that is no object', tagged('"text"'), null],
])('reads a control frame from %s', (_name, raw, expected) => {
  expect(readTerminalWsControlFrame(raw)).toEqual(expected);
});
