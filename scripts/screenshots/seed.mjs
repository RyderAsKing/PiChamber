// Creates the demo data the pages show: a git repo, more project folders, a
// PiChamber data directory, and a throwaway HOME.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { BOARD, CHOICES, CREW_RUNS, EXTRA_FOLDER_FILE, RELEASE_CHECKS, SHELF, readFixture } from './demo-data.mjs';
import { DEMO_NPM_PORT, FEATURED } from './demo-servers.mjs';
import { writeSessions } from './sessions.mjs';

/** Writes each `{ path: content }` under `root`; anything that is not text is written as JSON. */
const writeFiles = async (root, files) => {
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
};

/** An extension from fixtures/, with each `__NAME__` replaced by its value as a literal. */
const extension = (name, values = {}) => {
  let source = `${readFixture(name)}\n`;
  for (const [key, value] of Object.entries(values)) source = source.replace(`__${key}__`, () => JSON.stringify(value));
  return source;
};

// A flat square favicon with one white glyph.
const icon = (fill, glyph) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${fill}"/><path d="${glyph}" fill="#fff"/></svg>`;

const billing = (field, format) => `export interface Invoice {
  id: string;
  amount: number;
${field}}

export function total(invoices: Invoice[]): number {
  return invoices.reduce((sum, invoice) => sum + invoice.amount, 0);
}

export function formatAmount(amount: number): string {
  return ${format};
}
`;

const settings = (theme, autosave) => `export const defaults = {
  theme: '${theme}',
  fontSize: 14,
  autosave: ${autosave},
};

export function loadSettings() {
  return { ...defaults };
}
`;

/** billing.ts is staged, settings.ts staged and then edited again, and retry.ts a staged new file. */
const writeRepo = async (repo) => {
  await mkdir(repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'demo@example.com');
  git('config', 'user.name', 'Demo');
  await writeFiles(repo, {
    'billing.ts': billing('', '`$${amount}`'),
    'settings.ts': settings('light', false),
    'src/index.ts': "export { total, formatAmount } from '../billing';\nexport { loadSettings } from '../settings';\n",
    'src/lib/dates.ts': 'export const isoDate = (date: Date) => date.toISOString().slice(0, 10);\n',
    'README.md': '# demo-repo\n\nBilling and settings helpers.\n',
    'public/favicon.svg': `${icon('#2f6fde', 'M10 22V10h7a6 6 0 0 1 0 12z')}\n`,
  });
  git('add', '.');
  git('commit', '-qm', 'initial');
  // Long enough that the session card has to shorten it.
  git('checkout', '-q', '-b', 'feature/session-sidebar-branch-labels');

  await writeFiles(repo, {
    'billing.ts': billing('  paidAt?: string;\n', "new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount)"),
    'settings.ts': settings('system', false),
    'retry.ts': `export function retry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  return fn().catch((error) => (attempts > 1 ? retry(fn, attempts - 1) : Promise.reject(error)));
}
`,
  });
  git('add', '.');
  await writeFiles(repo, { 'settings.ts': settings('system', true) });
};

const FOLDERS = [
  // Its own extension is a scripted model, so only this folder's sessions can answer.
  { name: 'acme-web', label: 'Acme Web', files: {
    'public/favicon.svg': icon('#e5484d', 'M9 22V10h8a4 4 0 0 1 0 8h-4v4z'),
    '.pi/extensions/scripted-model.ts': extension('scripted-model.ts', { CHOICES_CALL: CHOICES, RELEASE_CHECKS }),
  } },
  { name: 'chamber-mono', label: 'Chamber Mono', files: {
    'packages/docs/README.md': '# docs\n',
    'packages/web/public/favicon.svg': icon('#30a46c', 'M16 8l8 8-8 8-8-8z'),
  } },
  { name: 'dotfiles', label: 'Dotfiles', files: { 'README.md': '# dotfiles\n' } },
  // A dark logo on a transparent background, which a dark theme must keep visible. Its own `subagent`
  // extension registers the tool the Sub-agents plugin does, so here Pi loads it and not the plugin.
  { name: 'night-shift', label: 'Night Shift', files: {
    'public/favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M20 4a12 12 0 1 0 8 20A10 10 0 0 1 20 4z" fill="#14141a"/></svg>',
    '.pi/extensions/subagent.ts': extension('project-subagent.ts'),
  } },
];

const EMPTY_EXTENSION = 'export default function () {}\n';

