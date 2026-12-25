/** How a file is named in the prompt and to the server. */

const FILE_URI_PREFIX = 'file://';

/**
 * Percent-encode a path for use in a `file://` URL, leaving separators intact
 * and preserving a Windows drive letter, which must not be encoded.
 */
function encodeFilePath(filepath: string): string {
    let normalized = filepath.replace(/\\/g, '/');
    if (/^[A-Za-z]:/.test(normalized)) {
        normalized = `/${normalized}`;
    }
    return normalized
        .split('/')
        .map((segment, index) => {
            if (index === 1 && /^[A-Za-z]:$/.test(segment)) return segment;
            return encodeURIComponent(segment);
        })
        .join('/');
}

/** The `file://` URL the server resolves an attachment from. */
export function toServerFileUrl(filepath: string): string {
    const normalized = filepath.replace(/\\/g, '/').trim();
    if (normalized.toLowerCase().startsWith(FILE_URI_PREFIX)) {
        return normalized;
    }
    return `file://${encodeFilePath(normalized)}`;
}

/**
 * Express an absolute path relative to the project root, so the prompt carries
 * the path the user recognizes. Paths outside the root are left absolute.
 */
export function toProjectRelativeMentionPath(absolutePath: string, root: string): string {
    const normalizedAbsolutePath = absolutePath.replace(/\\/g, '/').trim();
    const normalizedRoot = (root || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normalizedRoot) return normalizedAbsolutePath;
    if (normalizedAbsolutePath === normalizedRoot) return normalizedAbsolutePath;

    const rootWithSlash = `${normalizedRoot}/`;
    return normalizedAbsolutePath.startsWith(rootWithSlash)
        ? normalizedAbsolutePath.slice(rootWithSlash.length)
        : normalizedAbsolutePath;
}
