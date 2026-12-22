import type {
  ClientAuthAPI,
  PairingSessionCreateResult,
  PairingTransports,
  PendingPairingRecord,
  RemoteClientRecord,
} from '@pichamber/ui/lib/api/types';
import { runtimeFetch } from '@pichamber/ui/lib/runtime-fetch';

/** Sends one request; a failure carries the server's own words, else "Failed to `action`". */
const request = async <T>(method: 'GET' | 'POST' | 'DELETE', path: string, action: string, body?: unknown): Promise<T> => {
  const response = await runtimeFetch(`/api/client-auth/${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Accept: 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !payload) throw new Error(payload?.error || response.statusText || `Failed to ${action}`);
  return payload;
};

export const createWebClientAuthAPI = (): ClientAuthAPI => ({
  async listClients() {
    const { clients } = await request<{ clients?: RemoteClientRecord[] }>('GET', 'clients', 'load remote clients');
    return Array.isArray(clients) ? clients : [];
  },

  async createPairingSession(input = {}) {
    const created = await request<PairingSessionCreateResult>('POST', 'pairing/sessions', 'create pairing session', { label: '', ...input });
    if (typeof created.pairing?.secret !== 'string' || !created.server) throw new Error('Failed to create pairing session');
    return created;
  },

  async listPendingPairings() {
    const { pending } = await request<{ pending?: PendingPairingRecord[] }>('GET', 'pairing/sessions', 'load pending pairings');
    return Array.isArray(pending) ? pending : [];
  },

  async getPairingTransports() {
    // Servers before these fields leave them out.
    const { local, lan, relayAvailable, tailscale, publicUrl, requestUrl, inContainer } =
      await request<Partial<PairingTransports>>('GET', 'pairing/transports', 'load pairing transports');
    return {
      local: local ?? null,
      lan: lan ?? null,
      relayAvailable: relayAvailable !== false,
      ...(typeof tailscale?.available === 'boolean'
        ? { tailscale: { available: tailscale.available, url: tailscale.url ?? null, mode: tailscale.mode === 'public' ? 'public' : 'private' } }
        : {}),
      publicUrl: publicUrl || null,
      requestUrl: requestUrl || null,
      ...(inContainer === true ? { inContainer } : {}),
    };
  },

  async cancelPairing(id) {
    await request('DELETE', `pairing/sessions/${encodeURIComponent(id)}`, 'cancel pairing');
  },

  async revokeClient(id) {
    await request('DELETE', `clients/${encodeURIComponent(id)}`, 'revoke remote client');
  },

  async purgeRevokedClients() {
    await request('DELETE', 'clients', 'clear revoked clients');
  },
});
