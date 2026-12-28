/**
 * Convert an absolute filesystem path to the `file:` URI an LSP server
 * expects. Segments are percent-encoded as UTF-8; a Windows drive letter is
 * lowercased and its colon encoded (`C:\a b` -> `file:///c%3A/a%20b`).
 */
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

const encodeSegments = (segments: readonly string[]): string =>
  segments.map((segment) => encodeURIComponent(segment)).join('/');

/**
 * Convert a `file:` URI back to a filesystem path. The path is percent-decoded
 * as UTF-8; the leading slash before a Windows drive letter is removed. Any
 * other scheme, empty path, or malformed escape returns `null`.
 */
export const fileUriToPath = (uri: string): string | null => {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'file:') return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded === '/') return null;

  return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
};

export const pathToFileUri = (filePath: string): string => {
  const normalized = filePath.replace(/\\/g, '/');

  if (WINDOWS_DRIVE_PATH.test(filePath) || WINDOWS_DRIVE_PATH.test(normalized)) {
    const drive = normalized.slice(0, 1).toLowerCase();
    const rest = normalized.slice(2).replace(/^\/+/, '');
    return `file:///${encodeURIComponent(`${drive}:`)}/${encodeSegments(rest.split('/'))}`;
  }

  const absolute = normalized.startsWith('/') ? normalized : `/${normalized}`;
  return `file://${encodeSegments(absolute.split('/'))}`;
};
