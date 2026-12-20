import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { DEFAULT_SPEECH_MODELS_URL, getLocalSttModelDir, getLocalSttModelFileUrl, getLocalSttModelSpec, isLocalSttModelId, parseSpeechModelsUrl } from './model-catalog.js';
import { sha256File } from '../audio.js';

const MANIFEST_FILE = '.pichamber-stt-model.json';
const MANIFEST_VERSION = 2;
const MIN_FREE_BYTES_AFTER_DOWNLOAD = 512 * 1024 * 1024;
// A host that sends nothing for this long fails the download instead of
// leaving the model downloading until the server restarts.
const DOWNLOAD_STALL_MS = 60 * 1000;
const STAGING_PREFIX = '.staging-';
const REPLACED_PREFIX = '.replaced-';

/**
 * Errors this module raises for the user carry a `STT_` code and a message
 * safe to show in Settings: no server paths, URLs, or credentials. Anything
 * else (a filesystem error) is reported by its code only; see
 * `describeLocalSttModelError`.
 */
const installError = (message, code = 'STT_MODEL_DOWNLOAD') => Object.assign(new Error(message), { code });

export function describeLocalSttModelError(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('STT_')) return error.message;
  const code = typeof error?.code === 'string' && /^E[A-Z0-9]+$/.test(error.code) ? ` (${error.code})` : '';
  return `Could not install the model files${code}`;
}

async function readManifest(modelDir) {
  try { return JSON.parse(await readFile(path.join(modelDir, MANIFEST_FILE), 'utf8')); }
  catch { return null; }
}

/**
 * Reports whether a model is installed, and whether it is the release the
 * catalog pins (`current`).
 *
 * Installs are checked against their own manifest, not the catalog, so a model
 * installed under an earlier pin keeps working: version 1 manifests come from
 * the archive downloads PiChamber used before, and their file hashes were
 * verified at install time. `current` compares those recorded hashes with the
 * catalog's, so an install from an older release reports `current: false`.
 */
export async function inspectLocalSttModel(modelsDir, modelId, { verifyChecksums = false } = {}) {
  const spec = getLocalSttModelSpec(modelId);
  const modelDir = getLocalSttModelDir(modelsDir, modelId);
  try {
    const manifest = await readManifest(modelDir);
    if (!manifest || manifest.modelId !== modelId || !Array.isArray(manifest.files)) {
      return { installed: false, corrupt: Boolean(manifest), current: false };
    }
    const recorded = new Map(manifest.files.map((entry) => [entry?.path, entry]));
    let current = true;
    for (const pinned of spec.requiredFiles) {
      const entry = recorded.get(pinned.path);
      if (!entry || typeof entry.sha256 !== 'string' || !Number.isSafeInteger(entry.size)) return { installed: false, corrupt: true, current: false };
      const fullPath = path.join(modelDir, pinned.path);
      const info = await stat(fullPath);
      if (!info.isFile() || info.size !== entry.size) return { installed: false, corrupt: true, current: false };
      if (verifyChecksums && await sha256File(fullPath) !== entry.sha256) return { installed: false, corrupt: true, current: false };
      if (entry.size !== pinned.sizeBytes || entry.sha256 !== pinned.sha256) current = false;
    }
    return { installed: true, corrupt: false, current };
  } catch {
    return { installed: false, corrupt: true, current: false };
  }
}

async function assertDiskSpace(modelsDir, downloadBytes) {
  await mkdir(modelsDir, { recursive: true, mode: 0o700 });
  if (typeof statfs !== 'function') return;
  const info = await statfs(modelsDir);
  const free = Number(info.bavail) * Number(info.bsize);
  const required = downloadBytes + MIN_FREE_BYTES_AFTER_DOWNLOAD;
  if (Number.isFinite(free) && free < required) throw installError(`Not enough disk space. At least ${Math.ceil(required / 1024 / 1024)} MB free is required.`);
}

