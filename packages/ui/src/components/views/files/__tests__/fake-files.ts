import { FileRevisionConflictError, FilesystemError } from '@/lib/api/files-errors';
import type { ExtraFolderAccess, FilesAPI } from '@/lib/api/types';

/** The files of one server, kept in memory. A path ending in a slash is an empty folder. */
export class FakeFiles implements FilesAPI {
  private entries = new Map<string, { content: string; version: number }>();
  private held: Promise<void> | undefined;
  /** What to answer with instead, by method. */
  failing: Partial<Record<keyof FilesAPI, string>> = {};
  /** What the project may do in folders outside it that it was given, by their path. */
  extraFolders: Record<string, ExtraFolderAccess> = {};
  /** Every request, as `method path`. */
  asked: string[] = [];

  constructor(files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) this.put(path, content);
  }

  /** Changes a file as another program would. */
  put(path: string, content: string) {
    const version = (this.entries.get(path)?.version ?? 0) + 1;
    this.entries.set(path, { content, version });
    return { success: true, path, revision: `${path}@${version}` };
  }
  remove(path: string) {
    for (const key of [...this.entries.keys()]) if (key === path || key.startsWith(`${path}/`)) this.entries.delete(key);
  }
  names() { return this.entries.keys(); }
  content(path: string) { return this.entries.get(path)?.content; }
  /** Answers wait until the returned function is called. */
  hold() {
    let release!: () => void;
    this.held = new Promise((resolve) => { release = resolve; });
    return () => { this.held = undefined; release(); };
  }

  private async answer(method: keyof FilesAPI, path: string) {
    this.asked.push(`${method} ${path}`);
    await this.held;
    const failure = this.failing[method];
    if (failure) throw new Error(failure);
  }
  private extraFolder(path: string) {
    return Object.entries(this.extraFolders).find(([folder]) => path.startsWith(`${folder}/`))?.[1];
  }
  private isFolder(path: string) { return [...this.entries.keys()].some((key) => key.startsWith(`${path}/`)); }
  private read(path: string) {
    const entry = this.entries.get(path);
    if (entry) return entry;
    if (this.isFolder(path)) throw new Error('Specified path is not a file');
    throw new FilesystemError('File not found', { reason: 'not-found' });
  }

  listDirectory = async (path: string) => {
    const directory = path.replace(/(?!^)\/$/, '');
    await this.answer('listDirectory', directory);
    if (!this.isFolder(directory)) throw new FilesystemError('Directory not found', { reason: 'not-found' });
    const inside = [...this.entries.keys()].filter((key) => key.startsWith(`${directory}/`)).map((key) => key.slice(directory.length + 1));
    const names = [...new Set(inside.map((key) => key.split('/')[0]))].filter(Boolean);
    return {
      directory,
      entries: names.map((name) => {
        const path = `${directory}/${name}`;
        return { name, path, isDirectory: !this.entries.has(path), size: this.entries.get(path)?.content.length };
      }),
    };
  };
  search = async ({ query }: { query: string }) => {
    await this.answer('search', query);
    return [...this.entries.keys()].filter((path) => path.includes(query)).map((path) => ({ path }));
  };
  statFile = async (path: string, _options?: Parameters<FilesAPI['statFile']>[1]) => {
    void _options;
    await this.answer('statFile', path);
    const { content, version } = this.read(path);
    return { path, isFile: true, size: content.length, mtimeMs: version, revision: `${path}@${version}`, extraFolder: this.extraFolder(path) };
  };
  readFile = async (path: string, options: { optional?: boolean } = {}) => {
    await this.answer('readFile', path);
    if (options.optional && !this.entries.has(path)) return { path, content: '', revision: null, exists: false };
    const { content, version } = this.read(path);
    return { path, content, revision: `${path}@${version}`, exists: true, extraFolder: this.extraFolder(path) };
  };
  writeFile = async (path: string, content: string, options: Parameters<FilesAPI['writeFile']>[2] = {}) => {
    await this.answer('writeFile', path);
    const entry = this.entries.get(path);
    const current = entry ? `${path}@${entry.version}` : null;
    if (!options.overwrite && options.expectedRevision !== undefined && options.expectedRevision !== current) {
      throw new FileRevisionConflictError('File has changed on disk', { currentRevision: current });
    }
    return this.put(path, content);
  };
  createDirectory = async (path: string) => {
    await this.answer('createDirectory', path);
    return this.put(`${path}/`, '');
  };
  delete = async (path: string) => {
    await this.answer('delete', path);
    this.remove(path);
    return { success: true };
  };
  rename = async (from: string, to: string) => {
    await this.answer('rename', from);
    for (const [key, entry] of [...this.entries]) {
      if (key !== from && !key.startsWith(`${from}/`)) continue;
      this.entries.delete(key);
      this.entries.set(to + key.slice(from.length), entry);
    }
    return { success: true, path: to };
  };
  revealPath = async (path: string) => {
    await this.answer('revealPath', path);
    return { success: true };
  };
  downloadFile = async (path: string, _options?: Parameters<FilesAPI['downloadFile']>[1]) => {
    void _options;
    await this.answer('downloadFile', path);
  };
}
