import { describe, expect, test } from 'bun:test';
import { undo } from '@codemirror/commands';
import { StreamLanguage } from '@codemirror/language';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { EditorState, Transaction, type TransactionSpec } from '@codemirror/state';
import { drawSelection, EditorView } from '@codemirror/view';
import { generateThemeCss } from '@/lib/theme/cssGenerator';
import dracula from '@/lib/theme/themes/dracula-dark.json';
import type { Theme } from '@/types/theme';
import { highlightFencedCode, preloadFencedCodeLanguages } from '../../composerCodeHighlight';
import { codeLanguagesChanged, composerLanguage, setLanguageContext } from '../editor/composerLanguage';
import { handleComposerHostMouseDown } from '../editor/hostMouseDown';
import { keepUndoWithin, undoHistory } from '../editor/undoHistory';
import { composerEditorTheme, composerNativeSelectionExtension } from '../editor/theme';
import { __setFencedLanguagePackLoaderForTests, getLoadedFencedLanguage, loadFencedLanguage } from './fencedCodeLanguages';
import { mentionsAsPaths } from './mentions';
import { tokenizeComposer, type ComposerLanguageContext } from './tokenize';
import { resolveAutocompleteTrigger } from './triggers';

const workspace: ComposerLanguageContext = {
  inputMode: 'normal',
  confirmedMentions: new Set(['NOTES']),
  knownSlashNames: new Set(['review', 'my_skill', 'skill:code-review', 'hello:2', 'review.v2']),
  knownSnippetTriggers: new Set(['sig', 'my-sig']),
  attachmentFilenames: ['shot.png'],
};

/** What stands out in a message, in order: `style(text)`. */
const shown = (text: string) => tokenizeComposer(text, workspace)
  .sort((left, right) => left.start - right.start)
  .map(({ start, end, style }) => `${style}(${text.slice(start, end)})`).join(' ');

describe('what stands out in a message', () => {
  test.each([
    // Files, as they are said in a sentence.
    ['see @a/b.ts, @c/d.ts. or @x.ts!', 'mentionFile(@a/b.ts) mentionFile(@c/d.ts) mentionFile(@x.ts)'],
    ['(@v.ts) [@w.ts] {@x.ts} "@y.ts" <@z.ts>', 'mentionFile(@v.ts) mentionFile(@w.ts) mentionFile(@x.ts) mentionFile(@y.ts) mentionFile(@z.ts)'],
    ['@b.ts\n@src/components/', 'mentionFile(@b.ts) mentionFile(@src/components/)'],
    ['@win\\path @NOTES @a.ts @@build', 'mentionFile(@win\\path) mentionFile(@NOTES) mentionFile(@a.ts)'],
    ['me@example.com foo@scope/pkg @stranger @ @... @import</style>', ''],
    // Commands, skills, and snippets the server knows.
    ['/review then /My_Skill', 'mentionCommand(/review) mentionCommand(/My_Skill)'],
    ['line\n/skill:code-review /hello:2 /review.v2', 'mentionCommand(/skill:code-review) mentionCommand(/hello:2) mentionCommand(/review.v2)'],
    ['/code-review /nope a/review /-review / /review/x', 'mentionCommand(/review)'],
    ['end with #sig or #my-sig', 'mentionSnippet(#sig) mentionSnippet(#my-sig)'],
    ['page#sig #nope # #-sig /sig', ''],
    // Attached files cited by name, but not links.
    ['here [shot.png] and [ SHOT.PNG ] not [other.png]', 'mentionFile([shot.png]) mentionFile([ SHOT.PNG ])'],
    // Paths written for the reader.
    ['~/repos/README.md (~src/a.ts) "~b/c.ts" ~C:\\repo\\a.ts, ~docs/NOTES', 'path(~/repos/README.md) path(~src/a.ts) path(~b/c.ts) path(~C:\\repo\\a.ts) path(~docs/NOTES)'],
    ['~ish ~500 ~1.2 seconds foo~bar/baz.ts ~~struck/out~~', ''],
    // Blocks.
    ['## Title', 'marker(##) heading(Title)'],
    ['##Title\n####### deep\n-nodash\n!!!important\n!! close\nwild!!!', ''],
    ['>> quoted\n>', 'marker(>>) blockquote(quoted) marker(>)'],
    ['- one\n* two\n+ three\n1. four\n  2) five', 'listMarker(-) listMarker(*) listMarker(+) listMarker(1.) listMarker(2))'],
    ['!!! read `this`', 'marker(!!!) attention(read `this`) code(`this`)'],
    ['# a `b`\n> c `d`\n- e `f`', 'marker(#) heading(a `b`) code(`b`) marker(>) blockquote(c `d`) code(`d`) listMarker(-) code(`f`)'],
    ['```ts\n# no\n# no\n```js\n````\n# yes', 'codeFence(```ts) codeFence(# no) codeFence(# no) codeFence(```js) codeFence(````) marker(#) heading(yes)'],
    ['~~~\nstill\n```\nopen', 'codeFence(~~~) codeFence(still) codeFence(```) codeFence(open)'],
    // Inline.
    ['run `bun test` or ``a ` b`` or ` alone', 'code(`bun test`) code(``a ` b``)'],
    ['[docs](https://x.dev) [](u)', 'marker([) link(docs) marker(]() linkUrl(https://x.dev) marker()) marker([) marker(]() linkUrl(u) marker())'],
    ['**bold** _slanted_ ***both***', 'marker(**) strong(bold) marker(**) marker(_) emphasis(slanted) marker(_) marker(***) strong(both) emphasis(both) marker(***)'],
    ['**see `code`**', 'marker(**) strong(see `code`) code(`code`) marker(**)'],
    ['2 * 3 * 4', ''],
    ['foo_bar_baz _a_b', ''],
    ['*open *\nclose* and *', ''],
    ['*a **b** c*', 'marker(*) emphasis(a **b** c) marker(**) strong(b) marker(**) marker(*)'],
    ['', ''],
  ])('%j', (text, expected) => {
    expect(shown(text)).toBe(expected);
  });

  test('is nothing in a shell command', () => {
    expect(tokenizeComposer('@build **x** /review', { ...workspace, inputMode: 'shell' })).toEqual([]);
  });
});

