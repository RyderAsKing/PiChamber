import { describe, expect, test } from 'bun:test';

import {
    getDiffPatchEntries,
    getFirstChangedLineFromMetadata,
    getMutatedToolPaths,
    getPrimaryToolPath,
} from './toolDiffUtils';

const root = '/work/project/src';
const deleted = { filePath: `${root}/deleted.ts`, relativePath: 'src/deleted.ts', type: 'delete', patch: '@@ -3 +3 @@\n-old\n+gone' };
const moved = {
    filePath: `${root}/old.ts`, movePath: `${root}/new.ts`, relativePath: 'src/new.ts', type: 'move',
    patch: '@@ -42,2 +42,2 @@\n same\n-before\n+after',
};

describe('the file a tool call opens, and every file it changed', () => {
    type Args = [tool: string, input?: Record<string, unknown>, metadata?: Record<string, unknown>];
    test.each<[string, Args, string | null, string[]]>([
        ['a patch opens the first file that still exists, at its new place',
            ['apply_patch', undefined, { files: [deleted, moved] }], moved.movePath, [deleted.filePath, moved.movePath, moved.filePath]],
        ['the absolute path wins over the label',
            ['apply_patch', undefined, { files: [{ filePath: `${root}/a.ts`, relativePath: 'src/a.ts' }] }], `${root}/a.ts`, [`${root}/a.ts`]],
        ['a patch with labels only', ['apply_patch', undefined, { files: [null, { relativePath: 'src/a.ts' }] }], 'src/a.ts', ['src/a.ts']],
        ['a patch without files', ['apply_patch', { path: 'a.ts' }], null, []],
        ['an edit reports its file', ['edit', { path: 'a.ts' }, { filediff: { file: 'b.ts' } }], 'b.ts', ['b.ts']],
        ['else the one it was asked for', ['edit', { file_path: 'a.ts' }], 'a.ts', ['a.ts']],
        ['a write', ['write', { path: 'a.ts' }], 'a.ts', ['a.ts']],
        ['no path is guessed for other tools', ['bash', { command: 'date', path: 'a.ts' }], null, []],
    ])('%s', (_name, [tool, input, metadata], primary, changed) => {
        expect(getPrimaryToolPath(tool, input, metadata)).toBe(primary);
        expect(getMutatedToolPaths(tool, input, metadata)).toEqual(changed);
    });

    test.each<[string, string, Record<string, unknown> | undefined, string | undefined, number | undefined]>([
        ['of the file asked for, past the unchanged lines', 'apply_patch', { patch: deleted.patch, files: [deleted, moved] }, moved.movePath, 43],
        ['of the whole diff when that file is not listed', 'edit', { diff: moved.patch }, 'other.ts', 43],
        ['of the first file without a whole diff', 'edit', { files: [deleted, moved] }, undefined, 3],
        ['is the start of the change when lines were only removed', 'edit', { patch: '@@ -7,2 +7 @@\n same\n-old' }, undefined, 7],
        ['is unknown without a diff', 'edit', undefined, undefined, undefined],
        ['is not read for other tools', 'bash', { patch: moved.patch }, undefined, undefined],
    ])('the first changed line %s', (_name, tool, metadata, path, line) => {
        expect(getFirstChangedLineFromMetadata(tool, metadata, path)).toBe(line);
    });
});

describe('what a diff is drawn from', () => {
    const hunk = '@@ -1 +1 @@\n-old\n+new';
    const patch = (name: string, body = hunk) => `--- a/${name}\n+++ b/${name}\n${body}`;
    const envelope = `*** Begin Patch\n*** Update File: src/app.ts\n${hunk}\n*** End Patch`;
    const entries = (metadata: Record<string, unknown> | undefined, fallback?: string) =>
        getDiffPatchEntries(metadata, fallback, (path) => `<${path}>`);

    test.each<[string, string, Array<[title: string, mode: 'diff' | 'text', patch: unknown]>]>([
        ['one entry per file', `${patch('src/a.ts')}\n${patch('src/b.ts')}`,
            [['<src/a.ts>', 'diff', patch('src/a.ts')], ['<src/b.ts>', 'diff', patch('src/b.ts')]]],
        ['a change without file names gets some', hunk, [['<Diff>', 'diff', `--- Diff\n+++ Diff\n${hunk}`]]],
        ['wrong line counts and missing leading spaces are repaired', patch('a.ts', '@@ -1,9 +1,9 @@\nsame\n-old\n+new\r\n+more'),
            [['<a.ts>', 'diff', patch('a.ts', '@@ -1,2 +1,3 @@\n same\n-old\n+new\n+more')]]],
        ['a patch envelope is text, not a diff', envelope, [['<Diff>', 'text', expect.stringMatching(/^\*\*\* Begin Patch/)]]],
        ['so is a broken hunk', patch('a.ts', '@@\n-old\n+new'), [['<Diff>', 'text', patch('a.ts', '@@\n-old\n+new')]]],
        ['nothing', ' \n', []],
    ])('%s', (_name, text, expected) => {
        expect(entries(undefined, text).map(({ title, renderMode, patch: body }) => [title, renderMode, body])).toEqual(expected);
    });

    test('listed files win over the plain diff, each with its own path', () => {
        const files = ['first', 'second'].map((name) => ({ filePath: `${root}/${name}.ts`, relativePath: `src/${name}.ts`, patch: patch('x.ts') }));
        expect(entries({ files: [...files, { relativePath: 'src/no-patch.ts' }] }, hunk)).toMatchObject(
            files.map(({ filePath }, index) => ({ id: `file-${index}-0`, filePath, renderMode: 'diff' })),
        );
        expect(entries({ files: [{ diff: hunk }] })[0]!.title).toBe('<File 1>');
    });
});
