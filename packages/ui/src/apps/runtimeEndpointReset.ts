import type { RuntimeEndpointChangedDetail } from '@/lib/runtime-switch';
import { resetTerminalTransport } from '@/lib/terminalApi';
import { useConfigStore } from '@/stores/useConfigStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { useGitStore } from '@/stores/useGitStore';
import { useWorktreeStore } from '@/stores/useWorktreeStore';
import { useWorktreeCreationStore } from '@/stores/useWorktreeCreationStore';
import { useGitHubPrStatusStore } from '@/stores/useGitHubPrStatusStore';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useTerminalStore } from '@/stores/useTerminalStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useSnippetsStore } from '@/stores/useSnippetsStore';
import { usePromptTemplatesStore } from '@/stores/usePromptTemplatesStore';
import { useSkillsStore } from '@/stores/useSkillsStore';
import { useExtensionConfigStore } from '@/plugins/extensionConfigStore';
import { useMarketplaceStore } from '@/plugins/marketplaceStore';
import { usePluginsStore } from '@/plugins/store';
import { usePluginSessionStore } from '@/plugins/sessionStore';
import { resetCommandCatalogForRuntimeSwitch } from '@/stores/useCommandCatalogStore';
import { resetFilesystemCaches } from '@/lib/fsApi';
import { resetSttStatusCache } from '@/lib/dictation/stt-status';
import { resetLspConnections } from '@/lib/lsp/connection';
import { clearLspServerCatalogCache } from '@/lib/lsp/useLspEditorExtension';
import { resetPiRuntimeHealthCache } from '@/lib/pi/transport';
import { resetGitHttpCachesForRuntimeSwitch } from '@/lib/gitApiHttp';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { resetSessionOrdering } from '@/sync/session-ordering';
import { resetSessionActivityTiming } from '@/sync/session-activity-timing';
import { updateBrowserURL } from '@/lib/router';

// A switch between two addresses of one server preserves the mounted sync and terminal state.
// Resetting the terminal transport prompts mounted views to reattach their PTYs.
export const reconnectAppForTransportSwitch = (): void => {
  resetTerminalTransport();
};

export const resetAppForRuntimeEndpointChange = (detail: RuntimeEndpointChangedDetail): void => {
  useSessionUIStore.getState().prepareForRuntimeSwitch(detail.previousRuntimeKey);
  // Clear ownership before the generation bump so mounted views cannot attach
  // an old PTY ID on the new runtime.
  useTerminalStore.getState().clearAll();
  resetTerminalTransport();
  // Language server sockets and their per-directory catalogs belong to the
  // previous runtime; drop them before the new endpoint is applied.
  resetLspConnections();
  clearLspServerCatalogCache();
  // The previous runtime's cwd is not meaningful on the new host (for
  // example, a Windows path must never be sent to a WSL daemon). Clear it
  // before the new runtime's settings/project snapshot is applied.
  useDirectoryStore.getState().resetForRuntimeSwitch();
  useSnippetsStore.getState().resetForRuntimeSwitch();
  usePromptTemplatesStore.getState().resetForRuntimeSwitch();
  resetCommandCatalogForRuntimeSwitch();
  // Boot-read memos are runtime-scoped: the previous host's home directory,
  // daemon health, and dictation status must never serve the new runtime.
  resetFilesystemCaches();
  resetPiRuntimeHealthCache();
  resetSttStatusCache();
  useSkillsStore.getState().resetForRuntimeSwitch();
  // Plugin state belongs to the previous server.
  usePluginsStore.getState().resetForRuntimeSwitch();
  usePluginSessionStore.getState().resetForRuntimeSwitch();
  useExtensionConfigStore.getState().resetForRuntimeSwitch();
  useMarketplaceStore.getState().resetForRuntimeSwitch();
  useConfigStore.setState({
    providers: [],
    isConnected: false,
    isInitialized: false,
    connectionPhase: 'connecting',
    lastDisconnectReason: null,
  });
  useProjectsStore.getState().resetForRuntimeSwitch();
  // Global-list isolation is owned by PiSessionStore (`resetForRuntime` via
  // the runtime-endpoint subscription clears the catalog, generations, and
  // tombstones). No wrapper reset remains.
  resetSessionOrdering();
  // Turn timings belong to the previous instance's sessions, and the reset also
  // restarts the resume window so the switch is treated as a fresh load.
  resetSessionActivityTiming();
  useGitStore.getState().resetForRuntimeSwitch(detail.runtimeKey);
  useWorktreeStore.getState().resetForRuntimeSwitch(detail.runtimeKey);
  resetGitHttpCachesForRuntimeSwitch();
  useWorktreeCreationStore.getState().resetForRuntimeSwitch();
  useGitHubPrStatusStore.getState().resetForRuntimeSwitch();
  useFilesViewTabsStore.getState().resetForRuntimeSwitch(detail.runtimeKey);
  useSessionUIStore.getState().restoreForRuntimeSwitch(detail.runtimeKey);
  // A folder on the previous server; the new one's settings bring its own.
  useUIStore.setState({ defaultProjectsDir: null });
  const uiState = useUIStore.getState();
  updateBrowserURL({
    sessionId: useSessionUIStore.getState().currentSessionId,
    settingsPage: uiState.isSettingsDialogOpen ? uiState.settingsPage : null,
  }, { replace: true });
};
