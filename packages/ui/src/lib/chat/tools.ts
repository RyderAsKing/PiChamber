import type { IconName } from '@/components/icon/icons';
import type { ToolPart } from '@/lib/chat/types';
import { isRecord } from '@/lib/isRecord';
import { getRelativeFilePath } from '@/lib/path-utils';
import { describeSubagentCall } from './subagentCall';

interface ToolLook {
  title: string;
  icon: IconName;
  /** What Pi is doing while the tool runs, for the status line. */
  doing: string;
}

/** Pi's own tools. An extension's tool goes by its name. */
const PI_TOOLS = new Map<string, ToolLook>(Object.entries({
  read: { title: 'Read file', icon: 'file-text', doing: 'reading files' },
  write: { title: 'Write file', icon: 'file-edit', doing: 'editing files' },
  edit: { title: 'Edit file', icon: 'pencil', doing: 'editing files' },
  bash: { title: 'Shell command', icon: 'terminal-box', doing: 'executing commands' },
  powershell: { title: 'PowerShell command', icon: 'terminal-box', doing: 'executing commands' },
  grep: { title: 'Search files', icon: 'menu-search', doing: 'searching code' },
  find: { title: 'Find files', icon: 'file-search', doing: 'searching files' },
  ls: { title: 'List directory', icon: 'folder-6', doing: 'listing files' },
  subagent: { title: 'Subagent', icon: 'tools', doing: 'delegating work' },
}));

/** Drops the namespace and call number some models put on a tool's name. */
export const normalizeToolName = (name: unknown): string => (
  typeof name === 'string' ? name.trim().toLowerCase().replace(/:\d+$/, '').split('.').filter(Boolean).pop() ?? '' : ''
);

export const describeTool = (name: string): ToolLook => {
  const known = PI_TOOLS.get(name);
  if (known) return known;
  const words = name.trim().replace(/[\s_-]+/g, ' ');
  return { title: words.replace(/^./, (char) => char.toUpperCase()), icon: 'tools', doing: `using ${words}` };
};

export const isShellTool = (name: string): boolean => name === 'bash' || name === 'powershell';

/** The tools that change the one file their `path` names. */
export const isFileEditTool = (name: string): boolean => name === 'edit' || name === 'write';

export const getToolInput = (part: ToolPart): Record<string, unknown> => (
  isRecord(part.state?.input) ? part.state.input : {}
);

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export const getToolPath = (part: ToolPart): string => text(getToolInput(part).path);

/** The skill a `read` call loaded, when the file it read is a skill's. */
export const getToolSkillName = (part: ToolPart): string => {
  const pichamber = part.state?.metadata?.pichamber;
  const skill = isRecord(pichamber) ? pichamber.skill : undefined;
  return normalizeToolName(part.tool) === 'read' && isRecord(skill) ? text(skill.name) : '';
};

/** The change an edit reports: a unified patch, or the plain text older Pi versions wrote. */
export const getToolPatch = (part: ToolPart): string => {
  const { patch, diff } = part.state?.metadata ?? {};
  return [patch, diff].find((value): value is string => Boolean(text(value))) ?? '';
};

/** What sets this call apart from others of the same tool, on one line. */
export const describeToolCall = (part: ToolPart, directory: string): { path?: string; text?: string } => {
  const name = normalizeToolName(part.tool);
  const input = getToolInput(part);
  if (isFileEditTool(name) || name === 'read' || name === 'ls') {
    const path = getRelativeFilePath(getToolPath(part), directory);
    return path ? { path } : {};
  }
  if (isShellTool(name)) return { text: text(input.command).split('\n', 1)[0]!.slice(0, 100) };
  if (name === 'grep' || name === 'find') return { text: text(input.pattern) };
  return { text: (name === 'subagent' && describeSubagentCall(input)) || text(input.description) };
};

export const countPatchLines = (patch: string): { added: number; removed: number } => {
  let added = 0;
  let removed = 0;
  const lines = patch.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    // A file's two header lines. Alone, `--- ` is a removed line that starts with `-- `.
    if (line.startsWith('--- ') && lines[index + 1]?.startsWith('+++ ')) index += 1;
    else if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
};

/** The lines an edit added and removed, also when its patch is left out until opened. */
export const getEditedLines = (part: ToolPart): { added: number; removed: number } => (
  part.state?.patchLines ?? countPatchLines(getToolPatch(part))
);

/** The new file's line number of the first change, or of its place when lines only went away. */
export const getFirstChangedLine = (patch: string): number | undefined => {
  let line: number | undefined;
  let hunkStart: number | undefined;
  for (const row of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row);
    if (hunk) {
      line = Math.max(1, Number(hunk[1]));
      hunkStart ??= line;
    } else if (line !== undefined && row.startsWith('+')) {
      return line;
    } else if (line !== undefined && row.startsWith(' ')) {
      line += 1;
    }
  }
  return hunkStart;
};

/** A written file as a patch that adds every line. */
export const buildNewFilePatch = (path: string, content: string): string => {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  return [
    '--- /dev/null',
    `+++ b/${path.replace(/^\//, '') || 'new-file'}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join('\n');
};

/** An extension tool's input, one named value per line. */
export const formatToolInput = (input: Record<string, unknown>): string => {
  if (typeof input.content === 'string') return input.content;
  return Object.entries(input).flatMap(([key, value]) => {
    if (value === undefined || value === null || value === '') return [];
    const label = key.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').toLowerCase().replace(/^./, (char) => char.toUpperCase());
    const shown = typeof value === 'object' ? JSON.stringify(value, null, 2)
      : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
    return [`${label}: ${shown}`];
  }).join('\n');
};

/** An object or array, or undefined for any other output. */
export const parseJsonOutput = (output: string): object | undefined => {
  if (!/^\s*(?:\{[^]*\}|\[[^]*\])\s*$/.test(output)) return undefined;
  try {
    return JSON.parse(output) as object;
  } catch {
    return undefined;
  }
};
