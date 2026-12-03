import { isAbsoluteFilePath, normalizeFilePath } from '@/lib/path-utils';

export type ParsedFileReference = {
    path: string;
    line?: number;
    column?: number;
    endLine?: number;
};

const KNOWN_FILE_BASENAMES = new Set([
    'dockerfile',
    'makefile',
    'readme',
    'license',
    '.env',
    '.gitignore',
    '.npmrc',
]);
const KNOWN_BASENAME_PATTERN = Array.from(KNOWN_FILE_BASENAMES)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');

export const normalizeReferencePath = (value: string): string => normalizeFilePath(value);

export const isAbsoluteReferencePath = (value: string): boolean => isAbsoluteFilePath(value);

const hasFileExtension = (path: string): boolean => {
    const base = path.split('/').filter(Boolean).pop() ?? '';
    if (!base || base.endsWith('.')) {
        return false;
    }
    return /\.[A-Za-z0-9_-]{1,16}$/.test(base);
};

export const isLikelyFilePathValue = (path: string): boolean => {
    if (!path || path.startsWith('--') || path.includes('://')) {
        return false;
    }

    if (/[<>]/.test(path) || /\s{2,}/.test(path)) {
        return false;
    }

    const normalized = normalizeReferencePath(path);
    const baseName = normalized.split('/').filter(Boolean).pop() ?? normalized;
    if (!baseName || baseName === '.' || baseName === '..') {
        return false;
    }

    const base = baseName.toLowerCase();
    if (KNOWN_FILE_BASENAMES.has(base) || (base.startsWith('.') && base.length > 1)) {
        return true;
    }

    return hasFileExtension(normalized);
};

const trimPathCandidate = (value: string): string => {
    let next = (value || '').trim();
    if (!next) {
        return '';
    }

    if ((next.startsWith('`') && next.endsWith('`')) || (next.startsWith('"') && next.endsWith('"')) || (next.startsWith("'") && next.endsWith("'"))) {
        next = next.slice(1, -1).trim();
    }

    next = next.replace(/[.,;!?]+$/g, '');

    if (next.endsWith(')') && !next.includes('(')) {
        next = next.slice(0, -1);
    }
    if (next.endsWith(']') && !next.includes('[')) {
        next = next.slice(0, -1);
    }

    return next;
};