test.each([
  ['@src/a.ts', 'src/a.ts'],
  ['see (@src/a.ts), "@src/a.ts:12" and @src/a.ts.', 'see (src/a.ts), "src/a.ts:12" and src/a.ts.'],
  ["@my notes/to do.md's end\n@src", "my notes/to do.md's end\nsrc"],
  // An @ inside a picked name belongs to it, and a leading # would name a snippet.
  ['@notes @src/a.ts @src/a.ts', 'notes @src/a.ts src/a.ts'],
  ['@#sig.md @@types/a.d.ts', './#sig.md @types/a.d.ts'],
  // Not picked, or only the start of another name.
  ['@src/b.ts @src/a.tsx @src-old @src/a.ts.bak @types/node me@src @', '@src/b.ts @src/a.tsx @src-old @src/a.ts.bak @types/node me@src @'],
])('%j leaves the box with its picked files as plain paths', (text, expected) => {
  expect(mentionsAsPaths(text, new Set(['src', 'src/a.ts', 'notes @src/a.ts', 'my notes/to do.md', '#sig.md', '@types/a.d.ts']))).toBe(expected);
});

describe('the picker that opens at the caret', () => {
  test.each([
    ['/|', 'command:'],
    ['/skill:co|', 'command:skill:co'],
    ['/r|ev\nmore', 'command:rev'],
    ['/rev\nmore|', null],
    ['/rev|iew now', null],
    [' /rev|', null],
    ['run /rev|', null],
    ['src/comp|', null],
    ['#sig|', 'snippet:sig'],
    ['/rev #si|', 'snippet:si'],
    ['issue#42|', null],
    ['#tag /skill|', null],
    ['#a\n|', null],
    ['see @src/ap|', 'mention:src/ap'],
    ['@|', 'mention:'],
    ['me@example|', null],
    ['@build now|', null],
    ['|', null],
  ])('%j is %j', (text, expected) => {
    const caret = text.indexOf('|');
    const trigger = resolveAutocompleteTrigger(text.replace('|', ''), caret);
    expect(trigger && `${trigger.kind}:${trigger.query}`).toBe(expected);
  });

});

