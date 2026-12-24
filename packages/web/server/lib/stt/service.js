import { rm } from 'node:fs/promises';

import { createSttConfigStore } from './config-store.js';
import { LOCAL_STT_MODEL_IDS, getLocalSttModelDir, getLocalSttModelSpec, isLocalSttModelId } from './local/model-catalog.js';
import { describeLocalSttModelError, ensureLocalSttModel, inspectLocalSttModel, recoverLocalSttModels } from './local/model-downloader.js';
import { SttWorkerClient } from './local/worker-client.js';
import { createLocalWorkerProvider } from './providers/local-worker-provider.js';
import { createOpenAICompatibleProvider } from './providers/openai-compatible-provider.js';

export function createSttService({ modelsDir, configFile, modelsUrl, workerClient = new SttWorkerClient(), stallTimeoutMs }) {
  const configStore = createSttConfigStore({ file: configFile });
  const downloads = new Map();
  const verifiedModels = new Set();
  const isDownloading = (modelId) => downloads.get(modelId)?.state === 'downloading';

  // Puts back an earlier release an interrupted update moved aside and clears
  // leftover staging folders. Everything that reads or changes model folders
  // waits for it.
  const ready = recoverLocalSttModels(modelsDir).catch((error) => {
    console.warn(`[stt] Could not tidy the speech models folder${error?.code ? ` (${error.code})` : ''}`);
  });

  // One operation at a time per model: checking a model's files (and
  // removing them when corrupt), deleting it, and moving a download into
  // place. Otherwise a check running during an update's swap can see the
  // new files against the old manifest and delete the fresh install.
  const locks = new Map();
  const withModelLock = (modelId, task) => {
    const run = (locks.get(modelId) ?? ready).catch(() => {}).then(task);
    const tail = run.catch(() => {});
    locks.set(modelId, tail);
    void tail.then(() => { if (locks.get(modelId) === tail) locks.delete(modelId); });
    return run;
  };
  // Changes a model's files under its lock and between transcriptions; call
  // only while holding the lock.
  const changeFilesLocked = (modelId, change) => workerClient.changeModelFiles(modelId, change);
  const removeFilesLocked = (modelId) => {
    verifiedModels.delete(modelId);
    return changeFilesLocked(modelId, () => rm(getLocalSttModelDir(modelsDir, modelId), { recursive: true, force: true }));
  };

  const startDownload = (modelId, { update = false } = {}) => {
    const active = downloads.get(modelId);
    if (active?.state === 'downloading') return active.promise;
    const abortController = new AbortController();
    const state = { state: 'downloading', update, progress: 0, error: null, promise: null, abortController };
    state.promise = ready.then(() => ensureLocalSttModel({
      modelsDir,
      modelId,
      modelsUrl,
      update,
      stallTimeoutMs,
      signal: abortController.signal,
      onProgress: (downloaded, total) => { state.progress = total ? Math.min(100, Math.round(downloaded / total * 100)) : null; },
      commitInstall: (commit) => withModelLock(modelId, () => changeFilesLocked(modelId, commit)),
    })).then(() => {
      verifiedModels.add(modelId);
      downloads.delete(modelId);
    }).catch((error) => {
      state.state = 'error';
      state.error = abortController.signal.aborted ? 'The download was cancelled' : describeLocalSttModelError(error);
      if (!abortController.signal.aborted && !String(error?.code || '').startsWith('STT_')) {
        console.warn(`[stt] Installing ${modelId} failed${error?.code ? ` (${error.code})` : ''}`);
      }
    });
    downloads.set(modelId, state);
    return state.promise;
  };

  const modelStatus = async (modelId) => {
    await ready;
    const inspection = await inspectLocalSttModel(modelsDir, modelId);
    const download = downloads.get(modelId);
    const spec = getLocalSttModelSpec(modelId);
    return {
      id: modelId,
      description: spec.description,
      vendor: spec.vendor,
      vendorName: spec.vendorName,
      name: spec.name,
      language: spec.language,
      sizeBytes: spec.sizeBytes,
      installed: inspection.installed,
      // Installed from an earlier pinned release. It keeps working until
      // updateModel replaces it with the current release.
      outdated: inspection.installed && !inspection.current,
      corrupt: inspection.corrupt,
      downloading: download?.state === 'downloading',
      // The download replaces an installed earlier release, which keeps
      // working until it finishes.
      updating: download?.state === 'downloading' && download.update === true,
      downloadProgress: download?.state === 'downloading' ? download.progress : null,
      downloadError: download?.state === 'error' ? download.error : null,
    };
  };

  const getStatus = async () => ({
    config: await configStore.readPublic(),
    models: await Promise.all(LOCAL_STT_MODEL_IDS.map(modelStatus)),
  });

  const createTranscriber = async (providerConfigId) => {
    const config = await configStore.read();
    if (!config.enabled) throw Object.assign(new Error('Dictation is disabled in Settings'), { code: 'STT_DISABLED' });
    const selectedId = typeof providerConfigId === 'string' && providerConfigId ? providerConfigId : config.providerConfigId;
    if (selectedId === 'local') {
      const modelId = config.localModelId;
      const inspection = await withModelLock(modelId, async () => {
        const result = await inspectLocalSttModel(modelsDir, modelId, { verifyChecksums: !verifiedModels.has(modelId) });
        if (result.installed) verifiedModels.add(modelId);
        else if (result.corrupt && !isDownloading(modelId)) await removeFilesLocked(modelId);
        return result;
      });
      if (!inspection.installed) {
        void startDownload(modelId);
        throw Object.assign(new Error(inspection.corrupt ? 'The local speech model was corrupt and is being downloaded again' : 'The local speech model is downloading'), { code: inspection.corrupt ? 'MODEL_CORRUPT' : 'MODEL_DOWNLOADING' });
      }
      return createLocalWorkerProvider({ workerClient, modelsDir, modelId, language: config.language });
    }
    const provider = config.providers.find((entry) => entry.id === selectedId);
    if (!provider) throw Object.assign(new Error('STT provider configuration was not found'), { code: 'STT_NOT_CONFIGURED' });
    return createOpenAICompatibleProvider({ ...provider, language: config.language });
  };

  const requestModelDownload = async (modelId) => {
    if (!isLocalSttModelId(modelId)) throw new Error('Unknown STT model');
    const installed = await withModelLock(modelId, async () => {
      const inspection = await inspectLocalSttModel(modelsDir, modelId);
      if (!inspection.installed && inspection.corrupt && !isDownloading(modelId)) await removeFilesLocked(modelId);
      return inspection.installed;
    });
    if (installed) return { ok: true, installed: true };
    void startDownload(modelId);
    return { ok: true, installed: false };
  };

  // Replaces an install from an earlier release with the current one. The
  // older install keeps working until the new files verified.
  const updateModel = async (modelId) => {
    if (!isLocalSttModelId(modelId)) throw new Error('Unknown STT model');
    await ready;
    const inspection = await inspectLocalSttModel(modelsDir, modelId);
    if (!inspection.installed) throw new Error('The model is not installed');
    if (inspection.current) return { ok: true, updating: false };
    void startDownload(modelId, { update: true });
    return { ok: true, updating: true };
  };

  const deleteModel = async (modelId) => {
    if (!isLocalSttModelId(modelId)) throw new Error('Unknown STT model');
    await withModelLock(modelId, async () => {
      if (isDownloading(modelId)) throw new Error('The model is downloading');
      downloads.delete(modelId);
      // Also frees the worker's engine, so the next download is the one used.
      await removeFilesLocked(modelId);
    });
    return { ok: true };
  };

  return {
    getStatus,
    updateConfig: async (changes) => configStore.publicConfig(await configStore.write(changes)),
    createTranscriber,
    requestModelDownload,
    updateModel,
    deleteModel,
    shutdown: () => {
      for (const download of downloads.values()) download.abortController?.abort();
      workerClient.shutdown();
    },
  };
}
