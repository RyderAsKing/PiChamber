import React from 'react';
import { shallow } from 'zustand/shallow';
import { toast } from '@/components/ui';
import { piClient } from '@/lib/pi/client';
import { usePiProviderSelectionStore } from '@/lib/pi/provider-selection';
import type { PiProviderLoginInput, PiProviderLoginState } from '@/lib/pi/protocol';
import type { PiProvider, PiThinkingLevel } from '@/lib/pi/types';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { useConfigStore } from '@/stores/useConfigStore';
import { useUIStore } from '@/stores/useUIStore';
import { reportSettingsSaveState } from '@/lib/persistence';
import {
  busySettingsMessage,
  isDeferredPiMutation,
  isSessionBusyError,
} from '@/lib/pi/mutation-status';
import { thinkingModelKey } from '@/lib/pi/thinking';
import { providerScope, sortProviders } from './providerModelHelpers';
import type { CustomProviderPersistPlan } from './custom-provider-form';

export function useProvidersPageState() {
  const selectedProviderId = usePiProviderSelectionStore((state) => state.selectedProviderId);
  const setSelectedProviderId = usePiProviderSelectionStore((state) => state.setSelectedProviderId);
  const hiddenModels = useUIStore((state) => state.hiddenModels);
  const toggleHiddenModel = useUIStore((state) => state.toggleHiddenModel);
  const hideAllModels = useUIStore((state) => state.hideAllModels);
  const showAllModels = useUIStore((state) => state.showAllModels);
  const configProviders = useConfigStore((state) => state.providers);
  const settingsDefaultThinkingByModel = useConfigStore((state) => state.settingsDefaultThinkingByModel);
  const setSettingsDefaultThinkingByModel = useConfigStore((state) => state.setSettingsDefaultThinkingByModel);
  const setSettingsDefaultThinking = useConfigStore((state) => state.setSettingsDefaultThinking);

  const [providers, setProviders] = React.useState<readonly PiProvider[] | null>(null);
  const [apiKey, setApiKey] = React.useState('');
  const [promptValue, setPromptValue] = React.useState('');
  const [login, setLogin] = React.useState<PiProviderLoginState | null>(null);
  const [customEditing, setCustomEditing] = React.useState(false);
  const [providerConfig, setProviderConfig] = React.useState<Awaited<ReturnType<typeof piClient.getProviderConfig>>['config']>(null);
  const [busy, setBusy] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [catalogRefreshFeedback, setCatalogRefreshFeedback] = React.useState<'success' | 'error' | null>(null);
  const [thinkingBusyKeys, setThinkingBusyKeys] = React.useState<Set<string>>(new Set());
  const [providerQuery, setProviderQuery] = React.useState('');
  const [visibleCap, setVisibleCap] = React.useState(80);
  const [deferredModelTarget, setDeferredModelTarget] = React.useState<{
    providerId: string;
    modelId: string;
  } | null>(null);

  const showProviders = React.useCallback((list: readonly PiProvider[]) => {
    setProviders(list);
    setFailed(false);
  }, []);

  const refresh = React.useCallback(async () => {
    try {
      showProviders((await piClient.listProviders(providerScope())).providers);
    } catch {
      setFailed(true);
      return;
    }
    void useConfigStore.getState().loadProviders({ source: 'providersPage:refresh' });
  }, [showProviders]);

  /** Asks Pi to read its model catalogs again. `announce` says how it went. */
  const refreshProviders = async ({ announce = false } = {}) => {
    if (refreshing) return;
    setRefreshing(true);
    setCatalogRefreshFeedback(null);
    try {
      showProviders((await piClient.refreshProviders(providerScope())).providers);
      const configStore = useConfigStore.getState();
      configStore.invalidateProviderCache();
      void configStore.loadProviders({ source: 'providersPage:refreshCatalog' });
      if (announce) {
        setCatalogRefreshFeedback('success');
        toast.success('Model catalog refreshed');
      }
    } catch {
      setFailed(true);
      if (announce) {
        setCatalogRefreshFeedback('error');
        toast.error('Could not refresh model catalog');
      }
    } finally {
      setRefreshing(false);
    }
  };

  const refreshAfterModelAdd = React.useCallback(async (
    deferred: boolean,
    target: { providerId: string; modelId: string },
  ) => {
    // When runtime recreation is deferred, the old live catalog does not yet
    // include the new model. Wait until the idle-edge catalog load contains
    // this exact addition rather than reacting to an unrelated store update.
    if (deferred) {
      setDeferredModelTarget(target);
      return;
    }
    const scope = providerScope();
    try {
      const { providers: result } = await piClient.listProviders(scope);
      if (scope.runtimeKey !== getRuntimeKey()) return;
      showProviders(result);
      const configStore = useConfigStore.getState();
      configStore.invalidateProviderCache();
      void configStore.loadProviders({ source: 'providersPage:addModel' });
    } catch {
      if (scope.runtimeKey !== getRuntimeKey()) return;
      // Preserve the prior authoritative list; a post-save refresh failure is
      // toast-only and never becomes a page-level provider failure.
      toast.error('Model added, but providers could not be refreshed');
    }
  }, [showProviders]);

  React.useEffect(() => {
    if (!deferredModelTarget) return;
    const added = configProviders.some(
      (provider) => provider.id === deferredModelTarget.providerId
        && provider.models.some((model) => model.id === deferredModelTarget.modelId),
    );
    if (!added) return;
    setDeferredModelTarget(null);
    void refreshAfterModelAdd(false, deferredModelTarget);
  }, [configProviders, deferredModelTarget, refreshAfterModelAdd]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  React.useEffect(() => {
    let active = true;
    const scope = providerScope();
    void piClient
      .getSettings(scope)
      .then((snapshot) => {
        if (!active) return;
        if (scope.runtimeKey !== getRuntimeKey()) return;
        const map = snapshot.pichamber.defaultThinkingByModel ?? {};
        const thinking = snapshot.pichamber.defaultThinking;
        const current = useConfigStore.getState();
        if (!shallow(current.settingsDefaultThinkingByModel, map)) setSettingsDefaultThinkingByModel(map);
        if (thinking !== current.settingsDefaultThinking) setSettingsDefaultThinking(thinking);
      })
      .catch(() => {
        // Preserve existing map on fetch failure — empty is not authoritative.
      });
    return () => {
      active = false;
    };
  }, [setSettingsDefaultThinking, setSettingsDefaultThinkingByModel]);

  React.useEffect(() => {
    if (!login || login.state !== 'pending') return;
    let active = true;
    const timer = window.setInterval(() => {
      void piClient
        .getProviderLogin(login.providerId, login.id, providerScope())
        .then((result) => {
          if (!active) return;
          setLogin(result.login);
          if (result.login.state === 'complete') void refresh();
        })
        .catch(() => {
          if (active)
            setLogin((current) =>
              current ? { ...current, state: 'failed', error: { code: 'PROVIDER_AUTH_REQUIRED' } } : current,
            );
        });
    }, 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [login, refresh]);

  React.useEffect(() => {
    if (!login || login.state !== 'complete' || !providers) return;
    const authed = providers.find((item) => item.id === login.providerId)?.authenticated === true;
    if (authed) setLogin(null);
  }, [login, providers]);

  const provider = providers?.find((item) => item.id === selectedProviderId) ?? null;
  const providerId = provider?.id;

  React.useEffect(() => {
    if (!providerId) {
      setProviderConfig(null);
      return;
    }
    let active = true;
    void piClient
      .getProviderConfig(providerId, providerScope())
      .then((result) => {
        if (active) setProviderConfig(result.config);
      })
      .catch(() => {
        if (active) setProviderConfig((current) => (current?.providerId === providerId ? current : null));
      });
    return () => {
      active = false;
    };
    // Read again with each new list: an edit or an added model changed what is saved.
  }, [providerId, providers]);

  const handleThinkingChange = React.useCallback(
    async (pId: string, mId: string, level: PiThinkingLevel | null) => {
      const key = thinkingModelKey({ providerId: pId, modelId: mId });
      if (!key) return;
      const scope = providerScope();
      const previousMap = useConfigStore.getState().settingsDefaultThinkingByModel;
      const optimisticMap: Record<string, string> = { ...previousMap };
      if (level === null) delete optimisticMap[key];
      else optimisticMap[key] = level;
      setSettingsDefaultThinkingByModel(optimisticMap);
      setThinkingBusyKeys((prev) => new Set(prev).add(key));
      reportSettingsSaveState('saving');
      try {
        const result = await piClient.setPiChamberDefaults({ defaultThinkingByModel: { [key]: level } }, scope);
        if (scope.runtimeKey !== getRuntimeKey()) {
          setSettingsDefaultThinkingByModel(previousMap);
          return;
        }
        const nextMap = (result.pichamber.defaultThinkingByModel ?? {}) as Record<string, string>;
        setSettingsDefaultThinkingByModel(nextMap);
        if (result.pichamber.defaultThinking !== undefined) setSettingsDefaultThinking(result.pichamber.defaultThinking);
        reportSettingsSaveState('saved');
      } catch {
        if (scope.runtimeKey === getRuntimeKey()) setSettingsDefaultThinkingByModel(previousMap);
        reportSettingsSaveState('error');
      } finally {
        setThinkingBusyKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [setSettingsDefaultThinking, setSettingsDefaultThinkingByModel],
  );

  React.useEffect(() => {
    setVisibleCap(80);
    setApiKey('');
  }, [providerId]);

  const displayModels = provider?.models.slice(0, visibleCap) ?? [];
  const hasMore = provider ? provider.models.length > displayModels.length : false;

  const filteredProviders = React.useMemo(() => {
    const query = providerQuery.trim().toLowerCase();
    return sortProviders(providers ?? [])
      .filter((item) => [item.label, item.id].some((text) => text.toLowerCase().includes(query)));
  }, [providers, providerQuery]);

  const signIn = async (input: PiProviderLoginInput) => {
    try {
      const result = await piClient.loginProvider(input, providerScope());
      setApiKey('');
      setPromptValue('');
      setLogin(result.login);
      if (result.login.state === 'complete') await refresh();
    } catch {
      setLogin({ id: '', providerId: input.providerId, state: 'failed', error: { code: 'PROVIDER_AUTH_REQUIRED' } });
    }
  };

  const saveCustomProvider = async (plan: CustomProviderPersistPlan) => {
    setBusy(true);
    try {
      const result = await piClient.setProviderModels(plan.provider, providerScope());
      if (isDeferredPiMutation(result)) {
        // Do not submit an API key to a runtime that cannot see the newly
        // saved provider yet. The form stays open so the user can connect it
        // once the active sessions are idle.
        toast.info('Provider configuration saved. Connect it after active sessions are idle.');
        return;
      }
      await refresh();
      setSelectedProviderId(plan.provider.providerId);
      setCustomEditing(false);
      if (plan.apiKey) await signIn({ providerId: plan.provider.providerId, type: 'api_key', apiKey: plan.apiKey });
    } catch (error) {
      if (isSessionBusyError(error)) {
        toast.info(busySettingsMessage('Provider configuration'));
      } else {
        toast.error('Could not save the provider. Check its details and try again.');
      }
    } finally {
      setBusy(false);
    }
  };

  const startLogin = async (type: 'api_key' | 'oauth') => {
    if (!provider || busy || (type === 'api_key' && apiKey.trim().length === 0)) return;
    setBusy(true);
    await signIn({ providerId: provider.id, type, ...(type === 'api_key' ? { apiKey: apiKey.trim() } : {}) });
    setBusy(false);
  };

  const submitPrompt = async () => {
    if (!login || !login.prompt || promptValue.length === 0 || busy) return;
    setBusy(true);
    try {
      const result = await piClient.respondProviderLogin(login.providerId, login.id, promptValue, providerScope());
      setPromptValue('');
      setLogin(result.login);
      if (result.login.state === 'complete') await refresh();
    } catch {
      // The browser callback may have settled the login first; report its authoritative state.
      try {
        const status = await piClient.getProviderLogin(login.providerId, login.id, providerScope());
        setLogin(status.login);
        if (status.login.state === 'complete') await refresh();
      } catch {
        setLogin((current) => (current ? { ...current, state: 'failed', error: { code: 'PROVIDER_AUTH_REQUIRED' } } : current));
      }
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    if (!provider || busy) return;
    setBusy(true);
    try {
      await piClient.logoutProvider({ providerId: provider.id }, providerScope());
      setLogin(null);
      await refresh();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return {
    selectedProviderId,
    setSelectedProviderId,
    hiddenModels,
    toggleHiddenModel,
    hideAllModels,
    showAllModels,
    settingsDefaultThinkingByModel,
    providers,
    apiKey,
    setApiKey,
    promptValue,
    setPromptValue,
    login,
    customEditing,
    setCustomEditing,
    providerConfig,
    busy,
    failed,
    refreshing,
    catalogRefreshFeedback,
    thinkingBusyKeys,
    providerQuery,
    setProviderQuery,
    setVisibleCap,
    refreshProviders,
    refreshAfterModelAdd,
    provider,
    filteredProviders,
    displayModels,
    hasMore,
    saveCustomProvider,
    startLogin,
    submitPrompt,
    logout,
    handleThinkingChange,
  };
}
