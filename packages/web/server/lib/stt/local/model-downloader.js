import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { DEFAULT_SPEECH_MODELS_URL, getLocalSttModelDir, getLocalSttModelFileUrl, getLocalSttModelSpec } from './model-catalog.js';
import { sha256File } from '../audio.js';

const MANIFEST_FILE = '.pichamber-stt-model.json';
const MANIFEST_VERSION = 2;
const MIN_FREE_BYTES_AFTER_DOWNLOAD = 512 * 1024 * 1024;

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
  if (Number.isFinite(free) && free < required) throw new Error(`Not enough disk space. At least ${Math.ceil(required / 1024 / 1024)} MB free is required.`);
}

const pinMismatch = (message) => Object.assign(new Error(message), { code: 'STT_MODEL_PIN_MISMATCH' });

async function downloadFile({ url, file, destination, signal, onBytes }) {
  const host = new URL(url).host;
  let response;
  try {
    response = await fetch(url, { redirect: 'follow', signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    const reason = error?.cause?.code || error?.cause?.message || error?.message;
    throw new Error(`Could not reach ${host}${reason ? ` (${reason})` : ''}`);
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Could not download ${file.path}: ${host} answered HTTP ${response.status}`);
  }
  const contentLength = Number.parseInt(response.headers.get('content-length') || '', 10);
  if (Number.isFinite(contentLength) && contentLength !== file.sizeBytes) {
    await response.body.cancel().catch(() => {});
    throw pinMismatch(`${file.path} on ${host} does not match the pinned model file`);
  }

  const hash = createHash('sha256');
  let downloaded = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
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
    throw new Error(`Downloading ${file.path} failed: ${error?.message || 'unknown error'}`);
  }
  if (downloaded !== file.sizeBytes) throw new Error(`The download of ${file.path} was incomplete`);
  if (hash.digest('hex') !== file.sha256) throw pinMismatch(`${file.path} failed checksum verification`);
}

// Moves the older install aside, moves the verified new one into place, and
// only then removes the older one; if the second move fails, the older
// install goes back.
async function swapInstall({ modelsDir, modelId, modelDir, stagedModelDir }) {
  const replacedDir = path.join(modelsDir, `.replaced-${modelId}-${randomUUID()}`);
  await rename(modelDir, replacedDir);
  try {
    await rename(stagedModelDir, modelDir);
  } catch (error) {
    await rename(replacedDir, modelDir).catch(() => {});
    throw error;
  }
  await rm(replacedDir, { recursive: true, force: true }).catch(() => {});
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
 */
export async function ensureLocalSttModel({ modelsDir, modelId, onProgress, signal, modelsUrl = DEFAULT_SPEECH_MODELS_URL, update = false }) {
  const spec = getLocalSttModelSpec(modelId);
  const modelDir = getLocalSttModelDir(modelsDir, modelId);
  const inspection = await inspectLocalSttModel(modelsDir, modelId);
  if (inspection.installed && (inspection.current || !update)) return modelDir;
  const replacing = inspection.installed;
  if (!replacing) await rm(modelDir, { recursive: true, force: true });
  await assertDiskSpace(modelsDir, spec.sizeBytes);

  const stagingRoot = path.join(modelsDir, `.staging-${modelId}-${randomUUID()}`);
  const stagedModelDir = path.join(stagingRoot, spec.directory);
  try {
    await mkdir(stagedModelDir, { recursive: true, mode: 0o700 });
    let completed = 0;
    for (const file of spec.requiredFiles) {
      await downloadFile({
        url: getLocalSttModelFileUrl(spec, file.path, modelsUrl),
        file,
        destination: path.join(stagedModelDir, file.path),
        signal,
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
    if (replacing) await swapInstall({ modelsDir, modelId, modelDir, stagedModelDir });
    else await rename(stagedModelDir, modelDir);
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
  }
  return modelDir;
}
