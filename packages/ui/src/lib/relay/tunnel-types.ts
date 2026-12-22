import type { TunnelFrame } from './tunnel-codec';

export interface StreamHandler {
  handleFrame(frameType: TunnelFrame['frameType'], payload: Uint8Array): void;
  /** The connection ended with this stream still open. */
  fail(error: Error): void;
}

/** An established connection to the host, as the streams on it see it. */
export interface ActiveChannel {
  nextStreamId(): number;
  addStream(id: number, handler: StreamHandler): void;
  dropStream(id: number): void;
  /** Does nothing once the connection has ended. */
  send(frame: Uint8Array): void;
  readonly dead: boolean;
}