const stripTrailingReference = (value: string): string => {
    let next = trimPathCandidate(value);
    if (!next) {
        return '';
    }

    const semicolonIndex = next.indexOf(';');
    if (semicolonIndex >= 0) {
        next = next.slice(0, semicolonIndex);
    }

    next = next.replace(/#.*$/, '');

    const extensionSuffixMatch = next.match(/^(.*\.[A-Za-z0-9_-]{1,16}):.*$/);
    if (extensionSuffixMatch) {
        next = extensionSuffixMatch[1] ?? next;
    }

    const basenameSuffixMatch = KNOWN_BASENAME_PATTERN.length > 0
        ? next.match(new RegExp(`^(.*(?:/|^)(${KNOWN_BASENAME_PATTERN})):.*$`, 'i'))
        : null;
    if (basenameSuffixMatch) {
        next = basenameSuffixMatch[1] ?? next;
    }

    return trimPathCandidate(next);
};

export const parseFileReference = (value: string): ParsedFileReference | null => {
    const trimmed = trimPathCandidate(value);
    if (!trimmed) {
        return null;
    }

    const semicolonIndex = trimmed.indexOf(';');
    const withoutSemicolonSuffix = semicolonIndex >= 0
        ? trimPathCandidate(trimmed.slice(0, semicolonIndex))
        : trimmed;
    if (!withoutSemicolonSuffix) {
        return null;
    }

    // Range form: `path:start-end`. Tried before the colon form so a suffix
    // like `:10-20` is consumed as a range rather than truncated to a line
    // number. Range and col (`:line:col`) are mutually exclusive.
    const rangeMatch = withoutSemicolonSuffix.match(/^(.*?):(\d+)-(\d+)$/);
    if (rangeMatch) {
        const path = stripTrailingReference(rangeMatch[1] ?? '');
        const line = Number.parseInt(rangeMatch[2] ?? '', 10);
        const endLine = Number.parseInt(rangeMatch[3] ?? '', 10);
        if (!path || !Number.isFinite(line) || !Number.isFinite(endLine) || endLine < line) {
            return null;
        }

        return { path, line, endLine };
    }

    const hashMatch = withoutSemicolonSuffix.match(/^(.*)#L(\d+)(?:C(\d+))?$/i);
    if (hashMatch) {
        const path = stripTrailingReference(hashMatch[1] ?? '');
        const line = Number.parseInt(hashMatch[2] ?? '', 10);
        const column = hashMatch[3] ? Number.parseInt(hashMatch[3], 10) : undefined;
        if (!path || !Number.isFinite(line)) {
            return null;
        }

        return {
            path,
            line,
            column: Number.isFinite(column ?? Number.NaN) ? column : undefined,
        };
    }

    const colonMatch = withoutSemicolonSuffix.match(/^(.*?):(\d+)(?::(\d+))?$/);
    if (colonMatch) {
        const path = stripTrailingReference(colonMatch[1] ?? '');
        const line = Number.parseInt(colonMatch[2] ?? '', 10);
        const column = colonMatch[3] ? Number.parseInt(colonMatch[3], 10) : undefined;
        if (!path || !Number.isFinite(line)) {
            return null;
        }

        return {
            path,
            line,
            column: Number.isFinite(column ?? Number.NaN) ? column : undefined,
        };
    }

    const pathOnly = stripTrailingReference(withoutSemicolonSuffix);
    if (!pathOnly) {
        return null;
    }

    return { path: pathOnly };
};

const WINDOWS_DRIVE_HREF_RE = /^[A-Za-z]:[\\/]/;
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const LINE_HASH_RE = /^#L(\d+)(?:C(\d+))?$/i;

/**
 * True when a link target names a file on the server (`/abs/a.png`,
 * `src/a.ts:12`, `C:\x\a.glb`) rather than a URL, an in-page anchor, or a
 * relative link that does not look like a file.
 */
export const isLocalReferenceHref = (href: string): boolean => {
    const trimmed = (href || '').trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('?') || trimmed.startsWith('//')) {
        return false;
    }
    if (!WINDOWS_DRIVE_HREF_RE.test(trimmed) && URL_SCHEME_RE.test(trimmed)) {
        return false;
    }
    const parsed = parseFileReference(trimmed);
    return Boolean(parsed && isLikelyFilePathValue(parsed.path));
};

/** `file:` URLs and Windows drive paths, which the sanitizer drops as hrefs. */
export const isExplicitLocalHref = (href: string): boolean => {
    const trimmed = (href || '').trim();
    return WINDOWS_DRIVE_HREF_RE.test(trimmed) || /^file:/i.test(trimmed);
};

const decodeLinkPath = (path: string): string => {
    try {
        return decodeURIComponent(path);
    } catch {
        return path;
    }
};

// A `file:` URL names its file outright, so its name is taken as given (no
// extension needed); `#L12` or `#L12C3` is the line, and a `#` or `;` that
// was percent-encoded stays part of the name.
const fileUrlReference = (href: string): ParsedFileReference | null => {
    let url: URL;
    let path: string;
    try {
        url = new URL(href);
        path = decodeURIComponent(url.pathname);
    } catch {
        return null;
    }
    if (url.host && url.host.toLowerCase() !== 'localhost') {
        return null;
    }
    if (/^\/[A-Za-z]:[\\/]/.test(path)) {
        path = path.slice(1);
    }
    if (!path || path.endsWith('/') || path.endsWith('\\')) {
        return null;
    }
    const lineMatch = url.hash.match(LINE_HASH_RE);
    if (!lineMatch) {
        return { path };
    }
    const line = Number.parseInt(lineMatch[1] ?? '', 10);
    const column = lineMatch[2] ? Number.parseInt(lineMatch[2], 10) : undefined;
    return column === undefined ? { path, line } : { path, line, column };
};

/**
 * The file a markdown link target names, with any line kept apart from the
 * path, or null when the target is a URL, an in-page anchor, a `file:` URL on
 * another host, or a relative link that does not look like a file. Paths come
 * back percent-decoded.
 */
export const toLocalLinkReference = (href: string): ParsedFileReference | null => {
    const trimmed = (href || '').trim();
    if (/^file:/i.test(trimmed)) {
        return fileUrlReference(trimmed);
    }
    if (WINDOWS_DRIVE_HREF_RE.test(trimmed)) {
        const parsed = parseFileReference(trimmed);
        return parsed && !/[\\/]$/.test(parsed.path) ? parsed : null;
    }
    if (!isLocalReferenceHref(trimmed)) {
        return null;
    }
    const parsed = parseFileReference(trimmed);
    return parsed ? { ...parsed, path: decodeLinkPath(parsed.path) } : null;
};

// Matches `path[:line[:col]]` or `path:start-end` inside shell/grep-style
// output. Requires a file extension (1-8 alphanumerics) so plain words don't
// qualify; the path itself must contain at least one extension-bearing
// segment. The line suffix is either `:N`, `:N:M`, or `:N-M` (range); col and
// range are mutually exclusive.
//
// Known limitation: backslash-separated Windows paths (e.g.
// `C:\Users\test\file.ts:12`) are not matched because the path character class
// does not include `\`. Compiler output inside fenced code blocks predominantly
// uses forward slashes, so this is a niche gap. The inline-code pipeline is not
// affected — it reads full text content rather than matching with a regex.
export const BLOCK_PATH_TOKEN_RE = /(?:[A-Za-z]:[\\/])?[\w.\-/@+]*[\w\-/@+]\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?(?::\d+)?)?/g;
