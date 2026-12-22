import { createClientHandshake, type EstablishedChannelCrypto } from './handshake';
import { RELAY_PROTOCOL_VERSION, TunnelFrameType } from './protocol';
import {
  createFragmentAssembler,
  createOutboundFrameBatcher,
  decodeFrameBatch,
  decodeTunnelFrame,
  EMPTY_PAYLOAD,
  encodeTunnelFrame,
  type TunnelFrame,
} from './tunnel-codec';
import type { ActiveChannel, StreamHandler } from './tunnel-types';
import { openNativeWebSocket, type RelayTunnelWebSocket, WS_OPEN } from './wire-socket';

export interface TunnelConnectionOptions {
  relayUrl: string;
  serverId: string;
  hostEncPubJwk: JsonWebKey;
  grant?: string;
  /** Tests put a fake wire here. */
  createWireSocket?: (url: string) => RelayTunnelWebSocket;
  helloRetryMs?: number;
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  /** How long a tunnel checked after a wake may take to answer. */
  resumeProbeTimeoutMs?: number;
  /** How long small frames wait to be sent together, once both sides agreed to it. */
  batchWindowMs?: number;
}

/** `retry`: it may work next time. `error`: the same, but worth telling. `final`: it never will. */
type LossKind = 'retry' | 'error' | 'final';

export interface TunnelConnection {
  /** Checks that the other end still answers, and fails the connection fast if not. */
  probe(): void;
  close(error: Error): void;
}

/** The relay's own close codes a new attempt cannot get past. */
const FINAL_CLOSE_CODES: Record<number, string> = {
  4002: 'relay connection replaced by another client',
  4010: 'relay authentication failed',
  4029: 'relay connection limit reached',
};

const toError = (value: unknown): Error => (value instanceof Error ? value : new Error(String(value)));

const relayUrlFor = ({ relayUrl, serverId, grant }: TunnelConnectionOptions): string => {
  const url = new URL(relayUrl);
  url.searchParams.set('v', String(RELAY_PROTOCOL_VERSION));
  url.searchParams.set('role', 'client');
  url.searchParams.set('serverId', serverId);
  if (grant) url.searchParams.set('grant', grant);
  return url.toString();
};

/**
 * One connection: the socket to the relay, the encrypted handshake with the
 * host behind it, and the streams that share it. Calls `onOpen` once the
 * handshake is done, and `onLost` once unless `close` ended it.
 */