const writeHome = async (home) => {
  await writeFiles(join(home, '.pi/agent/extensions'), {
    'demo-dialog.ts': extension('demo-dialog.ts'),
    'demo-surface.ts': extension('demo-surface.ts'),
    'demo-controls.ts': extension('demo-controls.ts'),
    'demo-crew.ts': extension('demo-crew.ts', { CREW_RUNS }),
    'demo-board.ts': extension('demo-board.ts', { BOARD_DATA: BOARD, BOARD_PAGE: readFixture('release-board.html') }),
  });
  await writeFiles(home, {
    // A local package with one extension off, in a hidden folder so the Add folder dialog does not list it.
    '.pi-packages/review-kit/package.json': { name: 'review-kit', version: '1.0.0', keywords: ['pi-package'] },
    '.pi-packages/review-kit/extensions/checklist.ts': EMPTY_EXTENSION,
    '.pi-packages/review-kit/extensions/release-notes.ts': EMPTY_EXTENSION,
    // An installed npm package, one release behind the demo registry.
    '.pi/agent/npm/node_modules/@acme/pi-review-gate/package.json': {
      name: '@acme/pi-review-gate', version: '1.2.0', keywords: ['pi-package', 'pichamber'],
      pi: { extensions: ['./index.ts'] }, pichamber: { apiVersion: 1 },
    },
    '.pi/agent/npm/node_modules/@acme/pi-review-gate/index.ts': EMPTY_EXTENSION,
    '.pi/agent/settings.json': {
      packages: [
        'npm:@acme/pi-review-gate',
        { source: '../../.pi-packages/review-kit', extensions: ['-extensions/release-notes.ts'] },
      ],
    },
    // The file outside every project that the chat-file-link pages open.
    'renders/bake.glb': 'glTF',
    [EXTRA_FOLDER_FILE.path]: EXTRA_FOLDER_FILE.content,
  });
  // Folders for the Add folder dialog to list; home holds nothing else visible but renders.
  for (const name of ['api-gateway', 'design-notes', 'sandbox']) await mkdir(join(home, 'code', name), { recursive: true });
};

const projects = (home, repo, folderPath) => {
  const project = (path, label, extra) => ({ id: `path_${Buffer.from(path).toString('base64url')}`, path, label, ...extra });
  const sandbox = {
    mode: 'nono',
    allowHosts: ['registry.npmjs.org'],
    allowLocalPorts: [8080],
    extraFolders: [{ path: join(home, 'code/design-notes'), access: 'read' }],
  };
  return [
    project(repo, 'demo-repo'),
    ...FOLDERS.map(({ name, label }) => project(folderPath(name), label, name === 'night-shift' ? { sandbox } : {})),
  ];
};

const SNIPPETS = [
  ['ask-questions', 'Ask questions to reach a shared understanding.', 'Before you start, ask me the questions you need answered.'],
  ['delegate-exploration', 'Keep context lean. Subagents explore, you verify critical parts.', 'Delegate broad exploration to subagents and verify the critical parts yourself.'],
  ['review-diff', 'Review the current diff before committing.', 'Review the staged diff for bugs, missing tests, and unclear names.'],
];

/**
 * A Parakeet v2 install from the archives PiChamber downloaded before #344: a
 * version 1 manifest whose hashes are not the current pins, so Settings lists
 * it as installed from an older release. Nothing loads these files.
 */
const dictationModel = () => {
  const files = Object.fromEntries(['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']
    .map((name) => [name, `older ${name}\n`]));
  return {
    ...files,
    '.pichamber-stt-model.json': {
      version: 1,
      modelId: 'parakeet-tdt-0.6b-v2-int8',
      archiveSha256: '157c157bc51155e03e37d2466522a3a737dd9c72bb25f36eb18912964161e1ad',
      files: Object.entries(files).map(([path, content]) => (
        { path, size: content.length, sha256: createHash('sha256').update(content).digest('hex') }
      )),
    },
  };
};

const writeData = async (data, { home, repo, now, folderPath }) => {
  const listed = projects(home, repo, folderPath);
  const shelf = Object.values(SHELF);
  const stateById = (sessions, state) => Object.fromEntries(sessions.map(({ id }) => [id, state]));
  await writeFiles(data, {
    'runtime-state.json': { projects: listed, activeProjectId: listed[0].id, lastDirectory: repo },
    // The marketplace's featured list, as if just fetched.
    'pi/featured.json': { fetchedAt: now, list: FEATURED },
    'pi/plugins.json': { version: 1, enabled: { visuals: true, subagents: true }, state: {} },
    'pi/session-shelf.json': stateById(shelf.filter((session) => session.snooze), { snoozedUntil: now + 24 * 60 * 60 * 1000, snoozedAt: now }),
    'pi/session-archive.json': stateById(shelf.filter((session) => session.archived), now - 30 * 60 * 1000),
    'pi/snippets.json': {
      version: 1,
      snippets: SNIPPETS.map(([name, description, content], index) => (
        { id: `demo-snippet-${index + 1}`, name, description, content, aliases: [], scope: 'global', createdAt: now, updatedAt: now }
      )),
    },
  });
  await writeFiles(join(data, 'speech-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8'), dictationModel());
};

/** Safe to rerun: it replaces these four folders in `directory` and leaves anything else there alone. */
export const seed = async (directory) => {
  const [repo, folders, data, home] = ['repo', 'folders', 'data', 'home'].map((name) => resolve(directory, name));
  for (const path of [repo, folders, data, home]) await rm(path, { recursive: true, force: true });
  const now = Date.now();
  const folderPath = (name) => (name === 'repo' ? repo : join(folders, name));

  await writeRepo(repo);
  for (const { name, files } of FOLDERS) await writeFiles(join(folders, name), files);
  await writeHome(home);
  await writeSessions({ home, repo, now, folderPath });
  await writeData(data, { home, repo, now, folderPath });

  const registry = `http://127.0.0.1:${DEMO_NPM_PORT}`;
  console.log(`Seeded ${repo}
Start the dev server with HOME=${home} PICHAMBER_DATA_DIR=${data}
For the marketplace pages add PICHAMBER_NPM_REGISTRY_URL=${registry} PICHAMBER_NPM_DOWNLOADS_URL=${registry} PICHAMBER_FEATURED_URL=off PICHAMBER_SPEECH_MODELS_URL=${registry}`);
};
