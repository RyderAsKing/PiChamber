import type { DirectoryListResult, ExtraFolderAccess, FilesAPI } from '@pichamber/ui/lib/api/types';
import {
  FileRevisionConflictError,
  FilesystemError,
  parseFilesystemErrorReason,
} from '@pichamber/ui/lib/api/files-errors';
import { saveOrShareFile } from '@pichamber/ui/lib/nativeFileSave';
import { runtimeFetch } from '@pichamber/ui/lib/runtime-fetch';

type ServerFailure = { error?: string; reason?: unknown; currentRevision?: unknown; exists?: unknown; path?: unknown };
type ServerEntry = { name?: unknown; path?: unknown; isDirectory?: boolean };
type ServerFile = { success?: boolean; path?: unknown; isFile?: boolean; size?: unknown; mtimeMs?: unknown; revision?: unknown; exists?: boolean; extraFolder?: unknown };

const normalizePath = (path: string): string => path.replace(/\\/g, '/');
const pathOr = (path: unknown, fallback: string): string => (typeof path === 'string' ? normalizePath(path) : fallback);

const extraFolderAccess = (value: unknown): { extraFolder?: ExtraFolderAccess } => (
  value === 'read' || value === 'readWrite' ? { extraFolder: value } : {}
);

const readFailure = async (response: Response): Promise<ServerFailure> =>
  response.json().catch(() => ({ error: response.statusText }));

const requireOk = async (response: Response, fallback: string): Promise<Response> => {
  if (!response.ok) throw new Error((await readFailure(response)).error || fallback);
  return response;
};

/** The server's answer; the file itself is fine when only the body cannot be read. */
const readAnswer = (response: Response): Promise<ServerFile> => response.json().catch(() => ({}));

const toDirectoryListResult = (
  fallbackDirectory: string,
  payload: { directory?: string; path?: string; entries?: ServerEntry[] } | null,
): DirectoryListResult => {
  if (!payload || !Array.isArray(payload.entries)) {
    throw new FilesystemError('Directory listing returned an invalid response', { reason: 'invalid-response' });
  }
  return {
    directory: normalizePath(payload.directory || payload.path || fallbackDirectory),
    entries: payload.entries.flatMap((entry) => (typeof entry?.name === 'string' && typeof entry.path === 'string'
      ? [{ name: entry.name, path: normalizePath(entry.path), isDirectory: Boolean(entry.isDirectory) }]
      : [])),
  };
};