describe('the editor', () => {
  const editor = (doc: string) => EditorState.create({ doc, extensions: composerLanguage(workspace) });
  /** Every coloured stretch: its text and its classes. */
  const painted = (state: EditorState) => {
    const found: Array<[string, string]> = [];
    for (const source of state.facet(EditorView.decorations)) {
      if (typeof source === 'function') continue;
      for (const at = source.iter(); at.value; at.next()) found.push([state.doc.sliceString(at.from, at.to), at.value.spec.class]);
    }
    return found;
  };
  const texts = (state: EditorState) => painted(state).map(([text]) => text);

  test('follows edits and newly known names', () => {
    let state = editor('hello');
    expect(painted(state)).toEqual([]);
    state = state.update({ changes: { from: 5, insert: ' /review @deploy' } }).state;
    expect(texts(state)).toEqual(['/review']);
    state = state.update({ effects: setLanguageContext.of({ ...workspace, knownSlashNames: new Set(), confirmedMentions: new Set(['deploy']) }) }).state;
    expect(texts(state)).toEqual(['@deploy']);
    expect(texts(state.update({ selection: { anchor: 0 } }).state)).toEqual(['@deploy']);
  });

  test('gives overlapping text one colour, and adds weight to it', () => {
    expect(texts(editor('`@src/app.ts`'))).toEqual(['`', '@src/app.ts', '`']);
    const look = (doc: string, part: string) => painted(editor(doc)).find(([text]) => text === part)?.[1];
    expect(look('# A **strong** title', 'strong')).toBe(`${look('# title', 'title')} font-semibold`);
  });

  test('colours code once its language has loaded, and says when that is worth a repaint', async () => {
    const text = 'x\n```py\nprint(1)\n```\n```py\nprint(2)\n```\n~~~unknown-xyz\nsome text\n~~~';
    const colours = (state: EditorState) => painted(state).map(([part, look]) => `${part} ${/--syntax-(\w+)/.exec(look)?.[1]}`);
    const before = editor(text);
    expect(highlightFencedCode(text)).toEqual([]);
    expect(await Promise.all([preloadFencedCodeLanguages(text), preloadFencedCodeLanguages('prose')])).toEqual([true, false]);
    expect(await preloadFencedCodeLanguages(text)).toBe(false);
    const after = before.update({ effects: codeLanguagesChanged.of(undefined) }).state;
    expect(colours(after)).toContain('1 number');
    expect(colours(after)).toContain('2 number');
    expect(colours(before)).not.toContain('1 number');
    // A huge block is not parsed on every key press.
    expect(highlightFencedCode(`\`\`\`py\n${'print(1)\n'.repeat(3000)}\`\`\``)).toHaveLength(1);
  });

  test('tries a language again after it failed to load', async () => {
    let tries = 0;
    __setFencedLanguagePackLoaderForTests(async () => {
      tries += 1;
      if (tries === 1) throw new Error('offline');
      return StreamLanguage.define(shell);
    });
    expect(await Promise.all([loadFencedLanguage('sh'), loadFencedLanguage(' SH ')])).toEqual([null, null]);
    expect(getLoadedFencedLanguage('sh')).toBeNull();
    const language = await loadFencedLanguage('sh');
    expect(language).not.toBeNull();
    expect([getLoadedFencedLanguage('SH'), await loadFencedLanguage('sh'), await loadFencedLanguage(' '), tries]).toEqual([language, language, null, 2]);
    __setFencedLanguagePackLoaderForTests(null);
  });

  // A misspelled one makes the browser drop the whole declaration, silently.
  test('uses only colours a theme has', () => {
    const theme = generateThemeCss(dracula as unknown as Theme);
    const state = EditorState.create({ extensions: [composerEditorTheme, composerNativeSelectionExtension] });
    const styles = state.facet(EditorView.styleModule).map((module) => module.getRules()).join('\n');
    const classes = painted(editor('# a **b**\n> c\n!!! d\n- `e` [f](g) @build @x.ts /review #sig ~h/i.ts\n```\nj\n```')).map(([, look]) => look).join(' ');
    const used = [...new Set([...`${styles} ${classes}`.matchAll(/var\((--[\w-]+)/g)].map(([, name]) => name))];
    expect(used.length).toBeGreaterThan(8);
    expect(used.filter((name) => !theme.includes(`${name}:`))).toEqual([]);
  });

  test.each([
    ['the space around the text', {}, 2],
    ['a place that is no position', { position: null }, 5],
    ['the text itself', { inText: true }, null],
    ['an editor that cannot be typed in', { readOnly: true }, null],
  ])('a press on %s', (_name, { position = 2, inText = false, readOnly = false }: { position?: number | null; inText?: boolean; readOnly?: boolean }, caret) => {
    const steps: string[] = [];
    let state = EditorState.create({ doc: 'hello', extensions: [drawSelection(), EditorState.readOnly.of(readOnly)] });
    handleComposerHostMouseDown({
      get state() { return state; },
      contentDOM: { isContentEditable: true, contains: () => inText },
      posAtCoords: () => position,
      focus: () => steps.push('focus'),
      dispatch: (change: Parameters<EditorState['update']>[0]) => { steps.push('move'); state = state.update(change).state; },
    } as unknown as EditorView, { target: {} as Node, clientX: 1, clientY: 1, preventDefault: () => steps.push('prevent') });
    // The focus comes first, or the caret is not drawn until the next key.
    expect(steps).toEqual(caret === null ? [] : ['prevent', 'focus', 'move']);
    expect(state.selection.main.head).toBe(caret ?? 0);
  });
});

test('undo takes back what was typed, but never brings in the text of another draft', () => {
  const view = {
    state: EditorState.create({ extensions: undoHistory() }),
    dispatch(change: TransactionSpec | Transaction) {
      view.state = (change instanceof Transaction ? change : view.state.update(change)).state;
    },
  };
  const write = (text: string) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  const undone = () => { undo(view as never); return view.state.doc.toString(); };
  keepUndoWithin(view as never, 'one');
  write('for one');
  expect(undone()).toBe('');
  write('for one');
  keepUndoWithin(view as never, 'one');
  write('for two');
  keepUndoWithin(view as never, 'two');
  expect(undone()).toBe('for two');
  write('more');
  expect(undone()).toBe('for two');
});
