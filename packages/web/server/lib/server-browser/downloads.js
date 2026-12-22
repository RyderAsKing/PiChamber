import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_DOWNLOADS = 50;
// Progress goes to viewers at most this often per download; state changes go at once.
const PROGRESS_INTERVAL_MS = 250;
// Chrome's progress for downloads Playwright has not reported yet.
const MAX_UNPAIRED = 50;
const MAX_NAME_ATTEMPTS = 1000;

export const safeFileName = (value) => {
  const base = path.basename(String(value || '')).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim();
  if (!base || base === '.' || base === '..') return 'file';
  return base.slice(0, 200);
};

/** `name (1).ext`, `name (2).ext`, ... for a name that is taken. */
const numberedName = (filename, n) => {
  if (n === 0) return filename;
  const ext = path.extname(filename);
  return `${filename.slice(0, filename.length - ext.length)} (${n})${ext}`;
};

/**
 * Files pages download. Each is saved under its own name in a folder of a
 * per-run directory in the system temp directory (owner-only), and offered
 * to the viewers of the tab it came from. The newest 50 are kept. Downloads
 * are indexed in memory only, and the temp directory is deleted on
 * `dispose()`, so files from an earlier run are never served.
 *
 * Progress comes from Chrome (`Page.downloadWillBegin` and
 * `Page.downloadProgress`, passed to `progress()`); the file comes from
 * Playwright (`add()`). The two are paired by tab and address, in order.
 *
 * `broadcast(tabKey, message)` sends a message to a tab's viewers.
 * `serverDownloadsDir()` is where Save to server copies files.
 */
