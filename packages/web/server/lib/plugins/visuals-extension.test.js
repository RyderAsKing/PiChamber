import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';

import { MAX_CHOICES_CHARS } from '../../../plugins/visuals/choices.js';
import visuals from '../../../plugins/visuals/extension.js';
import { MAX_IMAGE_BYTES, MAX_PAGE_CHARS } from '../../../plugins/visuals/files.js';
import { afterTest } from '../http.test-kit.js';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/** A project with pages and images, beside a page it must not read. */
const createProject = async () => {
  const root = await mkdtemp(join(tmpdir(), 'pichamber-visuals-'));
  afterTest(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'project');
  await mkdir(join(cwd, 'folder.html'), { recursive: true });
  await writeFile(join(root, 'secret.html'), '<p>outside</p>');
  await symlink(join(root, 'secret.html'), join(cwd, 'link.html'));
  for (const [name, content] of Object.entries({
    'chart.html': '<h1>Chart</h1>',
    'notes.txt': 'not html',
    'big.html': 'x'.repeat(MAX_PAGE_CHARS + 1),
    'shot.png': PNG,
    'logo.svg': '<svg/>',
    'big.png': Buffer.alloc(MAX_IMAGE_BYTES + 1),
    'empty.png': '',
  })) await writeFile(join(cwd, name), content);
  return { cwd, outside: join(root, 'secret.html') };
};

/** Loads the plugin into a made-up Pi session. */
const startSession = () => {
  const handlers = new Map();
  const pi = {
    tools: {},
    active: ['read', 'bash'],
    registerTool: (tool) => { pi.tools[tool.name] = tool; },
    on: (event, handler) => handlers.set(event, handler),
    getActiveTools: () => [...pi.active],
    setActiveTools: (names) => { pi.active = [...names]; },
    start: () => handlers.get('session_start')({ type: 'session_start', reason: 'startup' }, { cwd: '/p' }),
  };
  visuals(pi);
  return pi;
};
const call = (tool, params, ctx = {}, { signal, onUpdate } = {}) => startSession().tools[tool].execute('call-9', params, signal, onUpdate, ctx);

afterEach(() => { delete globalThis.pichamber; });

test('its tools join the active ones at session start, once', () => {
  const pi = startSession();
  pi.start();
  pi.start();
  expect(pi.active).toEqual(['read', 'bash', 'render_html', 'render_choices']);
});

test('render_html answers with one line and keeps the page for the chat', async () => {
  expect(await call('render_html', { title: ' Sales ', html: '<p>x</p>', height: 300 })).toEqual({
    content: [{ type: 'text', text: 'Rendered "Sales".' }],
    details: { pichamberPlugin: 'visuals', title: 'Sales', html: '<p>x</p>', height: 300 },
  });
  const { cwd } = await createProject();
  for (const path of ['chart.html', join(cwd, 'chart.html')]) {
    expect((await call('render_html', { title: 'Chart', path }, { cwd })).details)
      .toEqual({ pichamberPlugin: 'visuals', title: 'Chart', html: '<h1>Chart</h1>' });
  }
});

test('a page may be 512,000 characters long', async () => {
  await expect(call('render_html', { title: 't', html: 'x'.repeat(512_000) })).resolves.toBeTruthy();
});

test.each([
  ['no title', { title: ' ', html: '<p>' }, 'title is required.'],
  ['a long title', { title: 'x'.repeat(121), html: '<p>' }, 'title is longer than 120 characters.'],
  ['neither page nor file', { title: 't' }, 'Give exactly one of html or path.'],
  ['both page and file', { title: 't', html: '<p>', path: 'chart.html' }, 'Give exactly one of html or path.'],
  ['a low height', { title: 't', html: '<p>', height: 119 }, 'height must be a whole number from 120 to 2000.'],
  ['a tall height', { title: 't', html: '<p>', height: 2001 }, 'height must be a whole number from 120 to 2000.'],
  ['a broken height', { title: 't', html: '<p>', height: 300.5 }, 'height must be a whole number from 120 to 2000.'],
  ['an empty page', { title: 't', html: '   ' }, 'The page is empty.'],
  ['a long page', { title: 't', html: 'x'.repeat(512_001) }, 'The page is longer than 512000 characters.'],
  ['a long page file', { title: 't', path: 'big.html' }, 'The page is longer than 512000 characters.'],
  ['a file above the project', { title: 't', path: '../secret.html' }, 'The page file must be inside the project folder.'],
  ['a link out of the project', { title: 't', path: 'link.html' }, 'The page file must be inside the project folder.'],
  ['another kind of file', { title: 't', path: 'notes.txt' }, 'The page file must be .html or .htm.'],
  ['a missing file', { title: 't', path: 'missing.html' }, 'The page file was not found.'],
  ['a folder', { title: 't', path: 'folder.html' }, 'The page path is not a file.'],
])('render_html refuses %s', async (_case, params, message) => {
  const { cwd } = await createProject();
  await expect(call('render_html', params, { cwd })).rejects.toThrow(message);
});

test('render_html refuses an absolute path outside the project, and any path without one', async () => {
  const { cwd, outside } = await createProject();
  await expect(call('render_html', { title: 't', path: outside }, { cwd })).rejects.toThrow('must be inside the project folder');
  await expect(call('render_html', { title: 't', path: outside })).rejects.toThrow('No project folder');
});

