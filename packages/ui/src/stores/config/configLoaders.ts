import { piClient } from '@/lib/pi/client';
import { configuredProviders } from '@/lib/pi/configured-providers';
import { getRuntimeKey } from '@/lib/runtime-switch';
import type { ProviderWithModelList } from './selection';

/** `starting`: the server's Pi daemon is still on its first start (DAEMON_STARTING). */
export const readPiHealth = async (): Promise<'ready' | 'starting' | 'unavailable'> => {
  const health = await piClient.health({ runtimeKey: getRuntimeKey() });
  if (health.state === 'ready') return 'ready';
  return health.error?.code === 'DAEMON_STARTING' ? 'starting' : 'unavailable';
};

/** The models a folder's sessions can use. A project's own extensions can add some. */
export const fetchProviders = async (directory: string | null): Promise<ProviderWithModelList[]> => {
  const response = await piClient.listProviders({ runtimeKey: getRuntimeKey(), directory: directory ?? undefined });
  return configuredProviders(response.providers).map((provider) => ({
    id: provider.id,
    name: provider.label ?? provider.id,
    authenticated: provider.authenticated === true,
    models: provider.models.map((model) => ({
      id: model.id,
      name: model.label ?? model.id,
      providerID: model.providerId,
      reasoning: model.supportsThinking === true,
      ...(Number.isSafeInteger(model.contextWindow) ? { limit: { context: model.contextWindow } } : {}),
      ...(model.thinkingLevels?.length ? { thinkingLevels: model.thinkingLevels } : {}),
    })),
  }));
};
