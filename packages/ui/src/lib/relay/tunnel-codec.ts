// Tunnel frames, mirrored by packages/web/server/lib/relay/tunnel-codec.js.
// Frame layout: [1 byte frameType (high bit = fragment-continues)][4 byte BE streamId][payload].

import {
  BATCH_CONTAINER_TAG_BATCH,
  BATCH_CONTAINER_TAG_SINGLE,
  BATCH_FRAME_LENGTH_BYTES,
  MAX_PLAINTEXT_FRAME_BYTES,
  MAX_TUNNEL_PAYLOAD_BYTES,
  TUNNEL_FRAGMENT_FLAG,
  TUNNEL_FRAME_HEADER_BYTES,
  TunnelFrameType,
  isTunnelFrameType,
  type TunnelFrameTypeValue,
} from './protocol';

const MAX_STREAM_ID = 0xffffffff;

export const EMPTY_PAYLOAD = new Uint8Array(0);

const concat = (chunks: Uint8Array[]): Uint8Array => {
  const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
};

export class TunnelCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TunnelCodecError';
  }
}

export interface TunnelFrame {
  frameType: TunnelFrameTypeValue;
  streamId: number;
  payload: Uint8Array;
  /** True when this frame is a fragment and more fragments of the same message follow. */
  hasMoreFragments: boolean;
}

export const encodeTunnelFrame = (
  frameType: TunnelFrameTypeValue,
  streamId: number,
  payload: Uint8Array,
  hasMoreFragments = false,
): Uint8Array => {
  if (!Number.isInteger(streamId) || streamId < 0 || streamId > MAX_STREAM_ID) {
    throw new TunnelCodecError('invalid stream id');
  }
  if (payload.length > MAX_TUNNEL_PAYLOAD_BYTES) {
    throw new TunnelCodecError('tunnel payload exceeds maximum size');
  }
  const frame = new Uint8Array(TUNNEL_FRAME_HEADER_BYTES + payload.length);
  frame[0] = hasMoreFragments ? frameType | TUNNEL_FRAGMENT_FLAG : frameType;
  new DataView(frame.buffer).setUint32(1, streamId);
  frame.set(payload, TUNNEL_FRAME_HEADER_BYTES);
  return frame;
};

export const decodeTunnelFrame = (frame: Uint8Array): TunnelFrame => {
  if (frame.length < TUNNEL_FRAME_HEADER_BYTES) {
    throw new TunnelCodecError('tunnel frame too short');
  }
  const rawType = frame[0];
  const hasMoreFragments = (rawType & TUNNEL_FRAGMENT_FLAG) !== 0;
  const frameType = rawType & ~TUNNEL_FRAGMENT_FLAG;
  if (!isTunnelFrameType(frameType)) {
    throw new TunnelCodecError(`unknown tunnel frame type ${frameType}`);
  }
  return {
    frameType,
    streamId: new DataView(frame.buffer, frame.byteOffset).getUint32(1),
    payload: frame.slice(TUNNEL_FRAME_HEADER_BYTES),
    hasMoreFragments,
  };
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const encodeJsonPayload = (value: unknown): Uint8Array => textEncoder.encode(JSON.stringify(value));

export const decodeJsonPayload = <T>(payload: Uint8Array, validate: (parsed: unknown) => parsed is T): T => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(payload));
  } catch {
    throw new TunnelCodecError('malformed JSON tunnel payload');
  }
  if (!validate(parsed)) {
    throw new TunnelCodecError('unexpected JSON tunnel payload shape');
  }
  return parsed;
};

/** Split a body/message into payload-sized chunks. Empty input yields one empty chunk. */
export const chunkPayload = (bytes: Uint8Array, chunkSize = MAX_TUNNEL_PAYLOAD_BYTES): Uint8Array[] => {
  if (chunkSize <= 0 || chunkSize > MAX_TUNNEL_PAYLOAD_BYTES) {
    throw new TunnelCodecError('invalid chunk size');
  }
  if (bytes.length === 0) return [new Uint8Array(0)];
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.slice(offset, offset + chunkSize));
  }
  return chunks;
};

/**
 * Encode one logical message as one or more frames, setting the fragment flag
 * on all but the last. Used for WS messages that exceed the frame budget.
 */
export const encodeFragmentedMessage = (
  frameType: TunnelFrameTypeValue,
  streamId: number,
  payload: Uint8Array,
): Uint8Array[] => {
  const chunks = chunkPayload(payload);
  return chunks.map((chunk, index) =>
    encodeTunnelFrame(frameType, streamId, chunk, index < chunks.length - 1),
  );
};

/** Reassembles fragmented messages per (streamId, frameType). Bounded to protect memory. */
export const createFragmentAssembler = (maxMessageBytes = 16 * 1024 * 1024) => {
  const pending = new Map<string, { chunks: Uint8Array[]; totalBytes: number }>();
  return {
    /**
     * Returns the complete message payload once all fragments arrived, or null
     * while more fragments are expected.
     */
    push(frame: TunnelFrame): Uint8Array | null {
      const key = `${frame.streamId}:${frame.frameType}`;
      const entry = pending.get(key);
      if (!frame.hasMoreFragments && !entry) {
        return frame.payload;
      }
      const chunks = entry?.chunks ?? [];
      const totalBytes = (entry?.totalBytes ?? 0) + frame.payload.length;
      if (totalBytes > maxMessageBytes) {
        pending.delete(key);
        throw new TunnelCodecError('fragmented message exceeds maximum size');
      }
      chunks.push(frame.payload);
      if (frame.hasMoreFragments) {
        pending.set(key, { chunks, totalBytes });
        return null;
      }
      pending.delete(key);
      return concat(chunks);
    },
    dropStream(streamId: number): void {
      for (const key of pending.keys()) {
        if (key.startsWith(`${streamId}:`)) pending.delete(key);
      }
    },
  };
};

