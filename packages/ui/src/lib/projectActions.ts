import type { IconName } from "@/components/icon/icons";

export const PROJECT_ACTION_ICONS: Array<{
  key: string;
  label: string;
  Icon: IconName;
}> = [
  { key: 'play', label: 'Play', Icon: 'play' },
  { key: 'build', label: 'Build', Icon: 'hammer' },
  { key: 'lint', label: 'Lint', Icon: 'checkbox-circle' },
  { key: 'terminal', label: 'Terminal', Icon: 'terminal-box' },
  { key: 'tools', label: 'Tools', Icon: 'tools' },
  { key: 'bug', label: 'Bug', Icon: 'bug' },
  { key: 'flask', label: 'Flask', Icon: 'flask' },
  { key: 'rocket', label: 'Rocket', Icon: 'rocket' },
  { key: 'code', label: 'Code', Icon: 'code' },
  { key: 'server', label: 'Server', Icon: 'server' },
  { key: 'branch', label: 'Branch', Icon: 'git-branch' },
  { key: 'search', label: 'Search', Icon: 'search' },
  { key: 'settings', label: 'Settings', Icon: 'settings-3' },
  { key: 'brain', label: 'Brain', Icon: 'brain-ai-3' },
  { key: 'stack', label: 'Stack', Icon: 'stack' },
  { key: 'robot', label: 'Robot', Icon: 'robot-2' },
  { key: 'command', label: 'Command', Icon: 'command' },
  { key: 'file', label: 'File', Icon: 'file-text' },
];

const ICONS = new Map<string, IconName>(PROJECT_ACTION_ICONS.map(({ key, Icon }) => [key, Icon]));

/** `scan-2` marks Auto-discover, which is no action of the project's own. */
export const projectActionIcon = (key: string | null | undefined): IconName =>
  (key === 'scan-2' ? key : ICONS.get(key ?? '') ?? 'play');

export const PROJECT_ACTIONS_UPDATED_EVENT = 'pichamber:project-actions-updated';