const pinMismatch = (message) => installError(message, 'STT_MODEL_PIN_MISMATCH');
// Only a code from the network stack, never error.message: fetch puts the
// whole URL in some of its messages.
const networkReason = (error) => {
  const code = error?.cause?.code || error?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : 'network error';
};

async function downloadFile({ url, file, destination, signal, onBytes, stallTimeoutMs }) {
  const host = new URL(url).host;
  // Aborts when the host goes quiet; reset by every chunk.
  const stall = new AbortController();
  let stallTimer = null;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => stall.abort(), stallTimeoutMs);
    stallTimer.unref?.();
  };
  const requestSignal = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal;
  const stalled = () => installError(`Downloading ${file.path} stopped: ${host} sent nothing for ${Math.round(stallTimeoutMs / 1000)} seconds`);
  armStall();
  try {
    let response;
    try {
      // Identity encoding, so Content-Length is the file's own size.
      response = await fetch(url, { redirect: 'follow', signal: requestSignal, headers: { 'accept-encoding': 'identity' } });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (stall.signal.aborted) throw stalled();
      throw installError(`Could not reach ${host} (${networkReason(error)})`);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw installError(`Could not download ${file.path}: ${host} answered HTTP ${response.status}`);
    }
    const encoding = (response.headers.get('content-encoding') || 'identity').trim().toLowerCase();
    const contentLength = Number.parseInt(response.headers.get('content-length') || '', 10);
    if (encoding === 'identity' && Number.isFinite(contentLength) && contentLength !== file.sizeBytes) {
      await response.body.cancel().catch(() => {});
      throw pinMismatch(`${file.path} on ${host} does not match the pinned model file`);
    }

    const hash = createHash('sha256');
    let downloaded = 0;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        armStall();
        downloaded += chunk.byteLength;
        if (downloaded > file.sizeBytes) {
          callback(pinMismatch(`${file.path} on ${host} is larger than the pinned model file`));
          return;
        }
        hash.update(chunk);
        onBytes(downloaded);
        callback(null, chunk);
      },
    });
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    try {
      await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(destination, { mode: 0o600, flags: 'wx' }));
    } catch (error) {
      if (signal?.aborted || error?.code === 'STT_MODEL_PIN_MISMATCH') throw error;
      if (stall.signal.aborted) throw stalled();
      // A write failure (disk full, permissions) is reported by its code alone.
      if (typeof error?.code === 'string' && /^E[A-Z0-9]+$/.test(error.code) && error.syscall) throw error;
      throw installError(`Downloading ${file.path} from ${host} failed (${networkReason(error)})`);
    }
    if (downloaded !== file.sizeBytes) throw installError(`The download of ${file.path} from ${host} was incomplete`);
    if (hash.digest('hex') !== file.sha256) throw pinMismatch(`${file.path} failed checksum verification`);
  } finally {
    clearTimeout(stallTimer);
  }
}

