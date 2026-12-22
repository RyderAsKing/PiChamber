import type { RuntimeAPIs } from '@pichamber/ui/lib/api/types';
import { gitApiHttp } from '@pichamber/ui/lib/gitApiHttp';
import {
  createRuntimeUrlResolver,
  getRuntimeUrlResolver,
  setRuntimeUrlResolver,
  type RuntimeUrlResolver,
} from '@pichamber/ui/lib/runtime-url';
import { useDirectoryStore } from '@pichamber/ui/stores/useDirectoryStore';
import { createWebTerminalAPI } from './terminal';
import { createWebGitHubAPI } from './github';
import { createWebFilesAPI } from './files';
import { createWebSettingsAPI } from './settings';
import { createWebPermissionsAPI } from './permissions';
import { createWebNotificationsAPI } from './notifications';
import { createWebToolsAPI } from './tools';
import { createWebClientAuthAPI } from './clientAuth';

export interface WebAPIsOptions {
  urls?: RuntimeUrlResolver;
}

export const createActiveRuntimeUrlResolver = (): RuntimeUrlResolver => ({
  api: (...args) => getRuntimeUrlResolver().api(...args),
  authenticatedAsset: (...args) => getRuntimeUrlResolver().authenticatedAsset(...args),
  auth: (...args) => getRuntimeUrlResolver().auth(...args),
  health: (...args) => getRuntimeUrlResolver().health(...args),
  rawFile: (...args) => getRuntimeUrlResolver().rawFile(...args),
  sse: (...args) => getRuntimeUrlResolver().sse(...args),
  websocket: (...args) => getRuntimeUrlResolver().websocket(...args),
});

export const createWebAPIs = (options: WebAPIsOptions = {}): RuntimeAPIs => {
  const urls = options.urls ?? createRuntimeUrlResolver();
  setRuntimeUrlResolver(urls);
  const activeUrls = createActiveRuntimeUrlResolver();

  return {
    runtime: { platform: 'web', isDesktop: false, label: 'web' },
    terminal: createWebTerminalAPI(),
    git: gitApiHttp,
    github: createWebGitHubAPI(),
    files: createWebFilesAPI({ urls: activeUrls, getDirectory: () => useDirectoryStore.getState().currentDirectory }),
    settings: createWebSettingsAPI(),
    permissions: createWebPermissionsAPI(),
    notifications: createWebNotificationsAPI(),
    clientAuth: createWebClientAuthAPI(),
    tools: createWebToolsAPI(),
  };
};