export const createWebFilesAPI = (getDirectory: () => string | undefined): FilesAPI => {
  const directoryHeaders = (override?: string): Record<string, string> | undefined => {
    const directory = override || getDirectory();
    return directory ? { 'x-pichamber-directory': directory } : undefined;
  };
  const post = (path: string, body: unknown, directory?: string): Promise<Response> => runtimeFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...directoryHeaders(directory) },
    body: JSON.stringify(body),
  });

  return {
    async listDirectory(path, options) {
      const target = normalizePath(path);
      const response = await runtimeFetch('/api/fs/list', {
        query: { path: target || undefined, respectGitignore: options?.respectGitignore ? 'true' : undefined },
        headers: directoryHeaders(),
      });
      if (!response.ok) {
        const failure = await readFailure(response);
        throw new FilesystemError(failure.error || 'Failed to list directory', {
          reason: parseFilesystemErrorReason(failure.reason),
          status: response.status,
        });
      }
      return toDirectoryListResult(target, await response.json());
    },

    async search({ directory: rawDirectory, query, maxResults }) {
      const directory = normalizePath(rawDirectory);
      const response = await requireOk(await runtimeFetch('/api/find/file', {
        query: { directory: directory || undefined, query, dirs: 'false', type: 'file', limit: maxResults },
        headers: directoryHeaders(),
      }), 'Failed to search files');
      const files: unknown = await response.json();
      return Array.isArray(files) ? files.map((path: string) => ({ path: normalizePath(`${directory}/${path}`) })) : [];
    },

    async createDirectory(path) {
      const target = normalizePath(path);
      const response = await requireOk(await post('/api/fs/mkdir', { path: target }), 'Failed to create directory');
      const answer: ServerFile | null = await response.json();
      return { success: Boolean(answer?.success), path: pathOr(answer?.path, target) };
    },

    async statFile(path, options) {
      const target = normalizePath(path);
      const response = await requireOk(await runtimeFetch('/api/fs/stat', {
        query: {
          path: target,
          allowOutsideWorkspace: options?.allowOutsideWorkspace ? 'true' : undefined,
          outsideFileGrant: options?.outsideFileGrant || undefined,
          // The server skips reading and hashing when the metadata is unchanged.
          knownRevision: options?.knownRevision || undefined,
        },
        headers: directoryHeaders(options?.directory),
      }), 'Failed to stat file');
      const answer = await readAnswer(response);
      const exists = answer.exists !== false;
      return {
        path: pathOr(answer.path, target),
        isFile: Boolean(answer.isFile),
        size: typeof answer.size === 'number' ? answer.size : 0,
        mtimeMs: typeof answer.mtimeMs === 'number' ? answer.mtimeMs : undefined,
        revision: typeof answer.revision === 'string' ? answer.revision : (exists ? undefined : null),
        exists,
        ...extraFolderAccess(answer.extraFolder),
      };
    },

    async readFile(path, options) {
      const target = normalizePath(path);
      const response = await requireOk(await runtimeFetch('/api/fs/read', {
        query: {
          path: target,
          allowOutsideWorkspace: options?.allowOutsideWorkspace ? 'true' : undefined,
          outsideFileGrant: options?.outsideFileGrant || undefined,
          optional: options?.optional ? 'true' : undefined,
        },
        cache: options?.optional ? 'no-store' : 'default',
        headers: directoryHeaders(options?.directory),
      }), 'Failed to read file');
      const content = await response.text();
      const exists = response.headers.get('x-pichamber-file-exists') !== 'false';
      // Missing optional reads are `null`; a server without the header leaves
      // `undefined`, which must not be used for guarded saves.
      const revision = response.headers.get('x-pichamber-file-revision') || (exists ? undefined : null);
      return { content, path: target, revision, exists, ...extraFolderAccess(response.headers.get('x-pichamber-extra-folder')) };
    },

    async writeFile(path, content, options) {
      const target = normalizePath(path);
      const response = await post('/api/fs/write', {
        path: target,
        content,
        ...(options?.allowOutsideWorkspace ? { allowOutsideWorkspace: true, outsideFileGrant: options.outsideFileGrant } : {}),
        ...(options && 'expectedRevision' in options ? { expectedRevision: options.expectedRevision ?? null } : {}),
        ...(options?.overwrite === true ? { overwrite: true } : {}),
      }, options?.directory);
      if (!response.ok) {
        const failure = await readFailure(response);
        if (response.status === 409 && failure.reason === 'file-revision-conflict') {
          throw new FileRevisionConflictError(failure.error || 'File has changed on disk', {
            currentRevision: typeof failure.currentRevision === 'string' ? failure.currentRevision : null,
            exists: typeof failure.exists === 'boolean' ? failure.exists : undefined,
          });
        }
        throw new Error(failure.error || 'Failed to write file');
      }
      const answer = await readAnswer(response);
      return {
        success: Boolean(answer.success),
        path: pathOr(answer.path, target),
        revision: typeof answer.revision === 'string' ? answer.revision : undefined,
      };
    },

    async delete(path) {
      const response = await requireOk(await post('/api/fs/delete', { path: normalizePath(path) }), 'Failed to delete file');
      return { success: Boolean((await readAnswer(response)).success) };
    },

    async rename(oldPath, newPath) {
      const response = await requireOk(await post('/api/fs/rename', { oldPath, newPath }), 'Failed to rename file');
      const answer = await readAnswer(response);
      return { success: Boolean(answer.success), path: pathOr(answer.path, newPath) };
    },

    async revealPath(path) {
      const response = await requireOk(await post('/api/fs/reveal', { path: normalizePath(path) }), 'Failed to reveal path');
      return { success: Boolean((await readAnswer(response)).success) };
    },

    async downloadFile(path, options) {
      const target = normalizePath(path);
      const response = await runtimeFetch('/api/fs/raw', {
        query: {
          path: target,
          download: true,
          allowOutsideWorkspace: options?.allowOutsideWorkspace ? 'true' : undefined,
          outsideFileGrant: options?.outsideFileGrant || undefined,
        },
        headers: directoryHeaders(options?.directory),
      });
      if (!response.ok) throw new Error(`Download failed (${response.status})`);
      const blob = await response.blob();
      // The Android app's WebView ignores anchor downloads; the helper saves to
      // Downloads on Android, shares on iOS, and uses an anchor elsewhere.
      await saveOrShareFile({
        filename: target.split('/').pop() || 'file',
        mimeType: blob.type || undefined,
        data: blob,
        intent: options?.intent ?? 'save',
      });
    },
  };
};
