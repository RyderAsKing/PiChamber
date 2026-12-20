import path from 'node:path';

// Model files come from Hugging Face repositories pinned to one commit, so a
// re-upload upstream can never change what a pin downloads. Every file has its
// own pinned size and SHA-256 (the repositories' LFS digests, or the hash of
// the file at that commit for small non-LFS files). `vendor` names the logo
// Settings shows (a file in the UI's provider-logos).
export const DEFAULT_SPEECH_MODELS_URL = 'https://huggingface.co';

const LOCAL_STT_MODEL_CATALOG = Object.freeze({
  'parakeet-tdt-0.6b-v2-int8': {
    type: 'nemo_transducer',
    description: 'NVIDIA Parakeet TDT v2, English',
    vendor: 'nvidia',
    vendorName: 'NVIDIA',
    name: 'Parakeet TDT v2',
    language: 'English',
    repo: 'csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8',
    revision: '84b478d541cdbf0c296a7ab5f1e20a6f8f998114',
    directory: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8',
    files: { encoder: 'encoder.int8.onnx', decoder: 'decoder.int8.onnx', joiner: 'joiner.int8.onnx', tokens: 'tokens.txt' },
    pins: {
      'encoder.int8.onnx': { sizeBytes: 652_282_309, sha256: '92a10bd9c23936ea0566c29f963bc57c2a5df4261b6a8921c39abea66557ca8b' },
      'decoder.int8.onnx': { sizeBytes: 7_257_753, sha256: '4d097bae3bac5c96018d5293ba39f1b657296102b142affda40378f38b020f41' },
      'joiner.int8.onnx': { sizeBytes: 1_739_080, sha256: '77a29f3e5ac7d37074e0af465391b80f314015d5b97f0f90c6c7767f1d56f428' },
      'tokens.txt': { sizeBytes: 9_384, sha256: 'ec182b70dd42113aff6c5372c75cac58c952443eb22322f57bbd7f53977d497d' },
    },
  },
  'parakeet-tdt-0.6b-v3-int8': {
    type: 'nemo_transducer',
    description: 'NVIDIA Parakeet TDT v3, multilingual',
    vendor: 'nvidia',
    vendorName: 'NVIDIA',
    name: 'Parakeet TDT v3',
    language: 'Multilingual',
    repo: 'csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    revision: '47ae16ffe8296c615b38407145d645adf5f9e8c0',
    directory: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    files: { encoder: 'encoder.int8.onnx', decoder: 'decoder.int8.onnx', joiner: 'joiner.int8.onnx', tokens: 'tokens.txt' },
    pins: {
      'encoder.int8.onnx': { sizeBytes: 653_312_901, sha256: '269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8' },
      'decoder.int8.onnx': { sizeBytes: 11_845_274, sha256: '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5' },
      'joiner.int8.onnx': { sizeBytes: 6_355_277, sha256: 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98' },
      'tokens.txt': { sizeBytes: 93_939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' },
    },
  },
  'whisper-base-int8': {
    type: 'whisper',
    description: 'OpenAI Whisper base, multilingual',
    vendor: 'openai',
    vendorName: 'OpenAI',
    name: 'Whisper base',
    language: 'Multilingual',
    repo: 'csukuangfj/sherpa-onnx-whisper-base',
    revision: 'bb53ee204431c90d314c1cc08d28d23e5b7927cc',
    directory: 'sherpa-onnx-whisper-base',
    files: { encoder: 'base-encoder.int8.onnx', decoder: 'base-decoder.int8.onnx', tokens: 'base-tokens.txt' },
    pins: {
      'base-encoder.int8.onnx': { sizeBytes: 29_120_534, sha256: '0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11' },
      'base-decoder.int8.onnx': { sizeBytes: 130_672_026, sha256: '9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d' },
      'base-tokens.txt': { sizeBytes: 816_730, sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126' },
    },
  },
  'whisper-tiny-int8': {
    type: 'whisper',
    description: 'OpenAI Whisper tiny, multilingual',
    vendor: 'openai',
    vendorName: 'OpenAI',
    name: 'Whisper tiny',
    language: 'Multilingual',
    repo: 'csukuangfj/sherpa-onnx-whisper-tiny',
    revision: '65176e2deb88badc814a94058666cadccc29b61c',
    directory: 'sherpa-onnx-whisper-tiny',
    files: { encoder: 'tiny-encoder.int8.onnx', decoder: 'tiny-decoder.int8.onnx', tokens: 'tiny-tokens.txt' },
    pins: {
      'tiny-encoder.int8.onnx': { sizeBytes: 12_937_772, sha256: 'd24fb083ae3b1041fc24e97971d60e280c9342201fbb67b0ab428a8b4a51a434' },
      'tiny-decoder.int8.onnx': { sizeBytes: 89_855_401, sha256: 'd2fece8dd42771f1df975c6c0445770d0c292bf7547c2cae04a6c0cc57540925' },
      'tiny-tokens.txt': { sizeBytes: 816_730, sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126' },
    },
  },
});

export const LOCAL_STT_MODEL_IDS = Object.freeze(Object.keys(LOCAL_STT_MODEL_CATALOG));
export const DEFAULT_LOCAL_STT_MODEL = 'parakeet-tdt-0.6b-v2-int8';

export function isLocalSttModelId(value) {
  return typeof value === 'string' && Object.hasOwn(LOCAL_STT_MODEL_CATALOG, value);
}

/**
 * The catalog entry plus `requiredFiles`: one `{ path, sizeBytes, sha256 }`
 * per file the recognizer loads, and `sizeBytes`, their total download size.
 */
export function getLocalSttModelSpec(modelId) {
  if (!isLocalSttModelId(modelId)) throw new Error('Unknown STT model');
  const spec = LOCAL_STT_MODEL_CATALOG[modelId];
  const requiredFiles = Object.values(spec.files).map((relativePath) => ({ path: relativePath, ...spec.pins[relativePath] }));
  const sizeBytes = requiredFiles.reduce((total, file) => total + file.sizeBytes, 0);
  return { id: modelId, ...spec, requiredFiles, sizeBytes };
}

/**
 * Checks a speech-model mirror address (PICHAMBER_SPEECH_MODELS_URL): an
 * http(s) URL, optionally under a path, with no credentials, query, or
 * fragment. Returns it without a trailing slash, or null when unset. Errors
 * never echo the value, since it could carry credentials.
 */
export function parseSpeechModelsUrl(value, { source = 'PICHAMBER_SPEECH_MODELS_URL' } = {}) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const invalid = (message) => Object.assign(new Error(message), { code: 'STT_MODELS_URL_INVALID' });
  let parsed;
  try { parsed = new URL(trimmed); }
  catch { throw invalid(`${source} is not a valid URL. Use an http:// or https:// address such as https://huggingface.co.`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw invalid(`${source} must start with http:// or https://.`);
  if (parsed.username || parsed.password) throw invalid(`${source} must not contain a user name or password.`);
  if (parsed.search || parsed.hash) throw invalid(`${source} must not contain a query or fragment.`);
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function getLocalSttModelFileUrl(spec, relativePath, baseUrl = DEFAULT_SPEECH_MODELS_URL) {
  const base = baseUrl.replace(/\/+$/, '');
  return `${base}/${spec.repo}/resolve/${spec.revision}/${relativePath.split('/').map(encodeURIComponent).join('/')}`;
}

export function getLocalSttModelDir(modelsDir, modelId) {
  return path.join(modelsDir, getLocalSttModelSpec(modelId).directory);
}
