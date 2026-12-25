/** Issue-template listing (markdown only; YAML forms skipped). See DOCUMENTATION.md. */

import { createRepoCache } from './repo-cache.js';
import { mapInBatches } from './repo-items.js';

const TEMPLATES_TTL_MS = 5 * 60_000;
const MAX_TEMPLATES = 20;
const READ_CONCURRENCY = 4;
const MAX_TEMPLATE_CHARS = 20_000;
const TEMPLATE_DIR = '.github/ISSUE_TEMPLATE';
const LEGACY_TEMPLATE_FILES = ['.github/ISSUE_TEMPLATE.md', '.github/issue_template.md'];

/**
 * Splits the leading YAML front matter (`---` … `---`) off, so template
 * metadata never lands in a new issue body.
 */
const splitFrontMatter = (text) => {
  const [whole = '', meta = ''] = /^---([\s\S]*?)\n---(?:\r?\n)?/.exec(text) ?? [];
  return { meta, body: text.slice(whole.length) };
};

/** The front matter's `name:`, else the file name in words. */
const displayName = (filename, meta) => {
  const named = /^name\s*:\s*(.+?)\s*$/m.exec(meta)?.[1].replace(/^['"]|['"]$/g, '').trim();
  const base = filename.replace(/\.md$/i, '');
  return named || base.replace(/[-_]+/g, ' ').trim() || base;
};

const toTemplate = (filename, file) => {
  const text = file?.encoding === 'base64' ? Buffer.from(String(file.content), 'base64').toString('utf8') : '';
  const { meta, body } = splitFrontMatter(text);
  const omitted = body.length - MAX_TEMPLATE_CHARS;
  return {
    filename,
    name: displayName(filename, meta),
    body: omitted > 0 ? `${body.slice(0, MAX_TEMPLATE_CHARS)}…[truncated ${omitted} chars]` : body,
    truncated: omitted > 0,
  };
};

export const createTemplatesService = ({ client }) => {
  const cache = createRepoCache({ ttlMs: TEMPLATES_TTL_MS, maxEntries: 200 });

  const read = (credential, repo, path) => client.repoRequest(credential, repo, path, 'issue templates');
  /** What is at `path`, or null when GitHub shows nothing there. */
  const readContents = (credential, repo, path) => read(credential, repo, `/contents/${path}`).catch((error) => {
    if (error?.reason === 'no-access') return null;
    throw error;
  });

  const findTemplateFiles = async (credential, repo) => {
    const entries = await readContents(credential, repo, TEMPLATE_DIR);
    if (Array.isArray(entries)) {
      return entries.filter((entry) => entry?.type === 'file' && /\.md$/i.test(entry.name) && typeof entry.path === 'string');
    }
    for (const path of LEGACY_TEMPLATE_FILES) {
      if ((await readContents(credential, repo, path))?.type === 'file') return [{ name: path.split('/').pop(), path }];
    }
    // GitHub answers the same for "missing" and "forbidden". One repository
    // lookup tells them apart: readable means it just has no templates.
    await read(credential, repo, '');
    return [];
  };

  return {
    listIssueTemplates: (credential, repo) => cache.read(credential, repo, 'templates', async () => {
      const files = await findTemplateFiles(credential, repo);
      // One unreadable template must not erase the readable ones.
      const templates = await mapInBatches(files.slice(0, MAX_TEMPLATES), READ_CONCURRENCY, ({ name, path }) => (
        read(credential, repo, `/contents/${path}`).then((file) => toTemplate(name, file), () => null)
      ));
      return { templates: templates.filter(Boolean), truncated: files.length > MAX_TEMPLATES || undefined };
    }),
    invalidate: cache.invalidate,
  };
};
