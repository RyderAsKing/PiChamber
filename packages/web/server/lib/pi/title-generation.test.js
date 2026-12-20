import { describe, expect, it } from 'vitest';

import {
  SESSION_TITLE_MAX_CHARS,
  TITLE_CONTEXT_MAX_CHARS,
  TITLE_FIRST_MESSAGE_MAX_CHARS,
  buildTitlePrompt,
  createSessionTitleGenerator,
  titleConversation,
  parseTitleSettingsPayload,
  resolveTitleModel,
  titleSettingsFrom,
  sanitizeSessionTitle,
} from './title-generation.js';

const SMALL_MODEL = { providerId: 'anthropic', modelId: 'claude-haiku-4-5' };
const DEFAULT_MODEL = { providerId: 'openai', modelId: 'gpt-5' };


describe('title conversation', () => {
  it('keeps user and assistant text in order, without notes, thinking, or tool calls', () => {
    const entries = [
      { type: 'message', message: { role: 'user', content: 'First ask' } },
      { type: 'message', message: { role: 'user', content: '   ' } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Hidden reasoning' },
            { type: 'text', text: 'An answer' },
            { type: 'toolCall', name: 'bash', arguments: { command: 'ls' } },
          ],
        },
      },
      { type: 'message', message: { role: 'toolResult', content: 'file list' } },
      { type: 'custom_message', customType: 'note', content: 'An extension note' },
      { type: 'message', message: { role: 'user', content: 'Second ask' } },
    ];
    expect(titleConversation({ entries })).toEqual([
      { role: 'user', text: 'First ask' },
      { role: 'assistant', text: 'An answer' },
      { role: 'user', text: 'Second ask' },
    ]);
  });

  it('joins a user message stored as content parts', () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'One part' }, { type: 'text', text: 'Two' }] }];
    expect(titleConversation({ messages })).toEqual([{ role: 'user', text: 'One part Two' }]);
  });

  it('drops an attachment note that only carries a clipboard path', () => {
    const note = '[Attachment /home/pichamber/.pi/attachments/pi-clipboard-0d81a3f2-4b6c-4a55-9c1e-7f2b9a1c3d4e/report.pdf]';
    expect(titleConversation({ messages: [{ role: 'user', content: `Read this\n${note}` }] }))
      .toEqual([{ role: 'user', text: 'Read this' }]);
    expect(titleConversation({ messages: [{ role: 'user', content: note }] })).toEqual([]);
  });

  it('is empty without messages', () => {
    expect(titleConversation()).toEqual([]);
    expect(titleConversation({ messages: [] })).toEqual([]);
  });
});