const ONE = { label: 'One', html: '<p>1</p>' };

test('render_choices shows its variants, then asks with its own tool call', async () => {
  const { cwd } = await createProject();
  const options = [
    { id: 'a', label: 'Chart', html: '<h1>Chart</h1>' },
    { id: 'b', label: 'Shot', description: 'A screenshot', image: `data:image/png;base64,${PNG.toString('base64')}` },
    { id: 'c', label: 'Logo', image: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}` },
  ];
  const shown = { pichamberPlugin: 'visuals', title: 'Which one?', options };
  const { signal } = new AbortController();
  const ctx = { cwd };
  const events = [];
  globalThis.pichamber = {
    choose: async (...question) => {
      events.push(question);
      return { id: 'b', note: 'darker header' };
    },
  };
  const result = await call('render_choices', {
    title: ' Which one? ',
    options: [
      { label: ' Chart ', path: 'chart.html' },
      { label: 'Shot', description: ' A screenshot ', path: 'shot.png' },
      { label: 'Logo', path: 'logo.svg' },
    ],
  }, ctx, { signal, onUpdate: (update) => events.push(update.details) });

  expect(events).toEqual([shown, [
    ctx,
    'Which one?',
    [{ id: 'a', label: 'A: Chart' }, { id: 'b', label: 'B: Shot', description: 'A screenshot' }, { id: 'c', label: 'C: Logo' }],
    { toolCallId: 'call-9', allowNote: true, signal },
  ]]);
  expect(result).toEqual({
    content: [{ type: 'text', text: 'The user chose B: "Shot". Their note: "darker header"' }],
    details: { ...shown, answer: { id: 'b', note: 'darker header' } },
  });
});

const pick = (answer) => ({ hasUI: true, ui: { select: async (_title, names) => names[answer] } });
test.each([
  ['picked in Pi\'s plain list', pick(1), undefined, /^The user chose B: "Two"\.$/, { id: 'b' }],
  ['closed in Pi\'s plain list', pick(9), undefined, /^The user closed the question/, null],
  ['closed in the chat', {}, { choose: async () => undefined }, /^The user closed the question/, null],
  ['answered with an option it never had', {}, { choose: async () => ({ id: 'z' }) }, /^The user closed the question/, null],
  ['impossible to ask', { hasUI: false, ui: {} }, undefined, /cannot ask for a choice/, undefined],
])('render_choices tells the agent when the question is %s', async (_case, ctx, pichamber, text, answer) => {
  if (pichamber) globalThis.pichamber = pichamber;
  const { content, details } = await call('render_choices', { title: 'Which?', options: [ONE, { label: 'Two', html: '<p>2</p>' }] }, ctx);
  expect(content[0].text).toMatch(text);
  expect(details.answer).toEqual(answer);
  expect(details.options).toHaveLength(2);
});

const second = (option) => [ONE, { label: 'Two', ...option }];
const fullPages = Array.from({ length: Math.floor(MAX_CHOICES_CHARS / MAX_PAGE_CHARS) + 1 }, () => ({ label: 'Full', html: 'x'.repeat(MAX_PAGE_CHARS) }));
test.each([
  ['one option', [ONE], 'Give 2 to 6 options.'],
  ['seven options', Array(7).fill(ONE), 'Give 2 to 6 options.'],
  ['an option without a label', [ONE, { html: '<p>2</p>' }], 'Option 2 needs a label.'],
  ['a long label', second({ label: 'x'.repeat(61), html: '<p>' }), "Option 2's label is longer than 60 characters."],
  ['a long description', second({ description: 'x'.repeat(241), html: '<p>' }), "Option 2's description is longer than 240 characters."],
  ['neither page nor file', second({}), 'Option 2 needs exactly one of html or path.'],
  ['both page and file', second({ html: '<p>', path: 'chart.html' }), 'Option 2 needs exactly one of html or path.'],
  ['an empty page', second({ html: '   ' }), "Option 2's page is empty."],
  ['a long page', second({ html: 'x'.repeat(MAX_PAGE_CHARS + 1) }), "Option 2's page is longer than 512000 characters."],
  ['a large image', second({ path: 'big.png' }), 'Option 2: The image is larger than 750 KB.'],
  ['an empty image', second({ path: 'empty.png' }), 'Option 2: The image file is empty.'],
  ['too much together', fullPages, 'The options are larger than 1500 KB together.'],
  ['a file above the project', second({ path: '../secret.html' }), 'Option 2: The file must be inside the project folder.'],
  ['a link out of the project', second({ path: 'link.html' }), 'Option 2: The file must be inside the project folder.'],
  ['another kind of file', second({ path: 'notes.txt' }), 'Option 2: The file must be .html, .htm, .png'],
  ['a missing file', second({ path: 'none.png' }), 'Option 2: The file was not found.'],
])('render_choices refuses %s', async (_case, options, message) => {
  const { cwd } = await createProject();
  await expect(call('render_choices', { title: 'Which?', options }, { cwd })).rejects.toThrow(message);
});

test('render_choices needs a question', async () => {
  await expect(call('render_choices', { options: [ONE, ONE] })).rejects.toThrow('title is required.');
});
