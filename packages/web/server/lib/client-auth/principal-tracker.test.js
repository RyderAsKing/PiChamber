import { describe, expect, it } from 'bun:test';

import { createRevocationCoordinator } from './principal-tracker.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A coordinator over a credential store another process may write, and what it closed. */
const setUp = (limits = {}) => {
  const store = { revoked: [], failing: false, reads: 0 };
  const coordinator = createRevocationCoordinator({
    listRevokedClientIds: async () => {
      store.reads += 1;
      if (store.failing) throw new Error('store read failed');
      return store.revoked;
    },
    pollIntervalMs: 5,
    ...limits,
  });
  const closed = [];
  const connect = (principal, { generation = coordinator.getGeneration(), close = (reason) => closed.push([principal, reason]) } = {}) => (
    coordinator.trackLiveConnection({ principal, generation, close })
  );
  return { store, coordinator, closed, connect };
};

describe('revocation coordinator', () => {
  it('closes only the revoked client, once, and reports the count', () => {
    const { coordinator, closed, connect } = setUp();
    connect('client:a');
    connect('client:a');
    connect('client:b');

    expect(coordinator.clientRevoked('a')).toBe(2);
    expect(coordinator.clientRevoked('a')).toBe(0);
    expect(coordinator.clientRevoked('unknown')).toBe(0);
    expect(closed).toEqual([['client:a', 'credential-revoked'], ['client:a', 'credential-revoked']]);
    expect(coordinator.countPrincipal('client:b')).toBe(1);
  });

  it('forgets a connection that ended by itself', () => {
    const { coordinator, closed, connect } = setUp();
    const connection = connect('client:a');
    connection.end();
    connection.end();
    expect(coordinator.countPrincipal('client:a')).toBe(0);
    expect(coordinator.clientRevoked('a')).toBe(0);
    expect(closed).toEqual([]);
  });

  it('a close that throws does not keep the others open', () => {
    const { coordinator, closed, connect } = setUp();
    connect('client:bad', { close: () => { throw new Error('destroy failed'); } });
    connect('session');
    expect(coordinator.revokeAllLive()).toBe(2);
    expect(closed).toEqual([['session', 'global-invalidation']]);
  });

  it('applies revocations from another process, also after a failed read', async () => {
    const { store, coordinator, closed, connect } = setUp();
    connect('client:a');
    store.failing = true;
    coordinator.start();
    await wait(25);
    expect(store.reads).toBeGreaterThan(0);
    expect(closed).toEqual([]);

    store.revoked = ['a'];
    store.failing = false;
    await wait(25);
    expect(closed).toEqual([['client:a', 'credential-revoked']]);
    coordinator.dispose();
  });

  it('dispose stops polling, closes what is open and refuses what comes later', async () => {
    const { store, coordinator, closed, connect } = setUp();
    connect('client:a');
    coordinator.start();
    await wait(20);
    coordinator.dispose();
    expect(connect('client:b').active).toBe(false);
    expect(closed).toEqual([['client:a', 'shutdown'], ['client:b', 'shutdown']]);

    const { reads } = store;
    await wait(20);
    expect(store.reads).toBe(reads);
  });

  it.each([
    ['per principal', { maxPerPrincipal: 2 }, 'client:a'],
    ['in total', { maxTotal: 3 }, 'client:c'],
  ])('refuses a connection beyond the limit %s and leaves the others open', (_name, limits, principal) => {
    const { coordinator, closed, connect } = setUp(limits);
    connect('client:a');
    connect('client:a');
    connect('client:b');

    const refused = connect(principal);
    refused.end();
    expect(refused.active).toBe(false);
    expect(closed).toEqual([[principal, 'over-limit']]);
    expect(coordinator.countPrincipal('client:a')).toBe(2);
    expect(coordinator.countPrincipal('client:b')).toBe(1);
  });

  it('refuses a client that was revoked while its credential was being checked', () => {
    const { coordinator, closed, connect } = setUp();
    coordinator.clientRevoked('a');
    expect(connect('client:a').active).toBe(false);
    expect(closed).toEqual([['client:a', 'credential-revoked']]);
  });

  it('refuses a connection whose check began before a global sign-out', () => {
    const { coordinator, closed, connect } = setUp();
    const generation = coordinator.getGeneration();
    coordinator.revokeAllLive();
    expect(connect('session', { generation }).active).toBe(false);
    expect(closed).toEqual([['session', 'global-invalidation']]);
    expect(connect('session').active).toBe(true);
  });

  it('remembers a bounded number of revoked clients, the oldest going first', () => {
    const { coordinator, connect } = setUp({ maxRevoked: 2 });
    for (const clientId of ['a', 'b', 'c']) coordinator.clientRevoked(clientId);
    expect(['client:a', 'client:b', 'client:c'].map((principal) => connect(principal).active)).toEqual([true, false, false]);
  });
});
