import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useGitHubLogin, useGitHubStatusStore } from '@/stores/useGitHubStatusStore';

/**
 * The account the server's GitHub CLI acts as. Information only, and absent
 * without one: Settings covers installing the CLI and signing in.
 */
export const DesktopGitHubControl: React.FC = () => {
  const { github } = useRuntimeAPIs();
  const refresh = useGitHubStatusStore((state) => state.refresh);
  const login = useGitHubLogin();

  React.useEffect(() => {
    if (github) void refresh(github);
  }, [github, refresh]);

  if (!github || !login) return null;
  return (
    <span
      className="app-region-no-drag inline-flex h-8 cursor-default items-center gap-1.5 rounded-md px-2 transition-colors hover:bg-interactive-hover"
      title={`${login} via GitHub CLI`}
      aria-label={`Signed in to GitHub as ${login} via GitHub CLI`}
    >
      <Icon name="github-fill" className="h-3.5 w-3.5 shrink-0 text-foreground" />
      <span className="max-w-28 truncate typography-micro text-muted-foreground">@{login}</span>
    </span>
  );
};
