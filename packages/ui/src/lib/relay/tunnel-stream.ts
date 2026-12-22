import { TunnelFrameType, type TunnelFrameTypeValue, type TunnelHttpRequestPayload, type TunnelWsOpenPayload } from './protocol';
import {
  chunkPayload,
  decodeJsonPayload,
  EMPTY_PAYLOAD,
  encodeFragmentedMessage,
  encodeJsonPayload,
  encodeTunnelFrame,
} from './tunnel-codec';
import {
  isHttpResponsePayload,
  isStreamAbortPayload,
  isWsClosePayload,
  normalizeTunnelRequest,
} from './tunnel-payloads';
import type { ActiveChannel } from './tunnel-types';
import { type RelayTunnelWebSocket, WS_CLOSED, WS_CONNECTING, WS_OPEN } from './wire-socket';

type WaitForChannel = (signal?: AbortSignal) => Promise<ActiveChannel>;

const toError = (value: unknown): Error => (value instanceof Error ? value : new Error(String(value)));
const abortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');

const readAbortReason = (payload: Uint8Array): string => {
  try {
    return decodeJsonPayload(payload, isStreamAbortPayload).reason;
  } catch {
    return 'stream aborted by host';
  }
};

/** `fetch` over the tunnel. A request that was sent is never sent again: the server may have run it. */
export const tunnelFetch = async (
  waitForChannel: WaitForChannel,
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => {
  const { body: requestBody, signal, ...head } = await normalizeTunnelRequest(input, init);
  if (signal?.aborted) throw abortError();
  const channel = await waitForChannel(signal);
  if (signal?.aborted) throw abortError();
  const streamId = channel.nextStreamId();
  const send = (type: TunnelFrameTypeValue, payload: Uint8Array = EMPTY_PAYLOAD) => (
    channel.send(encodeTunnelFrame(type, streamId, payload))
  );
  const sendAbort = (reason: string) => send(TunnelFrameType.StreamAbort, encodeJsonPayload({ reason }));

  return new Promise<Response>((resolve, reject) => {
    let answered = false;
    let finished = false;
    let responseBody: ReadableStreamDefaultController<Uint8Array> | null = null;

    const finish = (): void => {
      finished = true;
      channel.dropStream(streamId);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error): void => {
      if (finished) return;
      finish();
      if (answered) responseBody?.error(error);
      else reject(error);
    };
    const onAbort = (): void => {
      sendAbort('aborted');
      fail(abortError());
    };

    const answer = (payload: Uint8Array): void => {
      const { status, headers } = decodeJsonPayload(payload, isHttpResponsePayload);
      const hasBody = status !== 204 && status !== 205 && status !== 304;
      const body = hasBody ? new ReadableStream<Uint8Array>({
        start(controller) {
          responseBody = controller;
        },
        cancel() {
          if (finished) return;
          finish();
          sendAbort('response body cancelled');
        },
      }) : null;
      answered = true;
      resolve(new Response(body, { status, headers }));
      if (!hasBody) finish();
    };

    channel.addStream(streamId, {
      handleFrame(frameType, payload) {
        switch (frameType) {
          case TunnelFrameType.HttpResponse:
            if (answered) return;
            try {
              answer(payload);
            } catch (error) {
              sendAbort('malformed response head');
              fail(toError(error));
            }
            return;
          case TunnelFrameType.HttpBody:
            responseBody?.enqueue(payload);
            return;
          case TunnelFrameType.StreamEnd:
            if (!answered) {
              fail(new Error('tunnel stream ended before response head'));
              return;
            }
            finish();
            responseBody?.close();
            return;
          case TunnelFrameType.StreamAbort:
            fail(new Error(readAbortReason(payload)));
        }
      },
      fail,
    });
    signal?.addEventListener('abort', onAbort, { once: true });

    const sendRequest = async (): Promise<void> => {
      send(TunnelFrameType.HttpRequest, encodeJsonPayload(head satisfies TunnelHttpRequestPayload));
      for await (const chunk of requestBody ?? []) {
        if (finished) return;
        for (const piece of chunkPayload(chunk)) send(TunnelFrameType.HttpBody, piece);
      }
      if (!finished) send(TunnelFrameType.StreamEnd);
    };
    sendRequest().catch((error: unknown) => {
      if (finished) return;
      sendAbort('request body failed');
      fail(toError(error));
    });
  });
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Runs a caller's handler. One that throws must not take the tunnel's other streams with it. */
const notify = (handler: () => void): void => {
  try {
    handler();
  } catch {
    // The caller's own problem.
  }
};

export const openTunnelWebSocket = (
  waitForChannel: WaitForChannel,
  pathWithQuery: string,
  protocols: string[] = [],
): RelayTunnelWebSocket => {
  let readyState = WS_CONNECTING;
  let channel: ActiveChannel | null = null;
  let streamId = 0;

  const settle = (code: number, reason: string, failed = false): void => {
    if (readyState === WS_CLOSED) return;
    readyState = WS_CLOSED;
    channel?.dropStream(streamId);
    if (failed) notify(() => socket.onerror?.());
    notify(() => socket.onclose?.({ code, reason }));
  };

  const socket: RelayTunnelWebSocket = {
    get readyState() {
      return readyState;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data) {
      if (readyState !== WS_OPEN || !channel) throw new Error('relay tunnel socket is not open');
      const frames = typeof data === 'string'
        ? encodeFragmentedMessage(TunnelFrameType.WsText, streamId, textEncoder.encode(data))
        : encodeFragmentedMessage(TunnelFrameType.WsBinary, streamId, data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      frames.forEach(channel.send);
    },
    close(code = 1000, reason = '') {
      if (readyState === WS_CLOSED) return;
      // Also while the host is still opening it, or its end would stay open.
      channel?.send(encodeTunnelFrame(TunnelFrameType.WsClose, streamId, encodeJsonPayload({ code, reason })));
      settle(code, reason);
    },
  };

  const open = async (): Promise<void> => {
    const opened = await waitForChannel();
    if (readyState === WS_CLOSED) return;
    channel = opened;
    streamId = channel.nextStreamId();
    channel.addStream(streamId, {
      handleFrame(frameType, payload) {
        switch (frameType) {
          case TunnelFrameType.WsOpened:
            readyState = WS_OPEN;
            notify(() => socket.onopen?.());
            return;
          case TunnelFrameType.WsText:
            notify(() => socket.onmessage?.({ data: textDecoder.decode(payload) }));
            return;
          case TunnelFrameType.WsBinary:
            notify(() => socket.onmessage?.({ data: payload.slice().buffer }));
            return;
          case TunnelFrameType.WsClose: {
            let close = { code: 1000, reason: '' };
            try {
              close = decodeJsonPayload(payload, isWsClosePayload);
            } catch {
              // It is closed all the same.
            }
            settle(close.code, close.reason);
            return;
          }
          case TunnelFrameType.StreamAbort:
            settle(1006, readAbortReason(payload), true);
        }
      },
      // 1012: the host went away, so callers' own reconnects try again.
      fail: (error) => settle(1012, error.message, true),
    });
    const [path, ...rest] = pathWithQuery.split('?');
    // No Origin: the host sets its own, and ours is unreliable in WKWebView.
    const head: TunnelWsOpenPayload = { path, query: rest.join('?'), ...(protocols.length > 0 ? { protocols } : {}) };
    channel.send(encodeTunnelFrame(TunnelFrameType.WsOpen, streamId, encodeJsonPayload(head)));
  };
  open().catch((error: unknown) => settle(1006, toError(error).message, true));

  return socket;
};
