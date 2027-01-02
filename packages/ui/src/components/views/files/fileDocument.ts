import { toast } from '@/components/ui';
import type { ExtraFolderAccess, FilesAPI } from '@/lib/api/types';
import { isFileRevisionConflict } from '@/lib/api/files-errors';
import { isBinaryFile, isImageFile, isPdfFile, isSvgFile, looksLikeBinaryText } from '@/lib/fileTypes';
import { ensureOutsideFileGrant, getOutsideFileGrant } from '@/lib/outsideFileGrants';
import { isFilePathWithinDirectory, normalizeFilePath } from '@/lib/path-utils';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { sessionEvents } from '@/lib/sessionEvents';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { useUIStore } from '@/stores/useUIStore';
import {
  detectFileLineEnding,
  getDisplayPath,
  getFileName,
  isNoFileError,
  normalizeEditorLineEndings,
  serializeEditorContent,
  type FileLineEnding,
} from './filesViewModel';
import { errorMessage } from '@/lib/errorMessage';

type FileKind = 'text' | 'svg' | 'image' | 'pdf' | 'binary';

export type FileState = {
  status: 'loading' | 'ready' | 'failed';
  error: string | null;
  kind: FileKind;
  /** Goes up with each version on disk, so a page or a picture is loaded again. */
  version: number;
  /** What is on disk, as far as known, and what the user made of it. Both with plain line ends. */
  content: string;
  draft: string;
  saving: boolean;
  /** The last save of this draft did not go through, so it is not tried again until it changes. */
  refused: boolean;
  /** The file changed on disk under the draft. `onDisk` is null when that version could not be read. */
  conflict: { deleted: boolean; onDisk: string | null } | null;
  /** The file is outside the project, in an extra folder of its sandbox. */
  extraFolder: ExtraFolderAccess | null;
  /** The server would refuse to save it. */
  readOnly: boolean;
};

const kindFromName = (path: string): FileKind => {
  if (isSvgFile(path)) return 'svg';
  if (isImageFile(path)) return 'image';
  if (isPdfFile(path)) return 'pdf';
  return isBinaryFile(path) ? 'binary' : 'text';
};

/** Files that are open, and files left with edits that are not on disk yet. */
const documents = new Map<string, FileDocument>();

/**
 * One file of one server: what is on disk, the user's edits, and saving them.
 * It outlives the editor showing it while it holds edits, so leaving a file
 * never loses them.
 */
export class FileDocument {
  private state: FileState;
  private listeners = new Set<() => void>();
  private revision: string | null | undefined;
  private lineEnding: FileLineEnding = '\n';
  private shown = false;
  private load = 0;
  private running: Promise<unknown> | null = null;

  constructor(
    private readonly key: string,
    private readonly runtimeKey: string,
    readonly root: string,
    readonly path: string,
    private files: FilesAPI,
  ) {
    this.state = {
      status: 'loading', error: null, kind: kindFromName(path), version: 0, content: '', draft: '', saving: false, refused: false, conflict: null, extraFolder: null, readOnly: false,
    };
  }

  static of(files: FilesAPI, root: string, path: string): FileDocument {
    const runtimeKey = useFilesViewTabsStore.getState().activeRuntimeKey;
    const key = JSON.stringify([runtimeKey, root, path]);
    const known = documents.get(key);
    if (!known) return new FileDocument(key, runtimeKey, root, path, files);
    known.files = files;
    return known;
  }