export const createDownloadStore = ({
  broadcast,
  tmpRoot,
  serverDownloadsDir,
  log = () => {},
}) => {
  const downloads = new Map();
  // Chrome downloads not yet paired with an entry, by Chrome's guid.
  const unpaired = new Map();
  // Save to server in progress, by download id, shared by overlapping calls.
  const savingToServer = new Map();
  let dirPromise = null;
  let disposed = false;

  const ensureDir = () => {
    dirPromise ??= fs.promises.mkdtemp(path.join(tmpRoot, 'pichamber-downloads-')).catch((error) => {
      dirPromise = null;
      throw error;
    });
    return dirPromise;
  };

  const message = (entry) => ({
    type: 'download',
    id: entry.id,
    filename: entry.filename,
    url: entry.url,
    state: entry.state,
    receivedBytes: entry.receivedBytes,
    totalBytes: entry.totalBytes,
    path: entry.state === 'completed' ? entry.path : null,
    savedPath: entry.savedPath,
    startedAt: entry.startedAt,
  });

  const send = (entry) => {
    clearTimeout(entry.progressTimer);
    entry.progressTimer = null;
    entry.sentAt = Date.now();
    broadcast(entry.tabKey, message(entry));
  };

  // In-progress updates are paced; the last one is never dropped.
  const sendProgress = (entry) => {
    if (entry.progressTimer) return;
    const wait = PROGRESS_INTERVAL_MS - (Date.now() - entry.sentAt);
    if (wait <= 0) return send(entry);
    entry.progressTimer = setTimeout(send, wait, entry);
    entry.progressTimer.unref?.();
  };

  const removeFiles = (entry) => {
    if (!entry.folder) return;
    void fs.promises.rm(entry.folder, { recursive: true, force: true }).catch(() => {});
  };

  const evict = () => {
    if (downloads.size <= MAX_DOWNLOADS) return;
    const [oldest] = downloads.values();
    downloads.delete(oldest.id);
    clearTimeout(oldest.progressTimer);
    // Its viewers drop the row: nothing can be saved from it any more.
    broadcast(oldest.tabKey, { type: 'download-removed', id: oldest.id });
    void oldest.download?.cancel().catch(() => {});
    removeFiles(oldest);
  };

  const applyProgress = (entry, update) => {
    if (entry.state !== 'inProgress') return;
    entry.receivedBytes = update.receivedBytes ?? entry.receivedBytes;
    entry.totalBytes = update.totalBytes || entry.totalBytes;
    sendProgress(entry);
  };

  const pair = (entry, pending) => {
    if (!entry || !pending) return;
    unpaired.delete(pending.guid);
    entry.guid = pending.guid;
    applyProgress(entry, pending);
  };
  const isSame = (a, b) => a.tabKey === b.tabKey && a.url === b.url;

  const finish = async (entry) => {
    const { download } = entry;
    try {
      const failure = await download.failure();
      if (failure) throw new Error(failure);
      const dir = await ensureDir();
      entry.folder = path.join(dir, entry.id);
      await fs.promises.mkdir(entry.folder, { mode: 0o700 });
      entry.path = path.join(entry.folder, entry.filename);
      await download.saveAs(entry.path);
      // saveAs copies with the process umask; a download stays owner-only.
      await fs.promises.chmod(entry.path, 0o600);
      const size = (await fs.promises.stat(entry.path)).size;
      entry.receivedBytes = size;
      entry.totalBytes = size;
      entry.state = 'completed';
      // Evicted or disposed while it downloaded: nothing can ask for it.
      if (!downloads.has(entry.id)) removeFiles(entry);
    } catch (error) {
      entry.state = entry.cancelRequested ? 'canceled' : 'failed';
      if (!entry.cancelRequested) log(`[server-browser] download failed: ${error?.message || error}`);
      removeFiles(entry);
      entry.folder = null;
      entry.path = null;
    } finally {
      entry.download = null;
      // saveAs copied it; Playwright's own copy is not needed.
      await download.delete().catch(() => {});
    }
    if (downloads.has(entry.id)) send(entry);
  };

  const saveCopy = async (id) => {
    const entry = downloads.get(id);
    if (entry?.state !== 'completed') return null;
    if (entry.savedPath && fs.existsSync(entry.savedPath)) return { path: entry.savedPath };
    const dir = serverDownloadsDir();
    await fs.promises.mkdir(dir, { recursive: true });
    for (let n = 0; n < MAX_NAME_ATTEMPTS; n += 1) {
      const target = path.join(dir, numberedName(entry.filename, n));
      try {
        await fs.promises.copyFile(entry.path, target, fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (error?.code === 'EEXIST') continue;
        throw error;
      }
      entry.savedPath = target;
      if (downloads.has(id)) send(entry);
      return { path: target };
    }
    throw new Error(`${entry.filename} and its numbered names are all taken in ${dir}`);
  };

  return {
    /** A Playwright download from the tab `tabKey`; saves it and tells the tab's viewers. */
    add(tabKey, download) {
      if (disposed) {
        void download.cancel().catch(() => {});
        return undefined;
      }
      const id = crypto.randomUUID();
      const entry = {
        id,
        tabKey,
        guid: null,
        download,
        url: download.url(),
        filename: safeFileName(download.suggestedFilename()),
        state: 'inProgress',
        receivedBytes: 0,
        totalBytes: 0,
        folder: null,
        path: null,
        savedPath: null,
        startedAt: Date.now(),
        cancelRequested: false,
        progressTimer: null,
        sentAt: 0,
      };
      downloads.set(id, entry);
      evict();
      pair(entry, [...unpaired.values()].find((pending) => isSame(pending, entry)));
      send(entry);
      return finish(entry);
    },

    /**
     * Chrome's view of a download in `tabKey`: `{ guid, url }` when it
     * begins, then `{ guid, receivedBytes, totalBytes }` as it runs.
     */
    progress(tabKey, update) {
      const { guid } = update;
      const entries = [...downloads.values()];
      const paired = entries.find((entry) => entry.guid === guid);
      if (paired) return applyProgress(paired, update);
      const pending = { ...unpaired.get(guid), ...update, tabKey };
      // Playwright may have reported the download first.
      const entry = entries.find((each) => !each.guid && each.state === 'inProgress' && isSame(each, pending));
      if (entry) return pair(entry, pending);
      if (update.state === 'completed' || update.state === 'canceled') return void unpaired.delete(guid);
      unpaired.set(guid, pending);
      if (unpaired.size > MAX_UNPAIRED) unpaired.delete(unpaired.keys().next().value);
    },

    /** Stops a download in progress. */
    async cancel(id) {
      const entry = downloads.get(id);
      if (entry?.state !== 'inProgress') return false;
      entry.cancelRequested = true;
      await entry.download.cancel().catch(() => {});
      return true;
    },

    get(id) {
      const entry = downloads.get(id);
      return entry?.state === 'completed' ? { path: entry.path, filename: entry.filename } : null;
    },

    /**
     * Copies a finished download into the server's Downloads folder under
     * its own name (numbered when taken) and returns where. A second call
     * returns the same copy while it exists.
     */
    saveToServer(id) {
      const pending = savingToServer.get(id);
      if (pending) return pending;
      const saving = saveCopy(id).finally(() => savingToServer.delete(id));
      savingToServer.set(id, saving);
      return saving;
    },

    /** The downloads of `tabKey`, oldest first, as viewer messages. */
    messagesFor(tabKey) {
      return [...downloads.values()].filter((entry) => entry.tabKey === tabKey).map(message);
    },

    /** Cancels downloads in progress and deletes the temp directory. */
    async dispose() {
      disposed = true;
      for (const entry of downloads.values()) {
        clearTimeout(entry.progressTimer);
        void entry.download?.cancel().catch(() => {});
      }
      downloads.clear();
      unpaired.clear();
      const dir = await dirPromise?.catch(() => null);
      if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
};