// Moves the older install aside, moves the verified new one into place, and
// only then removes the older one. If the second move fails the older install
// goes back; if even that fails, `recoverLocalSttModels` restores it at the
// next start.
async function swapInstall({ modelsDir, modelId, modelDir, stagedModelDir }) {
  const replacedDir = path.join(modelsDir, `${REPLACED_PREFIX}${modelId}-${randomUUID()}`);
  await rename(modelDir, replacedDir);
  try {
    await rename(stagedModelDir, modelDir);
  } catch (error) {
    const restored = await rename(replacedDir, modelDir).then(() => true, () => false);
    throw installError(restored
      ? `Could not move the updated model into place${error?.code ? ` (${error.code})` : ''}; the earlier release is still installed`
      : `Could not move the updated model into place${error?.code ? ` (${error.code})` : ''}; the earlier release is restored when the server next starts`);
  }
  await rm(replacedDir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Tidies the models folder after a crash or kill: run it once at startup,
 * before any download, since it removes every staging folder. A model whose
 * folder is missing gets back the earlier release an interrupted update moved
 * aside; other leftovers (staging, replaced releases, the archive downloads
 * folder of earlier versions) are removed. Returns what it did.
 */
export async function recoverLocalSttModels(modelsDir) {
  const result = { restored: [], removed: 0 };
  let entries;
  try { entries = await readdir(modelsDir, { withFileTypes: true }); }
  catch (error) {
    if (error?.code === 'ENOENT') return result;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    const fullPath = path.join(modelsDir, name);
    if (name.startsWith(REPLACED_PREFIX)) {
      // `.replaced-<modelId>-<uuid>`; a UUID is 36 characters.
      const modelId = name.slice(REPLACED_PREFIX.length, -37);
      if (isLocalSttModelId(modelId)) {
        const modelDir = getLocalSttModelDir(modelsDir, modelId);
        const missing = await stat(modelDir).then(() => false, () => true);
        if (missing && await rename(fullPath, modelDir).then(() => true, () => false)) {
          result.restored.push(modelId);
          continue;
        }
      }
    } else if (!name.startsWith(STAGING_PREFIX) && name !== '.downloads') {
      continue;
    }
    await rm(fullPath, { recursive: true, force: true });
    result.removed += 1;
  }
  return result;
}

/**
 * Downloads the pinned files into a staging directory, verifying each file's
 * size and SHA-256 while it streams, writes the manifest, and renames the
 * directory into place only after every file verified. Any failure removes
 * the staging directory, so an install is either complete or absent.
 *
 * An install from an earlier release is kept unless `update` is set. Then the
 * current release downloads beside it, and it is swapped out only after every
 * new file verified: a failed update leaves the older install working.
 *
 * `commitInstall` runs the step that changes the model folder (the rename or
 * swap); the service passes one that holds its per-model lock and waits for
 * the STT worker, so nothing reads the folder while it changes.
 */
export async function ensureLocalSttModel({
  modelsDir,
  modelId,
  onProgress,
  signal,
  modelsUrl = DEFAULT_SPEECH_MODELS_URL,
  update = false,
  stallTimeoutMs = DOWNLOAD_STALL_MS,
  commitInstall = (commit) => commit(),
}) {
  const baseUrl = parseSpeechModelsUrl(modelsUrl) ?? DEFAULT_SPEECH_MODELS_URL;
  const spec = getLocalSttModelSpec(modelId);
  const modelDir = getLocalSttModelDir(modelsDir, modelId);
  const inspection = await inspectLocalSttModel(modelsDir, modelId);
  if (inspection.installed && (inspection.current || !update)) return modelDir;
  const replacing = inspection.installed;
  if (!replacing) await rm(modelDir, { recursive: true, force: true });
  await assertDiskSpace(modelsDir, spec.sizeBytes);

  const stagingRoot = path.join(modelsDir, `${STAGING_PREFIX}${modelId}-${randomUUID()}`);
  const stagedModelDir = path.join(stagingRoot, spec.directory);
  try {
    await mkdir(stagedModelDir, { recursive: true, mode: 0o700 });
    let completed = 0;
    for (const file of spec.requiredFiles) {
      await downloadFile({
        url: getLocalSttModelFileUrl(spec, file.path, baseUrl),
        file,
        destination: path.join(stagedModelDir, file.path),
        signal,
        stallTimeoutMs,
        onBytes: (downloaded) => onProgress?.(completed + downloaded, spec.sizeBytes),
      });
      completed += file.sizeBytes;
    }
    const manifest = {
      version: MANIFEST_VERSION,
      modelId,
      source: { repo: spec.repo, revision: spec.revision },
      files: spec.requiredFiles.map((file) => ({ path: file.path, size: file.sizeBytes, sha256: file.sha256 })),
    };
    await writeFile(path.join(stagedModelDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await commitInstall(() => (replacing
      ? swapInstall({ modelsDir, modelId, modelDir, stagedModelDir })
      : rename(stagedModelDir, modelDir)));
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
  }
  return modelDir;
}
