import { describe, expect, test } from 'bun:test';

import { createRelayHost } from '@/test-kit/relayHost';
import { exportPublicKeyJwk, generateEcdhKeyPair } from './crypto';
import { createClientHandshake, type EstablishedChannelCrypto } from './handshake';

const createHost = async () => {
  const { privateKey, publicKey } = await generateEcdhKeyPair();
  return { privateKey, publicJwk: await exportPublicKeyJwk(publicKey) };
};

const connect = async ({ clientBatch, hostBatch }: { clientBatch?: boolean; hostBatch?: boolean } = {}) => {
  const host = await createHost();
  const client = await createClientHandshake(host.publicJwk, { batch: clientBatch });
  const hostAction = await createRelayHost(host.privateKey, { batch: hostBatch })(client.helloText);
  const clientAction = await client.handleText(hostAction.ready);
  if (clientAction.type !== 'established') throw new Error(`the client answered ${clientAction.type}`);
  return { client, host: hostAction, established: clientAction };
};

describe('the relay handshake', () => {
  test('opens a channel that works both ways', async () => {
    const { host, established } = await connect();
    const send = async (from: EstablishedChannelCrypto, to: EstablishedChannelCrypto, text: string) => (
      new TextDecoder().decode(await to.decryptor.decrypt(await from.encryptor.encrypt(new TextEncoder().encode(text))))
    );
    expect(await send(established.channel, host.channel, 'ping')).toBe('ping');
    expect(await send(host.channel, established.channel, 'pong')).toBe('pong');
  });

  test.each([
    [undefined, undefined, true],
    [false, true, false],
    [true, false, false],
  ])('batches only when both can (client %p, host %p)', async (clientBatch, hostBatch, expected) => {
    const { host, established } = await connect({ clientBatch, hostBatch });
    expect([host.batch, established.batch]).toEqual([expected, expected]);
  });

  test('ignores a second ready, and fails on other plain text once open', async () => {
    const { client } = await connect();
    expect((await client.handleText(JSON.stringify({ t: 'ready', v: 1 }))).type).toBe('ignore');
    expect((await client.handleText('{"anything":"plaintext"}')).type).toBe('fail');
  });

  test('ignores plain text it does not know before that', async () => {
    const client = await createClientHandshake((await createHost()).publicJwk);
    for (const noise of ['not json', 'null', '{"type":"sync","connectionIds":[]}', '{"t":"ready","v":99}']) {
      expect((await client.handleText(noise)).type).toBe('ignore');
    }
  });

  test('another host than the one it was paired with cannot be read', async () => {
    const paired = await createHost();
    const impostor = await createHost();
    const client = await createClientHandshake(paired.publicJwk);
    const answer = await createRelayHost(impostor.privateKey)(client.helloText);
    const action = await client.handleText(answer.ready);
    if (action.type !== 'established') throw new Error('the client did not finish');
    await expect(action.channel.decryptor.decrypt(await answer.channel.encryptor.encrypt(new Uint8Array([1])))).rejects.toThrow();
  });
});
