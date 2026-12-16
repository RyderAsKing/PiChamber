import { afterEach, describe, expect, it } from 'vitest';

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SESSION_TITLE_MAX_CHARS,
  TITLE_PROMPT_SOURCE_MAX_CHARS,
  buildTitlePrompt,
  createSessionTitleGenerator,
  promptSourceText,
  readPiChamberTitleSettings,
  sanitizeSessionTitle,
} from './title-generation.js';

const SMALL_MODEL = { providerId: 'anthropic', modelId: 'claude-haiku-4-5' };
const DEFAULT_MODEL = { providerId: 'openai', modelId: 'gpt-5' };

const writeSettings = async (dataDir, contents) => {
  await mkdir(join(dataDir, 'pi'), { recursive: true });
  await writeFile(join(dataDir, 'pi', 'settings.json'), JSON.stringify(contents), 'utf8');
};

describe('title prompt source', () => {
  it('takes the newest user message with text, not an assistant answer or a note', () => {
    const entries = [
      { type: 'message', message: { role: 'user', content: 'Oldest ask' } },
      { type: 'message', message: { role: 'user', content: '   ' } },
      { type: 'message', message: { role: 'user', content: 'Newest ask' } },
      { type: 'message', message: { role: 'assistant', content: 'An answer' } },
      { type: 'custom_message', customType: 'note', content: 'An extension note' },
    ];
    expect(promptSourceText({ entries })).toBe('Newest ask');
  });

  it('joins a user message stored as content parts', () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'One part' }, { type: 'text', text: 'Two' }] }];
    expect(promptSourceText({ messages })).toBe('One part Two');
  });

  it('drops an attachment note that only carries a clipboard path', () => {
    const note = '[Attachment /home/pichamber/.pi/attachments/pi-clipboard-0d81a3f2-4b6c-4a55-9c1e-7f2b9a1c3d4e/report.pdf]';
    const messages = [{ role: 'user', content: `Read this\n${note}` }];
    expect(promptSourceText({ messages })).toBe('Read this');
    expect(promptSourceText({ messages: [{ role: 'user', content: note }] })).toBe('');
  });

  it('is empty when the session holds no user text', () => {
    expect(promptSourceText()).toBe('');
    expect(promptSourceText({ messages: [] })).toBe('');
    expect(promptSourceText({ entries: [{ type: 'message', message: { role: 'assistant', content: 'Hi' } }] })).toBe('');
  });

  it('caps how much of one prompt reaches the model', () => {
    const prompt = buildTitlePrompt('x'.repeat(TITLE_PROMPT_SOURCE_MAX_CHARS + 500));
    expect(prompt).toContain('x'.repeat(TITLE_PROMPT_SOURCE_MAX_CHARS));
    expect(prompt).not.toContain('x'.repeat(TITLE_PROMPT_SOURCE_MAX_CHARS + 1));
  });

  it('asks for a title, never for the task', () => {
    const prompt = buildTitlePrompt('Fix the login redirect');
    expect(prompt).toContain('Write a short title');
    expect(prompt).toContain('Fix the login redirect');
    expect(buildTitlePrompt(undefined)).not.toContain('undefined');
  });
});

describe('title sanitizing', () => {
  it('redacts attachment paths when a redactor is supplied', () => {
    const note = 'Report [Attachment /home/pichamber/.pi/attachments/pi-clipboard-0d81a3f2-4b6c-4a55-9c1e-7f2b9a1c3d4e/report.pdf] ready';
    const title = sanitizeSessionTitle(note, {
      redact: (value) => value.replace(/\/home\/pichamber\/\.pi\/attachments\/\S+/g, '[redacted]'),
    });
    expect(title).not.toContain('/home/pichamber');
    expect(title).toContain('[redacted]');
  });

  it('strips quotes and surrounding decoration a model adds anyway', () => {
    expect(sanitizeSessionTitle('"Fix the login"')).toBe('Fix the login');
    expect(sanitizeSessionTitle('“Fix the login.”')).toBe('Fix the login.');
    expect(sanitizeSessionTitle('  Fix the login  ')).toBe('Fix the login');
  });

  it('collapses control characters and whitespace runs', () => {
    expect(sanitizeSessionTitle('A\tB\nC')).toBe('A B C');
  });

  it('caps a long answer with the shared title ellipsis, never past it', () => {
    const title = sanitizeSessionTitle('y'.repeat(SESSION_TITLE_MAX_CHARS * 3));
    expect(title).toHaveLength(SESSION_TITLE_MAX_CHARS + 1);
    expect(title.endsWith('…')).toBe(true);
  });

  it('returns nothing usable as empty, so a bad answer cannot erase a title', () => {
    expect(sanitizeSessionTitle('   ')).toBe('');
    expect(sanitizeSessionTitle('""')).toBe('');
    expect(sanitizeSessionTitle(undefined)).toBe('');
    expect(sanitizeSessionTitle(null)).toBe('');
  });
});

