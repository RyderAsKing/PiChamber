import type { GitStatusFile } from './gitStatusPredicates';

type ChangesTreeRow = { depth: number } & (
  | { kind: 'file'; file: GitStatusFile }
  | { kind: 'folder'; path: string; name: string; files: GitStatusFile[]; isOpen: boolean }
);

/** The files as rows of a folder tree, folders first, with only what is in open folders. */
export const changesTreeRows = (
  files: GitStatusFile[],
  isOpen: (folder: string) => boolean,
  parent = '',
  depth = 0,
): ChangesTreeRow[] => {
  const folders = new Map<string, GitStatusFile[]>();
  const here: GitStatusFile[] = [];
  for (const file of files) {
    const slash = file.path.indexOf('/', parent.length);
    if (slash === -1 || slash === file.path.length - 1) here.push(file);
    else {
      const folder = file.path.slice(0, slash);
      if (!folders.has(folder)) folders.set(folder, []);
      folders.get(folder)!.push(file);
    }
  }
  return [
    ...[...folders].sort(([a], [b]) => a.localeCompare(b)).flatMap(([path, inside]): ChangesTreeRow[] => [
      { kind: 'folder', depth, path, name: path.slice(parent.length), files: inside, isOpen: isOpen(path) },
      ...(isOpen(path) ? changesTreeRows(inside, isOpen, `${path}/`, depth + 1) : []),
    ]),
    ...here.map((file): ChangesTreeRow => ({ kind: 'file', depth, file })),
  ];
};