export const openTunnelConnection = (
  options: TunnelConnectionOptions,
  { onOpen, onLost }: {
    onOpen: (channel: ActiveChannel) => void;
    onLost: (error: Error, kind: LossKind) => void;
  },
): TunnelConnection => {
  const {
    createWireSocket = openNativeWebSocket,
    helloRetryMs = 1_000,
    helloTimeoutMs = 30_000,
    pingIntervalMs = 30_000,
    // Well under the interval, so a dead socket is caught within one cycle.
    pingTimeoutMs = 15_000,
    resumeProbeTimeoutMs = 5_000,
    batchWindowMs,
  } = options;

  let ended = false;
  let wire: RelayTunnelWebSocket | null = null;
  let channel: ActiveChannel | null = null;
  let crypto: EstablishedChannelCrypto | null = null;
  let batcher: ReturnType<typeof createOutboundFrameBatcher> | null = null;
  const streams = new Map<number, StreamHandler>();
  const assembler = createFragmentAssembler();
  let nextStreamId = 1;
  let lastActivityAt = Date.now();
  let probing = false;
  let helloTimer: ReturnType<typeof setInterval> | undefined;
  let helloDeadline: ReturnType<typeof setTimeout> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let replyDeadline: ReturnType<typeof setTimeout> | undefined;

  const end = (error: Error): void => {
    ended = true;
    clearInterval(helloTimer);
    clearTimeout(helloDeadline);
    clearInterval(pingTimer);
    clearTimeout(replyDeadline);
    batcher?.dispose();
    const open = [...streams.values()];
    streams.clear();
    open.forEach((stream) => stream.fail(error));
    try {
      wire?.close();
    } catch {
      // It may be closed already.
    }
  };

  const lose = (error: Error, kind: LossKind = 'retry'): void => {
    if (ended) return;
    end(error);
    onLost(error, kind);
  };

  // Encrypt and send one after the other: the counter in each message must
  // reach the wire in encryption order, or the receiver fails closed.
  let sending: Promise<void> = Promise.resolve();
  const sendEncrypted = (plaintext: Uint8Array): void => {
    sending = sending
      .then(async () => {
        if (ended || !crypto) return;
        const encrypted = await crypto.encryptor.encrypt(plaintext);
        wire?.send(encrypted);
      })
      .catch(() => {
        // The wire's close reports a send that failed.
      });
  };

  const send = (frame: Uint8Array): void => {
    if (ended) return;
    lastActivityAt = Date.now();
    if (batcher) batcher.enqueue(frame);
    else sendEncrypted(frame);
  };

  /** Sends a ping; anything that arrives counts as its answer. */
  const ping = (timeoutMs: number, timeoutMessage: string): void => {
    send(encodeTunnelFrame(TunnelFrameType.Ping, 0, EMPTY_PAYLOAD));
    replyDeadline ??= setTimeout(() => lose(new Error(timeoutMessage)), timeoutMs);
  };

  const establish = (established: EstablishedChannelCrypto, batch: boolean): void => {
    crypto = established;
    clearInterval(helloTimer);
    clearTimeout(helloDeadline);
    if (batch) batcher = createOutboundFrameBatcher({ windowMs: batchWindowMs, sendBatch: sendEncrypted });
    pingTimer = setInterval(() => {
      // A tunnel in use shows it is alive by itself.
      if (Date.now() - lastActivityAt >= pingIntervalMs) ping(pingTimeoutMs, 'relay keepalive timeout');
    }, pingIntervalMs);
    channel = {
      get dead() {
        return ended;
      },
      // The client's streams are odd; even ids are reserved.
      nextStreamId: () => {
        const id = nextStreamId;
        nextStreamId += 2;
        return id;
      },
      addStream: (id, handler) => {
        streams.set(id, handler);
      },
      dropStream: (id) => {
        streams.delete(id);
        assembler.dropStream(id);
      },
      send,
    };
    onOpen(channel);
  };

  const handleFrame = (frame: TunnelFrame): void => {
    clearTimeout(replyDeadline);
    replyDeadline = undefined;
    probing = false;
    if (frame.frameType === TunnelFrameType.Ping) {
      send(encodeTunnelFrame(TunnelFrameType.Pong, frame.streamId, EMPTY_PAYLOAD));
      return;
    }
    if (frame.frameType === TunnelFrameType.Pong) return;
    lastActivityAt = Date.now();
    const isMessage = frame.frameType === TunnelFrameType.WsText || frame.frameType === TunnelFrameType.WsBinary;
    if (frame.hasMoreFragments && !isMessage) throw new Error('unexpected fragmented tunnel frame');
    const payload = isMessage ? assembler.push(frame) : frame.payload;
    // Late frames for a stream already dropped (an abort on its way) are expected.
    if (payload) streams.get(frame.streamId)?.handleFrame(frame.frameType, payload);
  };

  const start = async (): Promise<void> => {
    const handshake = await createClientHandshake(options.hostEncPubJwk).catch((error: unknown) => {
      lose(toError(error), 'error');
      return null;
    });
    if (!handshake || ended) return;
    const socket = createWireSocket(relayUrlFor(options));
    wire = socket;
    helloDeadline = setTimeout(() => lose(new Error('relay handshake timeout'), 'error'), helloTimeoutMs);

    const sendHello = (): void => {
      if (socket.readyState !== WS_OPEN) return;
      try {
        socket.send(handshake.helloText);
      } catch (error) {
        lose(toError(error));
      }
    };
    socket.onopen = () => {
      if (ended) return;
      sendHello();
      helloTimer = setInterval(sendHello, helloRetryMs);
    };

    const receive = async (data: string | ArrayBuffer): Promise<void> => {
      if (ended) return;
      if (typeof data === 'string') {
        // Also once established: the host answers every repeated hello, which
        // the handshake ignores; any other plain text fails closed there.
        const action = await handshake.handleText(data);
        if (ended) return;
        if (action.type === 'established') establish(action.channel, action.batch);
        else if (action.type === 'fail') throw new Error(`relay handshake failed: ${action.reason}`);
        return;
      }
      if (!crypto) throw new Error('encrypted frame before handshake completed');
      const plaintext = await crypto.decryptor.decrypt(new Uint8Array(data));
      for (const frame of batcher ? decodeFrameBatch(plaintext) : [plaintext]) {
        if (ended) return;
        handleFrame(decodeTunnelFrame(frame));
      }
    };
    // One message after the other: the counter check needs wire order.
    let receiving: Promise<void> = Promise.resolve();
    socket.onmessage = ({ data }) => {
      receiving = receiving.then(() => receive(data)).catch((error: unknown) => lose(toError(error)));
    };
    socket.onclose = ({ code }) => {
      const finalMessage = FINAL_CLOSE_CODES[code];
      lose(new Error(finalMessage ?? `relay socket closed (code ${code})`), finalMessage ? 'final' : 'retry');
    };
  };
  start().catch((error: unknown) => lose(toError(error)));

  return {
    probe: () => {
      if (ended || !channel || probing) return;
      probing = true;
      // An ordinary ping may already be waiting; the probe's shorter wait replaces it.
      clearTimeout(replyDeadline);
      replyDeadline = undefined;
      ping(resumeProbeTimeoutMs, 'relay resume probe timeout');
    },
    close: (error) => {
      if (!ended) end(error);
    },
  };
};