/**
 * Puts tunnel frames in the container one encrypted message carries once both
 * peers negotiated `batch`:
 * - 1 frame  -> [0x00][frame bytes]
 * - N frames -> [0x01]([4B BE length][frame])xN
 */
export const encodeFrameBatch = (frames: Uint8Array[]): Uint8Array => {
  if (frames.length === 0) {
    throw new TunnelCodecError('cannot encode an empty frame batch');
  }
  const encoded = frames.length === 1
    ? concat([Uint8Array.of(BATCH_CONTAINER_TAG_SINGLE), frames[0]])
    : concat([Uint8Array.of(BATCH_CONTAINER_TAG_BATCH), ...frames.flatMap((frame) => {
      const length = new Uint8Array(BATCH_FRAME_LENGTH_BYTES);
      new DataView(length.buffer).setUint32(0, frame.length);
      return [length, frame];
    })]);
  if (encoded.length > MAX_PLAINTEXT_FRAME_BYTES) {
    throw new TunnelCodecError('frame batch exceeds maximum plaintext size');
  }
  return encoded;
};

/** Decodes a batch-envelope plaintext into its ordered tunnel frames. */
export const decodeFrameBatch = (plaintext: Uint8Array): Uint8Array[] => {
  if (plaintext.length < 1) {
    throw new TunnelCodecError('empty batch plaintext');
  }
  const tag = plaintext[0];
  if (tag === BATCH_CONTAINER_TAG_SINGLE) {
    return [plaintext.slice(1)];
  }
  if (tag !== BATCH_CONTAINER_TAG_BATCH) {
    throw new TunnelCodecError(`unknown batch container tag ${tag}`);
  }
  const view = new DataView(plaintext.buffer, plaintext.byteOffset);
  const frames: Uint8Array[] = [];
  let offset = 1;
  while (offset < plaintext.length) {
    if (offset + BATCH_FRAME_LENGTH_BYTES > plaintext.length) {
      throw new TunnelCodecError('truncated batch frame length');
    }
    const length = view.getUint32(offset);
    offset += BATCH_FRAME_LENGTH_BYTES;
    if (offset + length > plaintext.length) {
      throw new TunnelCodecError('truncated batch frame body');
    }
    frames.push(plaintext.slice(offset, offset + length));
    offset += length;
  }
  if (frames.length === 0) {
    throw new TunnelCodecError('empty frame batch');
  }
  return frames;
};

// Only body and message data waits; opening, ending and keepalive frames go at
// once, so first tokens, terminal echo, and liveness stay quick.
const BUFFERED_FRAME_TYPES = new Set<number>([
  TunnelFrameType.HttpBody,
  TunnelFrameType.WsText,
  TunnelFrameType.WsBinary,
]);

// Chat tolerates updates 200ms apart, so this is not visible, and it cuts the
// messages the relay counts by about a third compared to 100ms.
const DEFAULT_BATCH_WINDOW_MS = 150;
const MAX_BATCH_BYTES = 24 * 1024;
const MAX_BATCH_FRAMES = 32;

/**
 * Collects outbound tunnel frames into batches (the host has the same policy):
 * - after a quiet window a frame goes at once, alone;
 * - body frames after it wait for the window's end, or for a full batch;
 * - any other frame goes at once and takes the waiting ones with it, so
 *   frames never overtake each other.
 */
export const createOutboundFrameBatcher = ({ windowMs = DEFAULT_BATCH_WINDOW_MS, sendBatch }: {
  windowMs?: number;
  /** Encrypts and writes one batch. Called in the order frames were added. */
  sendBatch: (plaintext: Uint8Array) => void;
}) => {
  let waiting: Uint8Array[] = [];
  let waitingBytes = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastFlushAt = 0;

  const clear = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    waiting = [];
    waitingBytes = 0;
  };

  const flush = (): void => {
    const frames = waiting;
    clear();
    if (frames.length === 0) return;
    lastFlushAt = Date.now();
    sendBatch(encodeFrameBatch(frames));
  };

  return {
    enqueue(frame: Uint8Array): void {
      const cost = BATCH_FRAME_LENGTH_BYTES + frame.length;
      if (1 + waitingBytes + cost > MAX_PLAINTEXT_FRAME_BYTES) flush();
      const wasQuiet = waiting.length === 0 && Date.now() - lastFlushAt >= windowMs;
      waiting.push(frame);
      waitingBytes += cost;
      const canWait = BUFFERED_FRAME_TYPES.has(frame[0] & ~TUNNEL_FRAGMENT_FLAG);
      if (!canWait || wasQuiet || waitingBytes >= MAX_BATCH_BYTES || waiting.length >= MAX_BATCH_FRAMES) flush();
      else timer ??= setTimeout(flush, windowMs);
    },
    /** Drops the frames still waiting: the connection ended. */
    dispose: clear,
  };
};
