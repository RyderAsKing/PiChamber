// The client's half of the encrypted handshake: it sends `hello` with a
// one-time public key and a nonce, and the host answers `ready`. The host's
// half is packages/web/server/lib/relay/e2ee.js.

import {
  bytesToBase64Url,
  createFrameDecryptor,
  createFrameEncryptor,
  deriveSessionKeys,
  exportPublicKeyJwk,
  generateEcdhKeyPair,
  generateHandshakeNonce,
  importEcdhPublicKey,
  type FrameDecryptor,
  type FrameEncryptor,
} from './crypto';
import { RELAY_PROTOCOL_VERSION, type E2eeHelloMessage } from './protocol';

export interface EstablishedChannelCrypto {
  encryptor: FrameEncryptor;
  decryptor: FrameDecryptor;
}

type HandshakeAction =
  /** `batch`: both sides can put several tunnel frames in one encrypted message. */
  | { type: 'established'; channel: EstablishedChannelCrypto; batch: boolean }
  | { type: 'ignore' }
  | { type: 'fail'; reason: string };

/** The host's `ready` message, or null for anything else. */
const parseReady = (raw: string): { batch: boolean } | null => {
  try {
    const message = JSON.parse(raw) as Record<string, unknown> | null;
    // A host from before batching does not send the flag.
    return message?.t === 'ready' && message.v === RELAY_PROTOCOL_VERSION ? { batch: message.batch === true } : null;
  } catch {
    return null;
  }
};

interface ClientHandshake {
  /** The `hello` text frame. Send on open, and again on an interval until established. */
  helloText: string;
  /** Feed every inbound text frame, also after the channel is established. */
  handleText(raw: string): Promise<HandshakeAction>;
}

/**
 * `hostEncPubJwk` comes from the pairing offer (QR code or link) and is the
 * trust anchor: only the real host can derive the same session keys.
 */
export const createClientHandshake = async (
  hostEncPubJwk: JsonWebKey,
  { batch = true }: { batch?: boolean } = {},
): Promise<ClientHandshake> => {
  const hostPublicKey = await importEcdhPublicKey(hostEncPubJwk);
  const ephemeralKeyPair = await generateEcdhKeyPair();
  const nonce = generateHandshakeNonce();
  const hello: E2eeHelloMessage = {
    t: 'hello',
    v: RELAY_PROTOCOL_VERSION,
    clientPubJwk: await exportPublicKeyJwk(ephemeralKeyPair.publicKey),
    nonce: bytesToBase64Url(nonce),
    ...(batch ? { batch: true } : {}),
  };
  let established = false;
  return {
    helloText: JSON.stringify(hello),
    async handleText(raw) {
      const ready = parseReady(raw);
      if (established) {
        // The host answers every repeated `hello`, so a second `ready` is
        // expected on a slow first connection. Other plain text is not.
        return ready ? { type: 'ignore' } : { type: 'fail', reason: 'plaintext frame on established channel' };
      }
      // Before that, plain text we do not know may be the relay's own noise.
      if (!ready) return { type: 'ignore' };
      const keys = await deriveSessionKeys(ephemeralKeyPair.privateKey, hostPublicKey, nonce);
      established = true;
      return {
        type: 'established',
        batch: batch && ready.batch,
        channel: {
          encryptor: createFrameEncryptor(keys.clientToHost),
          decryptor: createFrameDecryptor(keys.hostToClient),
        },
      };
    },
  };
};
