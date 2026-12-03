import { describe, expect, test } from 'bun:test';

import {
    isLocalReferenceHref,
    parseFileReference,
    toLocalLinkPath,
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

describe('toLocalLinkPath', () => {
    test('turns file URLs into decoded paths', () => {
        expect(toLocalLinkPath('file:///home/u/My%20Model.glb')).toBe('/home/u/My Model.glb');
        expect(toLocalLinkPath('file://localhost/home/u/a.png')).toBe('/home/u/a.png');
    });

    test('drops the leading slash before a Windows drive', () => {
        expect(toLocalLinkPath('file:///C:/Users/a%20b/bake.blend')).toBe('C:/Users/a b/bake.blend');
    });

    test('keeps a line suffix and drops other fragments', () => {
        expect(toLocalLinkPath('file:///repo/src/a.ts#L12')).toBe('/repo/src/a.ts#L12');
        expect(toLocalLinkPath('file:///repo/notes.md#intro')).toBe('/repo/notes.md');
    });

    test('passes Windows drive paths through, which the sanitizer would drop', () => {
        expect(toLocalLinkPath('C:\\Users\\a.png')).toBe('C:\\Users\\a.png');
        expect(toLocalLinkPath('D:/renders/a.png')).toBe('D:/renders/a.png');
    });

    test('ignores other hosts, malformed escapes, and non-file hrefs', () => {
        expect(toLocalLinkPath('file://server/share/a.png')).toBeNull();
        expect(toLocalLinkPath('file:///home/u/%E0%A4%A.png')).toBeNull();
        expect(toLocalLinkPath('https://example.com/a.png')).toBeNull();
        expect(toLocalLinkPath('/home/u/a.png')).toBeNull();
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
