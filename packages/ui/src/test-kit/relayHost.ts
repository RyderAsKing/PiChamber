import {
  createFrameDecryptor, createFrameEncryptor, deriveSessionKeys, importEcdhPublicKey, type FrameDecryptor, type FrameEncryptor,
} from '@/lib/relay/crypto';
import type { E2eeHelloMessage } from '@/lib/relay/protocol';

type HostAnswer = { ready: string; batch: boolean; channel: { encryptor: FrameEncryptor; decryptor: FrameDecryptor } };

/** The server's half of the relay handshake, for tests. A repeated `hello` gets the same answer. */
export const createRelayHost = (privateKey: CryptoKey, { batch = true }: { batch?: boolean } = {}) => {
  let answer: Promise<HostAnswer> | undefined;
  return (helloText: string): Promise<HostAnswer> => (answer ??= (async () => {
    const hello = JSON.parse(helloText) as E2eeHelloMessage;
    const nonce = Uint8Array.from(atob(hello.nonce.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
    const keys = await deriveSessionKeys(privateKey, await importEcdhPublicKey(hello.clientPubJwk), nonce);
    const agreed = batch && hello.batch === true;
    return {
      ready: JSON.stringify({ t: 'ready', v: 1, ...(agreed ? { batch: true } : {}) }),
      batch: agreed,
      channel: { encryptor: createFrameEncryptor(keys.hostToClient), decryptor: createFrameDecryptor(keys.clientToHost) },
    };
  })());
};
