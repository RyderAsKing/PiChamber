/**
 * Convert an absolute filesystem path to the `file:` URI an LSP server
 * expects. Segments are percent-encoded as UTF-8; a Windows drive letter is
 * lowercased and its colon encoded (`C:\a b` -> `file:///c%3A/a%20b`).
 */
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

const encodeSegments = (segments: readonly string[]): string =>
  segments.map((segment) => encodeURIComponent(segment)).join('/');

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
