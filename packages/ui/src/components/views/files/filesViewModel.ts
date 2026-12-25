import { isFilePathWithinDirectory, normalizeFilePath } from '@/lib/path-utils';
import { errorMessage } from '@/lib/errorMessage';

export type FileNode = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  relativePath?: string;
  size?: number;
};

export const getFileName = (path: string): string =>
  normalizeFilePath(path).split('/').filter(Boolean).at(-1) ?? '/';

export const joinPath = (folder: string, name: string): string =>
  normalizeFilePath(folder.endsWith('/') ? `${folder}${name}` : `${folder}/${name}`);

export const getParentFolder = (path: string): string => {
  const normalized = normalizeFilePath(path);
  const parent = normalized.slice(0, normalized.lastIndexOf('/'));
  // The root of a disk keeps its slash.
  return parent === '' || /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent;
};

/** The folder above this one, or null at the project's own folder. */
export const getParentWithin = (folder: string, root: string): string | null => {
  const parent = getParentFolder(folder);
  return parent !== normalizeFilePath(folder) && isFilePathWithinDirectory(parent, root) ? parent : null;
};

/** A path as shown: relative to the project, or whole when it is somewhere else. */
export const getDisplayPath = (root: string, path: string): string => {
  const normalized = normalizeFilePath(path);
  if (!isFilePathWithinDirectory(normalized, root)) return normalized;
  return normalized.slice(normalizeFilePath(root).length).replace(/^\//, '');
};

/** The folders between the project and a file, outermost first. */
export const getAncestorPaths = (path: string, root: string): string[] => {
  if (!isFilePathWithinDirectory(path, root)) return [];
  const folders = getDisplayPath(root, path).split('/').slice(0, -1);
  return folders.map((_, depth) => joinPath(root, folders.slice(0, depth + 1).join('/')));
};

/** Git's own folder is never project content, so it is hidden even when ignored files show. */
export const isListed = (path: string, showIgnored: boolean): boolean => {
  const parts = normalizeFilePath(path).split('/');
  return !parts.includes('.git') && (showIgnored || !parts.includes('node_modules'));
};

/** What to list, folders first. */
export const listNodes = (nodes: FileNode[], showIgnored: boolean): FileNode[] => nodes
  .filter((node) => isListed(node.relativePath ?? node.name, showIgnored))
  .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));

const says = (error: unknown, ...phrases: string[]): boolean => {
  const message = errorMessage(error).toLowerCase();
  return phrases.some((phrase) => message.includes(phrase));
};
/** There is no file at the path: nothing, or a folder. */
export const isNoFileError = (error: unknown): boolean => says(
  error, 'file not found', 'enoent', 'no such file', 'does not exist', 'is a directory', 'eisdir', 'is not a file',
);

export type FileLineEnding = '\n' | '\r\n';

export const detectFileLineEnding = (content: string): FileLineEnding => {
  const crlf = content.match(/\r\n/g)?.length ?? 0;
  const lf = (content.match(/\n/g)?.length ?? 0) - crlf;
  return crlf > lf ? '\r\n' : '\n';
};

export const normalizeEditorLineEndings = (content: string): string => content.replace(/\r\n?/g, '\n');

export const serializeEditorContent = (content: string, lineEnding: FileLineEnding): string => {
  const normalized = normalizeEditorLineEndings(content);
  return lineEnding === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized;
};
