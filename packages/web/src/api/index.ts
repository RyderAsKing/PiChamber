import type { RuntimeAPIs } from '@pichamber/ui/lib/api/types';
import { gitApiHttp } from '@pichamber/ui/lib/gitApiHttp';
import { terminalApi } from '@pichamber/ui/lib/terminalApi';
import { useDirectoryStore } from '@pichamber/ui/stores/useDirectoryStore';
import { createWebGitHubAPI } from './github';
import { createWebFilesAPI } from './files';
import { createWebNotificationsAPI } from './notifications';
import { createWebClientAuthAPI } from './clientAuth';

export const createWebAPIs = (): RuntimeAPIs => ({
  runtime: { platform: 'web', isDesktop: false },
  terminal: terminalApi,
  git: gitApiHttp,
  github: createWebGitHubAPI(),
  files: createWebFilesAPI(() => useDirectoryStore.getState().currentDirectory),
  notifications: createWebNotificationsAPI(),
  clientAuth: createWebClientAuthAPI(),
});
