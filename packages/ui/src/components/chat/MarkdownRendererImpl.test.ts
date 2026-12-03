import { describe, expect, test } from 'bun:test';

import {
    isLocalReferenceHref,
    parseFileReference,
    toLocalLinkReference,
    type ParsedFileReference,
} from './fileReferenceParser';

const parse = (value: string): ParsedFileReference | null => parseFileReference(value);

describe('parseFileReference', () => {
    test('returns null for empty or whitespace input', () => {
        expect(parse('')).toBeNull();
        expect(parse('   ')).toBeNull();
    });

    test('parses bare path', () => {
        expect(parse('src/foo.ts')).toEqual({ path: 'src/foo.ts' });
    });

    test('parses path with single line', () => {
        expect(parse('src/foo.ts:42')).toEqual({ path: 'src/foo.ts', line: 42 });
    });

    test('parses path with line and column', () => {
        expect(parse('src/foo.ts:42:8')).toEqual({ path: 'src/foo.ts', line: 42, column: 8 });
    });

    test('parses path with line range', () => {
        expect(parse('src/foo.ts:42-58')).toEqual({
            path: 'src/foo.ts',
            line: 42,
            endLine: 58,
        });
    });

    test('parses path with single-line range (start equals end)', () => {
        expect(parse('src/foo.ts:10-10')).toEqual({
            path: 'src/foo.ts',
            line: 10,
            endLine: 10,
        });
    });

    test('rejects range with end before start', () => {
        expect(parse('src/foo.ts:20-10')).toBeNull();
    });

    test('falls back to path-only when range endpoint is non-numeric', () => {
        // `src/foo.ts:10-abc` and `src/foo.ts:abc-20` are malformed; the
        // line info is discarded and only the path is returned (the trailing
        // `:`-suffix is stripped).
        expect(parse('src/foo.ts:10-abc')).toEqual({ path: 'src/foo.ts' });
        expect(parse('src/foo.ts:abc-20')).toEqual({ path: 'src/foo.ts' });
    });

    test('strips backtick and quote wrapping from range forms', () => {
        expect(parse('`src/foo.ts:10-20`')).toEqual({
            path: 'src/foo.ts',
            line: 10,
            endLine: 20,
        });
        expect(parse('"src/foo.ts:1-3"')).toEqual({
            path: 'src/foo.ts',
            line: 1,
            endLine: 3,
        });
    });

    test('parses absolute Windows path with line range', () => {
        expect(parse('C:/repo/src/foo.ts:5-9')).toEqual({
            path: 'C:/repo/src/foo.ts',
            line: 5,
            endLine: 9,
        });
    });

    test('preserves line:col form (does not interpret as range)', () => {
        expect(parse('src/foo.ts:42:8')).toEqual({
            path: 'src/foo.ts',
            line: 42,
            column: 8,
        });
    });

    test('preserves hash form', () => {
        expect(parse('src/foo.ts#L42C8')).toEqual({
            path: 'src/foo.ts',
            line: 42,
            column: 8,
        });
        expect(parse('src/foo.ts#L42')).toEqual({
            path: 'src/foo.ts',
            line: 42,
        });
    });

    test('range form takes precedence over line-only when suffix matches digits-dash-digits', () => {
        const result = parse('src/foo.ts:42-58');
        expect(result).toEqual({ path: 'src/foo.ts', line: 42, endLine: 58 });
    });
});

describe('toLocalLinkReference', () => {
    const ref = toLocalLinkReference;

    test('turns file URLs into decoded paths', () => {
        expect(ref('file:///home/u/My%20Model.glb')).toEqual({ path: '/home/u/My Model.glb' });
        expect(ref('file://localhost/home/u/a.png')).toEqual({ path: '/home/u/a.png' });
    });

    test('takes file URL names as given, without the prose file heuristic', () => {
        expect(ref('file:///repo/BUILD')).toEqual({ path: '/repo/BUILD' });
        expect(ref('file:///repo/My%20%20Model.glb')).toEqual({ path: '/repo/My  Model.glb' });
    });

    test('keeps encoded # and ; in the file name', () => {
        expect(ref('file:///repo/report.md%23backup.txt')).toEqual({ path: '/repo/report.md#backup.txt' });
        expect(ref('file:///repo/x.md%3Bnotes')).toEqual({ path: '/repo/x.md;notes' });
        expect(ref('file:///repo/a%3Bb.md#L4')).toEqual({ path: '/repo/a;b.md', line: 4 });
    });

    test('drops the leading slash before a Windows drive', () => {
        expect(ref('file:///C:/Users/a%20b/bake.blend')).toEqual({ path: 'C:/Users/a b/bake.blend' });
    });

    test('reads a line fragment apart from the path and drops other fragments', () => {
        expect(ref('file:///repo/src/a.ts#L12')).toEqual({ path: '/repo/src/a.ts', line: 12 });
        expect(ref('file:///repo/src/a.ts#L12C3')).toEqual({ path: '/repo/src/a.ts', line: 12, column: 3 });
        expect(ref('file:///repo/notes.md#intro')).toEqual({ path: '/repo/notes.md' });
    });

    test('reads Windows drive paths, which the sanitizer would drop', () => {
        expect(ref('C:\\Users\\a.png')).toEqual({ path: 'C:\\Users\\a.png' });
        expect(ref('D:/renders/a.png')).toEqual({ path: 'D:/renders/a.png' });
        expect(ref('C:\\dir\\BUILD')).toEqual({ path: 'C:\\dir\\BUILD' });
        expect(ref('C:\\dir\\')).toBeNull();
    });

    test('decodes relative and absolute file hrefs after reading their line', () => {
        expect(ref('public/My%20Model.glb')).toEqual({ path: 'public/My Model.glb' });
        expect(ref('/home/u/a.png')).toEqual({ path: '/home/u/a.png' });
        expect(ref('src/a%23b.ts:12')).toEqual({ path: 'src/a#b.ts', line: 12 });
    });

    test('ignores other hosts, malformed escapes, folders, and non-file hrefs', () => {
        expect(ref('file://server/share/a.png')).toBeNull();
        expect(ref('file:///home/u/%E0%A4%A.png')).toBeNull();
        expect(ref('file:///repo/docs/')).toBeNull();
        expect(ref('file:///')).toBeNull();
        expect(ref('https://example.com/a.png')).toBeNull();
        expect(ref('docs/')).toBeNull();
        expect(ref('#install')).toBeNull();
    });
});

describe('isLocalReferenceHref', () => {
    test('accepts absolute, relative, and Windows file paths', () => {
        expect(isLocalReferenceHref('/home/u/renders/front.png')).toBe(true);
        expect(isLocalReferenceHref('HANDOFF.md')).toBe(true);
        expect(isLocalReferenceHref('src/a.ts:12')).toBe(true);
        expect(isLocalReferenceHref('C:\\Users\\a.glb')).toBe(true);
    });

    test('rejects URLs, anchors, and links that do not look like files', () => {
        expect(isLocalReferenceHref('https://example.com/a.png')).toBe(false);
        expect(isLocalReferenceHref('mailto:a@example.com')).toBe(false);
        expect(isLocalReferenceHref('file:///home/u/a.png')).toBe(false);
        expect(isLocalReferenceHref('//cdn.example.com/a.png')).toBe(false);
        expect(isLocalReferenceHref('#install')).toBe(false);
        expect(isLocalReferenceHref('docs/')).toBe(false);
        expect(isLocalReferenceHref('')).toBe(false);
    });
});
