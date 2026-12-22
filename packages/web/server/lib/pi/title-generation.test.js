import { describe, expect, it } from 'vitest';

import {
  createSessionTitleGenerator,
  parseTitleSettingsPayload,
  resolveTitleModel,
  titleConversation,
  titleSettingsFrom,
} from './title-generation.js';

const SMALL = { providerId: 'anthropic', modelId: 'claude-haiku-4-5' };
const BIG = { providerId: 'openai', modelId: 'gpt-5' };
const NOTE = '[Attachment /home/pichamber/.pi/attachments/pi-clipboard-0d81a3f2/report.pdf]';
const MAX_PROMPT = 8_000;

const user = (text) => ({ role: 'user', text });
const assistant = (text) => ({ role: 'assistant', text });

/** Title a conversation with a model that gives `answer`. */
const writeTitle = async (conversation, { answer = 'A title', currentTitle, model = SMALL } = {}) => {
  const asked = [];
  const generate = createSessionTitleGenerator({
    generate: async (request) => {
      asked.push(request);
      if (answer instanceof Error) throw answer;
      return { text: answer };
    },
    redact: (text) => text.replaceAll('/home/pichamber', '[hidden]'),
  });
  const outcome = await generate({ directory: '/work', conversation, currentTitle, model }).then((title) => ({ title }), (error) => ({ code: error.code }));
  return { ...outcome, asked, prompt: asked[0]?.prompt };
};

describe('what a title is written from', () => {
  it('is the text people and the model wrote, in order', () => {
    const messages = [
      { role: 'user', content: `First ask\n${NOTE}` },
      { role: 'user', content: NOTE },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'Hidden' }, { type: 'text', text: 'An answer' }, { type: 'toolCall', name: 'bash' }] },
      { role: 'toolResult', content: 'file list' },
      { role: 'user', content: [{ type: 'text', text: 'Second' }, { type: 'text', text: 'ask' }] },
    ];
    const rows = [user('First ask'), assistant('An answer'), user('Second ask')];
    expect(titleConversation({ messages })).toEqual(rows);
    const entries = [{ type: 'custom_message', content: 'An extension note' }, ...messages.map((message) => ({ type: 'message', message }))];
    expect(titleConversation({ entries })).toEqual(rows);
    expect(titleConversation()).toEqual([]);
  });

  it('is the first request alone, for a session without a title', async () => {
    const { asked, prompt, title } = await writeTitle([assistant('Hello'), user('Fix the login redirect'), assistant('Done'), user('Now the tests')]);
    expect(title).toBe('A title');
    // No hidden reasoning for a six-word label.
    expect(asked).toEqual([{ directory: '/work', model: SMALL, thinkingLevel: 'off', prompt }]);
    expect(prompt).toContain('<message>\nFix the login redirect\n</message>');
    expect(prompt).not.toMatch(/Hello|Done|Now the tests/);
  });

  it('is the first request and what followed, for another title than the current one', async () => {
    const { prompt } = await writeTitle([user('Fix the login'), assistant('Fixed it'), user('Now add tests')], { currentTitle: 'Login fix' });
    expect(prompt).toContain('<conversation>\nOriginal request:\nFix the login\n\nRecent conversation:\nAssistant: Fixed it\n\nUser: Now add tests\n</conversation>');
    expect(prompt).toContain('Current title: Login fix\nReply with only a different title.');
    const { prompt: short } = await writeTitle([user('Only ask')], { currentTitle: 'Old' });
    expect(short).toContain('<conversation>\nOriginal request:\nOnly ask\n</conversation>');
  });

  it('is cut to a fixed size, the oldest turns first and never inside a character', async () => {
    const { prompt: first } = await writeTitle([user('x'.repeat(9_000))]);
    expect(first.match(/x{100,}/)[0]).toHaveLength(MAX_PROMPT - 1);

    const turns = Array.from({ length: 40 }, (_, index) => assistant(`turn-${index} ${'y'.repeat(400)}`));
    const { prompt } = await writeTitle([user('o'.repeat(3_000)), ...turns], { currentTitle: 'Old' });
    expect(prompt.length).toBeLessThanOrEqual(MAX_PROMPT);
    expect(prompt).toContain('turn-39');
    expect(prompt).not.toContain('turn-0 ');
    expect(prompt.match(/o{100,}/)[0]).toHaveLength(1_999);

    for (const padding of ['', 'a']) {
      const { prompt: emoji } = await writeTitle([user(`${padding}${'😀'.repeat(5_000)}`), user(`${'😀'.repeat(5_000)}${padding}`)], { currentTitle: 'Old' });
      expect(emoji.isWellFormed()).toBe(true);
    }
  });
});

it.each([
  ['quotes', '"Fix the login"', 'Fix the login'],
  ['curly quotes and space', '  “Fix the login.” ', 'Fix the login.'],
  ['line breaks', 'A\tB\nC', 'A B C'],
  ['a long answer', 'y'.repeat(150), `${'y'.repeat(50)}…`],
  ['a long answer of emoji', `a${'😀'.repeat(40)}`, `a${'😀'.repeat(24)}…`],
  ['an attachment path', 'Read /home/pichamber/a.pdf', 'Read [hidden]/a.pdf'],
])('cleans %s from an answer', async (_case, answer, title) => {
  expect((await writeTitle([user('Ask')], { answer })).title).toBe(title);
});

it.each([
  ['no model', [user('Ask')], { model: null }, 'SMALL_MODEL_UNCONFIGURED', 0],
  ['nothing the user wrote', [assistant('Hi')], { currentTitle: 'Old' }, 'INVALID_SESSION', 0],
  ['an empty answer', [user('Ask')], { answer: ' "" ' }, 'SMALL_MODEL_FAILED', 1],
  ['no answer', [user('Ask')], { answer: null }, 'SMALL_MODEL_FAILED', 1],
  ['a model that fails', [user('Ask')], { answer: Object.assign(new Error(), { code: 'SMALL_MODEL_TIMEOUT' }) }, 'SMALL_MODEL_TIMEOUT', 1],
])('writes no title with %s', async (_case, conversation, options, code, calls) => {
  const outcome = await writeTitle(conversation, options);
  expect([outcome.code, outcome.asked.length]).toEqual([code, calls]);
});

it.each([
  [null, true, null],
  [[], true, null],
  [{ autoGenerateTitles: false }, false, null],
  [{ autoGenerateTitles: 'yes' }, true, null],
  [{ smallModel: SMALL, defaultModel: BIG }, true, SMALL],
  // Not the default for new sessions: the session's own model writes it.
  [{ defaultModel: BIG }, true, null],
])('reads the saved settings %j', (saved, autoGenerateTitles, model) => {
  const settings = titleSettingsFrom(saved);
  expect(settings).toEqual({ autoGenerateTitles, model });
  expect(parseTitleSettingsPayload(settings)).toEqual(settings);
  expect(resolveTitleModel({ settings, sessionModel: BIG })).toEqual(model ?? BIG);
  expect(resolveTitleModel({ settings, sessionModel: null })).toEqual(model);
});

it.each([null, { autoGenerateTitles: 'yes', model: null }, { autoGenerateTitles: true }, { autoGenerateTitles: true, model: { providerId: '' } }])(
  'refuses pushed settings %j',
  (payload) => expect(parseTitleSettingsPayload(payload)).toBeNull(),
);
