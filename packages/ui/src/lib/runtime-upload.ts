import { isCapacitorApp } from './platform';
import { runtimeFetch } from './runtime-fetch';

export type RuntimeUploadProgress = {
  loaded: number;
  total: number;
};

type RuntimeUploadOptions = {
  filename: string;
  mime: string;
  signal?: AbortSignal;
  onProgress?: (progress: RuntimeUploadProgress) => void;
};

// CapacitorHttp's patched fetch serializes only `File` bodies as bytes; a plain
// Blob falls through to its JSON branch and is sent as "{}". Native
// uploads therefore wrap Blobs (e.g. restored draft attachments) as Files. The
// explicit octet-stream Content-Type below still wins over the File's type.
const uploadBody = (file: Blob, options: RuntimeUploadOptions): Blob => {
  if (!isCapacitorApp() || file instanceof File) return file;
  return new File([file], options.filename, { type: options.mime || file.type });
};

/**
 * Uploads raw bytes to the active runtime. The Blob goes as it is: a stream
 * body needs HTTP/2 and fails with ERR_ALPN_NEGOTIATION_FAILED on HTTP/1.1,
 * so progress is only the start and the end.
 */
export const runtimeUpload = async (
  path: string,
  file: Blob,
  options: RuntimeUploadOptions,
): Promise<Response> => {
  options.onProgress?.({ loaded: 0, total: file.size });
  const response = await runtimeFetch(path, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/octet-stream',
      'X-PiChamber-Filename': encodeURIComponent(options.filename),
      'X-PiChamber-Mime': options.mime,
    },
    body: uploadBody(file, options),
    signal: options.signal,
  });
  if (response.ok) options.onProgress?.({ loaded: file.size, total: file.size });
  return response;
};