describe('title prompt', () => {
  it('titles a session without a current title from its first message alone', () => {
    const prompt = buildTitlePrompt({
      conversation: [
        { role: 'user', text: 'Fix the login redirect' },
        { role: 'assistant', text: 'Done' },
        { role: 'user', text: 'Now the tests' },
      ],
    });
    expect(prompt).toContain('Write a short title');
    expect(prompt).toContain('<message>\nFix the login redirect\n</message>');
    expect(prompt).not.toContain('Now the tests');
    expect(prompt).not.toContain('Done');
    expect(prompt).toContain('Reply with only the title.');
  });

  it('starts from the first user message even when an assistant row comes first', () => {
    const prompt = buildTitlePrompt({ conversation: [{ role: 'assistant', text: 'Hello' }, { role: 'user', text: 'Ask' }] });
    expect(prompt).toContain('<message>\nAsk\n</message>');
  });

  it('caps a first message at the context budget', () => {
    const prompt = buildTitlePrompt({ conversation: [{ role: 'user', text: 'x'.repeat(TITLE_CONTEXT_MAX_CHARS + 500) }] });
    expect(prompt).toContain('x'.repeat(TITLE_CONTEXT_MAX_CHARS - 1));
    expect(prompt).not.toContain('x'.repeat(TITLE_CONTEXT_MAX_CHARS));
  });

  it('regenerates from the original request and the recent conversation, against the current title', () => {
    const prompt = buildTitlePrompt({
      currentTitle: 'Login redirect fix',
      conversation: [
        { role: 'user', text: 'Fix the login redirect' },
        { role: 'assistant', text: 'Fixed it in auth.ts' },
        { role: 'user', text: 'Now add tests for it' },
      ],
    });
    expect(prompt).toContain('<conversation>\nOriginal request:\nFix the login redirect\n\nRecent conversation:\n'
      + 'Assistant: Fixed it in auth.ts\n\nUser: Now add tests for it\n</conversation>');
    expect(prompt).toContain('Current title: Login redirect fix\nReply with only a different title.');
  });

  it('sends only the original request when nothing followed it', () => {
    const prompt = buildTitlePrompt({ currentTitle: 'Old', conversation: [{ role: 'user', text: 'Only ask' }] });
    expect(prompt).toContain('<conversation>\nOriginal request:\nOnly ask\n</conversation>');
    expect(prompt).not.toContain('Recent conversation');
  });

  it('bounds a regeneration: the original request is capped and the oldest turns are cut first', () => {
    const conversation = [{ role: 'user', text: 'o'.repeat(TITLE_FIRST_MESSAGE_MAX_CHARS + 100) }];
    for (let index = 0; index < 40; index += 1) {
      conversation.push({ role: index % 2 ? 'user' : 'assistant', text: `turn-${index} ${'y'.repeat(400)}` });
    }
    const prompt = buildTitlePrompt({ currentTitle: 'Old', conversation });
    expect(prompt.length).toBeLessThanOrEqual(TITLE_CONTEXT_MAX_CHARS);
    expect(prompt).toContain('o'.repeat(TITLE_FIRST_MESSAGE_MAX_CHARS - 1));
    expect(prompt).not.toContain('o'.repeat(TITLE_FIRST_MESSAGE_MAX_CHARS));
    expect(prompt).toContain('turn-39');
    expect(prompt).not.toContain('turn-0 ');
  });

  it('never splits a surrogate pair when it cuts', () => {
    const conversation = [{ role: 'user', text: 'Start' }, { role: 'user', text: '😀'.repeat(TITLE_CONTEXT_MAX_CHARS) }];
    const prompt = buildTitlePrompt({ currentTitle: 'Old', conversation });
    expect(prompt).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('is empty without user text', () => {
    expect(buildTitlePrompt()).toBe('');
    expect(buildTitlePrompt({ conversation: [{ role: 'assistant', text: 'Hi' }], currentTitle: 'Old' })).toBe('');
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
  it('is on with no model by default', () => {
    expect(titleSettingsFrom({ version: 1, theme: 'dark' })).toEqual({ autoGenerateTitles: true, model: null });
    expect(titleSettingsFrom(null)).toEqual({ autoGenerateTitles: true, model: null });
    expect(titleSettingsFrom([])).toEqual({ autoGenerateTitles: true, model: null });
  });

  it('is off only when the user turned it off', () => {
    expect(titleSettingsFrom({ version: 1, autoGenerateTitles: false })).toEqual({ autoGenerateTitles: false, model: null });
  });

  it('reads the switch and prefers the small model', () => {
    expect(titleSettingsFrom({ version: 1, autoGenerateTitles: true, smallModel: SMALL_MODEL, defaultModel: DEFAULT_MODEL }))
      .toEqual({ autoGenerateTitles: true, model: SMALL_MODEL });
  });

  // With no small model picked, a title uses the session's own model, not the
  // default for new sessions (resolveTitleModel below).
  it('has no model when no small model is picked, even with a default model', () => {
    expect(titleSettingsFrom({ version: 1, defaultModel: DEFAULT_MODEL })).toEqual({ autoGenerateTitles: true, model: null });
  });

  it('treats a non-boolean switch as the default rather than failing', () => {
    expect(titleSettingsFrom({ version: 1, autoGenerateTitles: 'yes' })).toEqual({ autoGenerateTitles: true, model: null });
  });
});

describe('resolveTitleModel', () => {
  it('uses the picked small model over the session model', () => {
    expect(resolveTitleModel({ settings: { model: SMALL_MODEL }, sessionModel: DEFAULT_MODEL })).toEqual(SMALL_MODEL);
  });

  it('uses the session model when no small model is picked', () => {
    expect(resolveTitleModel({ settings: { model: null }, sessionModel: DEFAULT_MODEL })).toEqual(DEFAULT_MODEL);
  });

  it('has no model when neither is known', () => {
    expect(resolveTitleModel({ settings: { model: null }, sessionModel: null })).toBeNull();
  });
});

describe('title generation calls', () => {
  it('refuses without a model, and never calls the generator', async () => {
    const calls = [];
    const generateTitle = createSessionTitleGenerator({
      generate: async (request) => { calls.push(request); return { text: 'A title' }; },
    });
    await expect(generateTitle({ directory: '/srv/app', conversation: [{ role: 'user', text: 'Fix the login redirect' }], model: null }))
      .rejects.toMatchObject({ code: 'SMALL_MODEL_UNCONFIGURED' });
    expect(calls).toEqual([]);
  });

  it('passes the model, the folder and the prompt source through', async () => {
    const calls = [];
    const generateTitle = createSessionTitleGenerator({
      generate: async (request) => { calls.push(request); return { text: 'Fix login redirect' }; },
    });
    expect(await generateTitle({ directory: '/srv/app', conversation: [{ role: 'user', text: 'Fix the login redirect' }], model: SMALL_MODEL })).toBe('Fix login redirect');
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toEqual(SMALL_MODEL);
    // No hidden reasoning for a six-word label.
    expect(calls[0].thinkingLevel).toBe('off');
    expect(calls[0].directory).toBe('/srv/app');
    expect(calls[0].prompt).toContain('Fix the login redirect');
  });

  it('asks for a different title when the session already has one', async () => {
    const calls = [];
    const generateTitle = createSessionTitleGenerator({
      generate: async (request) => { calls.push(request); return { text: 'Login tests' }; },
    });
    await generateTitle({
      directory: '/srv/app',
      conversation: [{ role: 'user', text: 'Fix the login redirect' }, { role: 'user', text: 'Add tests' }],
      currentTitle: 'Login redirect fix',
      model: SMALL_MODEL,
    });
    expect(calls[0].prompt).toContain('User: Add tests');
    expect(calls[0].prompt).toContain('Current title: Login redirect fix');
  });

  it('rejects a conversation without user text before calling the model', async () => {
    const calls = [];
    const generateTitle = createSessionTitleGenerator({ generate: async (request) => { calls.push(request); return { text: 'x' }; } });
    await expect(generateTitle({ directory: '/srv/app', conversation: [], model: SMALL_MODEL }))
      .rejects.toMatchObject({ code: 'INVALID_SESSION' });
    expect(calls).toHaveLength(0);
  });

  it('fails when the model returns nothing usable', async () => {
    const generateTitle = createSessionTitleGenerator({
      generate: async () => ({ text: '   ' }),
    });
    await expect(generateTitle({ directory: '/srv/app', conversation: [{ role: 'user', text: 'Fix it' }], model: SMALL_MODEL }))
      .rejects.toMatchObject({ code: 'SMALL_MODEL_FAILED' });
  });

  it('lets a generator failure through with its own code', async () => {
    const generateTitle = createSessionTitleGenerator({
      generate: async () => {
        const error = new Error('Small-model generation timed out');
        error.code = 'SMALL_MODEL_TIMEOUT';
        throw error;
      },
    });
    await expect(generateTitle({ directory: '/srv/app', conversation: [{ role: 'user', text: 'Fix it' }], model: SMALL_MODEL }))
      .rejects.toMatchObject({ code: 'SMALL_MODEL_TIMEOUT' });
  });
});

describe('parseTitleSettingsPayload', () => {
  it('accepts the shape the server pushes', () => {
    expect(parseTitleSettingsPayload({ autoGenerateTitles: true, model: { providerId: 'a', modelId: 'b' } }))
      .toEqual({ autoGenerateTitles: true, model: { providerId: 'a', modelId: 'b' } });
    expect(parseTitleSettingsPayload({ autoGenerateTitles: false, model: null })).toEqual({ autoGenerateTitles: false, model: null });
  });

  it('rejects anything else', () => {
    expect(parseTitleSettingsPayload(null)).toBeNull();
    expect(parseTitleSettingsPayload({ autoGenerateTitles: 'yes', model: null })).toBeNull();
    expect(parseTitleSettingsPayload({ autoGenerateTitles: true, model: { providerId: '' } })).toBeNull();
    expect(parseTitleSettingsPayload({ autoGenerateTitles: true })).toBeNull();
  });
});
