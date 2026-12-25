import type { IconName } from '@/components/icon/icons';

/** The workspace's tabs on phones and tablets, with labels short enough for the drawer's strip. */
export type MobileWorkspaceTab = 'changes' | 'files' | 'terminal' | 'pull-requests' | 'issues';

export type MobileWorkspaceTabDef = {
  id: MobileWorkspaceTab;
  label: string;
  icon: IconName;
};

const PROJECT_TABS: readonly MobileWorkspaceTabDef[] = [
  { id: 'changes', label: 'Changes', icon: 'git-branch' },
  { id: 'files', label: 'Files', icon: 'file-text' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal-box' },
];

const ALL_TABS: readonly MobileWorkspaceTabDef[] = [
  ...PROJECT_TABS,
  { id: 'pull-requests', label: 'PRs', icon: 'git-pull-request' },
  { id: 'issues', label: 'Issues', icon: 'task' },
];

export const getMobileWorkspaceTabs = (hasGitHub: boolean): readonly MobileWorkspaceTabDef[] =>
  (hasGitHub ? ALL_TABS : PROJECT_TABS);