describe('title settings', () => {
  const dirs = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  const makeDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pichamber-title-settings-'));
    dirs.push(dir);
    return dir;
  };

  it('is off with no model when there is no settings file', async () => {
    expect(await readPiChamberTitleSettings({ dataDir: await makeDir() }))
      .toEqual({ autoGenerateTitles: false, model: null });
  });

  it('is off with no model when the file holds none of the fields', async () => {
    const dataDir = await makeDir();
    await writeSettings(dataDir, { version: 1, theme: 'dark' });
    expect(await readPiChamberTitleSettings({ dataDir })).toEqual({ autoGenerateTitles: false, model: null });
  });

  it('reads the switch and prefers the small model', async () => {
    const dataDir = await makeDir();
    await writeSettings(dataDir, { version: 1, autoGenerateTitles: true, smallModel: SMALL_MODEL, defaultModel: DEFAULT_MODEL });
    expect(await readPiChamberTitleSettings({ dataDir })).toEqual({ autoGenerateTitles: true, model: SMALL_MODEL });
  });

  it('falls back to the default model when no small model is chosen', async () => {
    const dataDir = await makeDir();
    await writeSettings(dataDir, { version: 1, autoGenerateTitles: true, defaultModel: DEFAULT_MODEL });
    expect(await readPiChamberTitleSettings({ dataDir })).toEqual({ autoGenerateTitles: true, model: DEFAULT_MODEL });
  });

  it('treats a non-boolean switch as off rather than failing', async () => {
    const dataDir = await makeDir();
    await writeSettings(dataDir, { version: 1, autoGenerateTitles: 'yes' });
    expect(await readPiChamberTitleSettings({ dataDir })).toEqual({ autoGenerateTitles: false, model: null });
  });

  it('survives an unreadable settings file', async () => {
    const dataDir = await makeDir();
    await mkdir(join(dataDir, 'pi'), { recursive: true });
    await writeFile(join(dataDir, 'pi', 'settings.json'), '{not json', 'utf8');
    expect(await readPiChamberTitleSettings({ dataDir })).toEqual({ autoGenerateTitles: false, model: null });
  });
});

describe('title generation calls', () => {
  const noSettings = async () => ({ autoGenerateTitles: true, model: SMALL_MODEL });

  it('refuses without a model, and never calls the generator', async () => {
    const calls = [];
    const generateTitle = createSessionTitleGenerator({
      readSettings: async () => ({ autoGenerateTitles: true, model: null }),
      generate: async (request) => { calls.push(request); return { text: 'A title' }; },
    });
    await expect(generateTitle({ directory: '/srv/app', sourceText: 'Fix the login redirect' }))
      .rejects.toMatchObject({ code: 'SMALL_MODEL_UNCONFIGURED' });
    expect(calls).toEqual([]);
  });

  it('passes the model, the folder and the prompt source through', async () => {
    const calls = [];
    const generateTitle = createSessionTitleGenerator({
      readSettings: noSettings,
      generate: async (request) => { calls.push(request); return { text: 'Fix login redirect' }; },
    });
    expect(await generateTitle({ directory: '/srv/app', sourceText: 'Fix the login redirect' })).toBe('Fix login redirect');
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toEqual(SMALL_MODEL);
    expect(calls[0].directory).toBe('/srv/app');
    expect(calls[0].prompt).toContain('Fix the login redirect');
  });

  it('fails when the model returns nothing usable', async () => {
    const generateTitle = createSessionTitleGenerator({
      readSettings: noSettings,
      generate: async () => ({ text: '   ' }),
    });
    await expect(generateTitle({ directory: '/srv/app', sourceText: 'Fix it' }))
      .rejects.toMatchObject({ code: 'SMALL_MODEL_FAILED' });
  });

  it('lets a generator failure through with its own code', async () => {
    const generateTitle = createSessionTitleGenerator({
      readSettings: noSettings,
      generate: async () => {
        const error = new Error('Small-model generation timed out');
        error.code = 'SMALL_MODEL_TIMEOUT';
        throw error;
      },
    });
    await expect(generateTitle({ directory: '/srv/app', sourceText: 'Fix it' }))
      .rejects.toMatchObject({ code: 'SMALL_MODEL_TIMEOUT' });
  });
});