  getState = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private set(change: Partial<FileState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  get dirty() { return this.state.draft !== this.state.content; }
  /** Requests go to the server in use, so a file of another one must not send any. */
  private get reachable() { return getRuntimeKey() === this.runtimeKey; }
  private get outsideWorkspaceSession() {
    return useFilesViewTabsStore.getState().outsideWorkspaceByRoot[normalizeFilePath(this.root)] === true;
  }
  /** A file outside the project opens with the desktop app's grant; without one the server decides. */
  get readOptions() {
    const outsideFileGrant = isFilePathWithinDirectory(this.path, this.root) ? undefined : getOutsideFileGrant(this.path);
    return { directory: this.root, ...(outsideFileGrant ? { allowOutsideWorkspace: true, outsideFileGrant } : {}) };
  }

  /** Fresh options for an operation, with the session scope checked again after a grant request. */
  private async operationOptions() {
    const session = this.outsideWorkspaceSession;
    if (session && !isFilePathWithinDirectory(this.path, this.root)) {
      await ensureOutsideFileGrant(this.path);
    }
    if (!this.reachable || this.outsideWorkspaceSession !== session) return undefined;
    return this.readOptions;
  }

  /** What may be done with the file, by the server's answer to a request made with `options`. */
  private accessFrom(extraFolder: ExtraFolderAccess | null = null) {
    const outside = !isFilePathWithinDirectory(this.path, this.root);
    const readOnly = extraFolder === 'read' || (outside && extraFolder !== 'readWrite' && !this.outsideWorkspaceSession);
    return { extraFolder, readOnly };
  }

  refreshAccess() {
    this.set(this.accessFrom(this.state.extraFolder));
  }

  /** An editor shows the file until the returned function is called. */
  open = () => {
    this.shown = true;
    documents.set(this.key, this);
    if (this.state.status !== 'ready') void this.reload();
    return this.leave;
  };

  private leave = () => {
    this.shown = false;
    if (this.dirty && !this.state.refused && useUIStore.getState().autoSaveEnabled) void this.save();
    else this.release();
  };

  release() {
    if (this.shown) return;
    if (!this.dirty) documents.delete(this.key);
    else if (!useFilesViewTabsStore.getState().byRoot[this.root]?.openPaths.includes(this.path)) {
      toast.info(`Your edits to ${getFileName(this.path)} are not saved. Open it again to go on with them.`);
    }
  }

  /** Reads the file again. What was shown stays until the new version is here. */
  async reload() {
    const load = ++this.load;
    const kind = kindFromName(this.path);
    if (this.state.status === 'failed') this.set({ status: 'loading', error: null });
    try {
      if (!this.reachable) return;
      const options = await this.operationOptions();
      if (!options) return;
      if (kind !== 'text' && kind !== 'svg') return this.set({ status: 'ready', version: load });
      const { content: raw, revision, extraFolder } = await this.files.readFile(this.path, options);
      if (load !== this.load) return;
      if (this.dirty) {
        this.set({ status: 'ready', version: load, refused: false, ...this.accessFrom(extraFolder) });
        return;
      }
      if (looksLikeBinaryText(raw)) return this.set({ status: 'ready', kind: 'binary', content: '', draft: '' });
      const content = normalizeEditorLineEndings(raw);
      this.revision = revision;
      this.lineEnding = detectFileLineEnding(raw);
      this.set({ status: 'ready', kind, version: load, content, draft: content, refused: false, ...this.accessFrom(extraFolder) });
    } catch (error) {
      if (load !== this.load || !this.reachable) return;
      if (isNoFileError(error)) {
        toast.info(`${getFileName(this.path)} is no longer there`);
        useUIStore.getState().closeFiles(this.root, this.path);
      } else this.set({ status: 'failed', error: errorMessage(error, 'Failed to read file') });
    }
  }

  /** Follows a change made by another program. Edits are never replaced: saving them asks. */
  async check() {
    const { status, kind } = this.state;
    // Pictures and PDFs are not read here, so the first look only notes which version is shown.
    const isAsset = kind === 'image' || kind === 'pdf';
    if (status !== 'ready' || (this.revision === undefined && !isAsset) || this.dirty || this.running || !this.reachable) return;
    const known = this.revision;
    const options = await this.operationOptions();
    if (!options) return;
    const now = await this.files.statFile(this.path, { ...options, knownRevision: known }).catch(() => null);
    if (!now?.revision || this.revision !== known || this.dirty) return;
    // A changed sandbox setting does not touch the file.
    const access = this.accessFrom(now.extraFolder);
    if (access.extraFolder !== this.state.extraFolder || access.readOnly !== this.state.readOnly) this.set(access);
    if (now.revision === known) return;
    if (isAsset) this.revision = now.revision;
    if (known !== undefined) await this.reload();
  }

  edit(draft: string) {
    if (draft !== this.state.draft) this.set({ draft, refused: false });
  }

  /** Drops the edits, for the version on disk. */
  async discard() {
    const deleted = this.state.conflict?.deleted;
    this.set({ draft: this.state.content, conflict: null, refused: false });
    if (deleted) useUIStore.getState().closeFiles(this.root, this.path);
    else if (this.shown) await this.reload();
  }

  closeConflict() { this.set({ conflict: null }); }

  async save(options: { overwrite?: boolean } = {}): Promise<void> {
    while (this.running) await this.running;
    if (!this.reachable || this.state.readOnly || this.state.status !== 'ready') return;
    if (this.dirty || options.overwrite) {
      this.running = this.write(options.overwrite === true).finally(() => { this.running = null; });
      await this.running;
    }
    if (!this.dirty) this.release();
  }

  async download(intent?: 'share') {
    const options = await this.operationOptions();
    if (!options) throw new Error('File access changed');
    await this.files.downloadFile(this.path, { ...options, ...(intent ? { intent } : {}) });
  }

  private async write(overwrite: boolean) {
    const draft = this.state.draft;
    this.set({ saving: true });
    try {
      const options = await this.operationOptions();
      if (!options) {
        this.set({ saving: false });
        return;
      }
      const result = await this.files.writeFile(this.path, serializeEditorContent(draft, this.lineEnding), {
        ...options,
        ...(this.revision === undefined ? {} : { expectedRevision: this.revision }),
        ...(overwrite ? { overwrite } : {}),
      });
      if (!result.success) throw new Error('Failed to write file');
      this.revision = result.revision;
      this.set({ saving: false, version: ++this.load, content: draft, conflict: null });
      if (this.reachable) sessionEvents.requestGitRefresh({ directory: this.root, paths: [getDisplayPath(this.root, this.path)] });
    } catch (error) {
      if (!isFileRevisionConflict(error)) {
        this.set({ saving: false, refused: true });
        toast.error(errorMessage(error, 'Failed to write file'));
        return;
      }
      const onDisk = await this.files.readFile(this.path, this.readOptions).catch(() => null);
      this.set({ saving: false, refused: true, conflict: { deleted: !error.exists, onDisk: onDisk?.content ?? null } });
      if (!this.shown) toast.error(`${getFileName(this.path)} changed on disk, so your edits were not saved. Open it to choose a version.`);
    }
  }
}

export const refreshDocuments = (root?: string): void => {
  for (const document of documents.values()) {
    if (root && normalizeFilePath(document.root) !== normalizeFilePath(root)) continue;
    document.refreshAccess();
    void document.reload();
  }
};

const documentsIn = (root: string, path: string) => [...documents.values()].filter((document) => (
  document.root === root && document.dirty && isFilePathWithinDirectory(document.path, path)
));
/** The unsaved file at or under a path, if there is one. */
export const findUnsavedFile = (root: string, path: string): string | undefined => documentsIn(root, path)[0]?.path;
/** Forgets edits to files that were deleted on purpose. */
export const discardEdits = (root: string, path: string): void => {
  for (const document of documentsIn(root, path)) {
    document.edit(document.getState().content);
    document.release();
  }
};
