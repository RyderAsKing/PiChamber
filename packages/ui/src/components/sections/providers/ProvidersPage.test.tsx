import { mount, setGlobal, settle, wholePage } from '@/test-kit/page';
import { pass } from '@/test-kit/clock';
import type { PiProviderLoginState, PiProviderModelsConfig, PiProviderSetModelsInput } from '@/lib/pi/protocol';
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Body = Record<string, unknown>;
type Model = PiProviderModelsConfig['models'][number];
type Provider = { id: string; label: string; authenticated: boolean; models: Model[] };

const model = (providerId: string, id: string, rest: Partial<Model> = {}): Model => ({ id, providerId, ...rest });
const REDIRECT = 'http://127.0.0.1:1455/auth/callback';

/** Pi's providers behind a PiChamber server: the ones it knows, their saved configuration, and one sign-in at a time. */
class Pi {
  isDown = false;
  /** Active sessions keep Pi from loading a change. */
  isDeferred = false;
  /** Pi's refusal of the next change. */
  refusal = '';
  providers: Provider[] = [
    { id: 'zed', label: 'Zed', authenticated: false, models: [model('zed', 'z-1')] },
    { id: 'acme', label: 'Acme', authenticated: true, models: [
      model('acme', 'swift', { label: 'Swift', supportsThinking: true, thinkingLevels: ['off', 'low', 'high'], contextWindow: 64_000 }), model('acme', 'slow'),
    ] },
    { id: 'big', label: 'Big', authenticated: false, models: Array.from({ length: 100 }, (_, index) => model('big', `m-${index}`)) },
  ];
  configs: Record<string, PiProviderModelsConfig> = {};
  saved: PiProviderSetModelsInput[] = [];
  keys: Record<string, string> = {};
  thinking: Record<string, string> = {};
  login: PiProviderLoginState | null = null;
  replies: string[] = [];

  answer(method: string, path: string, body: Body): unknown {
    if (this.isDown) return Response.json({ error: { code: 'DAEMON_REQUEST_FAILED' } }, { status: 500 });
    if (path.startsWith('/api/pi/settings')) {
      for (const [key, level] of Object.entries(body.defaultThinkingByModel ?? {})) {
        if (level === null) delete this.thinking[key];
        else this.thinking[key] = level as string;
      }
      return { pi: {}, pichamber: { defaultThinkingByModel: this.thinking } };
    }
    const [, id, action, loginId, respond] = /^\/api\/pi\/providers(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path) ?? [];
    if (!id || id === 'refresh') return { providers: this.providers };
    if (method !== 'GET' && this.refusal) return Response.json({ error: { code: this.refusal, message: this.refusal } }, { status: 409 });
    const deferred = this.isDeferred ? { deferred: true } : {};
    switch (`${method} ${action}`) {
      case 'GET config': return { config: this.configs[id] ?? null };
      case 'PUT models': {
        const input = body as unknown as PiProviderSetModelsInput;
        this.saved.push(input);
        this.configure(input);
        return { config: this.configs[id], ...deferred };
      }
      case 'POST models': {
        const added = model(id, body.id as string, body);
        this.configs[id]?.models.push(added);
        if (!this.isDeferred) this.provider(id).models.push(added);
        this.added = body;
        return { config: this.configs[id] ?? null, ...deferred };
      }
      case 'POST login':
        if (body.type === 'api_key') this.finish(id, body.apiKey as string);
        else if (respond) { this.replies.push(body.value as string); this.finish(id, body.value as string); }
        else if (!loginId) return { login: this.login };
        return { login: { id: 'l1', providerId: id, state: 'complete' } };
      case 'GET login': return { login: this.login };
      case 'POST logout': this.provider(id).authenticated = false; return { ok: true };
      default: return new Response('', { status: 404 });
    }
  }

  added: unknown;
  provider(id: string) { return this.providers.find((provider) => provider.id === id)!; }
  /** What Pi reads back from a saved provider: never its key or its headers. */
  configure({ providerId, label, baseUrl, api, models }: PiProviderSetModelsInput) {
    this.configs[providerId] = { providerId, label, baseUrl, api, models };
    const known = this.provider(providerId);
    if (known) Object.assign(known, { label, models });
    else this.providers.push({ id: providerId, label, authenticated: false, models });
  }
  finish(id: string, key: string) {
    this.keys[id] = key;
    this.provider(id).authenticated = true;
    this.login = { id: 'l1', providerId: id, state: 'complete' };
  }
}

let pi: Pi;
const toasts: string[] = [];
const say = (text: string) => toasts.push(text);
mock.module('@/components/ui', () => ({ toast: { success: say, error: say, info: say, message: say } }));
mock.module('@/hooks/useProviderLogo', () => ({ useProviderLogo: () => ({ src: null, onError: () => {}, hasLogo: false }) }));
setGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input), 'http://127.0.0.1');
  const answer = pi.answer(init.method ?? 'GET', pathname, init.body ? JSON.parse(String(init.body)) as Body : {});
  return answer instanceof Response ? answer : Response.json(answer);
});

const { ProvidersPage } = await import('./ProvidersPage');
const { usePiProviderSelectionStore } = await import('@/lib/pi/provider-selection');
const { useUIStore } = await import('@/stores/useUIStore');

const open = async (provider: string | null = null) => {
  usePiProviderSelectionStore.setState({ selectedProviderId: provider });
  await mount(<ProvidersPage />);
  await settle();
};
const press = async (name: string) => { await wholePage.click(name); await settle(); };
const submit = async () => { await wholePage.fire(wholePage.select('form').at(-1)!, 'submit'); await settle(); };
const fill = async (fields: Record<string, string>) => {
  for (const [name, value] of Object.entries(fields)) await wholePage.type(name, value);
};
/** The n-th field with this label: a control names its label through `for`. */
const field = (label: string, index = 0) => {
  const found = wholePage.select('label').filter((element) => element.textContent === label && element.getAttribute('for'))[index];
  return wholePage.select(`#${found.getAttribute('for')}`)[0];
};
const pick = async (name: Parameters<typeof wholePage.pick>[0], option: string) => { await wholePage.pick(name, option); await settle(); };
const cards = () => wholePage.select('button').map((button) => button.getAttribute('aria-label') ?? '').filter((label) => label.includes(' provider, '));
const DETAILS = { 'Provider ID': ' my-box ', 'Display name': ' My box ', 'Base URL': ' https://box.example/v1 ', 'API key': ' sk-1 ' };

beforeEach(() => {
  pi = new Pi();
  toasts.length = 0;
  useUIStore.setState({ hiddenModels: [] });
});

describe('browsing', () => {
  test('connected providers come first, then by name, and search narrows them by name or ID', async () => {
    await open();
    expect(cards()).toEqual(['Acme provider, 2 models, authenticated', 'Big provider, 100 models', 'Zed provider, 1 model']);
    await fill({ 'Search providers': ' ZED ' });
    expect(cards()).toEqual(['Zed provider, 1 model']);
    await fill({ 'Search providers': 'nothing' });
    expect(wholePage.text()).toContain('No providers match “nothing”.');
    await press('Clear search');
    expect(cards()).toHaveLength(3);
  });

  test('a server that does not answer can be asked again, and a failed refresh keeps the list', async () => {
    pi.isDown = true;
    await open();
    expect(wholePage.text()).toContain('Providers are unavailable.');
    pi.isDown = false;
    await press('Retry');
    expect(cards()).toHaveLength(3);
    pi.isDown = true;
    await press('Refresh providers');
    expect(cards()).toHaveLength(3);
    expect(wholePage.text()).toContain('Refresh failed. Showing the last list.');
  });

  test('a Pi without providers offers to add one', async () => {
    pi.providers = [];
    await open();
    expect(wholePage.text()).toContain('No providers');
    await press('Add custom provider');
    expect(wholePage.has('Save provider')).toBe(true);
  });
});

describe('one provider', () => {
  test('its models show 80 at a time', async () => {
    await open('big');
    expect(wholePage.has('m-79')).toBe(true);
    expect(wholePage.has('m-80')).toBe(false);
    await wholePage.click(wholePage.select('button').find((button) => button.textContent.startsWith('Show 20 more'))!);
    expect(wholePage.has('m-99')).toBe(true);
  });

  test('models are hidden from the pickers one by one or together, only this provider\'s', async () => {
    const hidden = () => useUIStore.getState().hiddenModels.map(({ providerID, modelID }) => `${providerID}/${modelID}`);
    useUIStore.setState({ hiddenModels: [{ providerID: 'zed', modelID: 'z-1' }] });
    await open('acme');
    await wholePage.click('Hide model from pickers');
    expect(hidden().sort()).toEqual(['acme/swift', 'zed/z-1']);
    await press('Hide all');
    expect(hidden().sort()).toEqual(['acme/slow', 'acme/swift', 'zed/z-1']);
    await press('Show all');
    expect(hidden()).toEqual(['zed/z-1']);
  });

  test('a thinking level is saved for its model, taken back when the save fails, and reset to the default', async () => {
    await open('acme');
    expect(wholePage.has('Thinking for slow')).toBe(false);
    await pick('Thinking for Swift', 'High');
    expect(pi.thinking).toEqual({ 'acme/swift': 'high' });
    pi.isDown = true;
    await pick('Thinking for Swift', 'Low');
    expect(wholePage.find('Thinking for Swift').textContent).toBe('High');
    pi.isDown = false;
    await pick('Thinking for Swift', 'Default');
    expect(pi.thinking).toEqual({});
  });

  test('an API key connects it, and Disconnect forgets it', async () => {
    await open('zed');
    await wholePage.type('sk-...', ' key-1 ');
    await press('Save key');
    expect(pi.keys).toEqual({ zed: 'key-1' });
    expect(wholePage.has('Connected')).toBe(true);
    await press('Disconnect');
    expect(wholePage.has('Connected')).toBe(false);
  });

  test('a key typed for one provider is not left in the next one\'s field', async () => {
    await open('zed');
    await wholePage.type('sk-...', 'key-1');
    await press('Back to providers');
    await press('Big provider, 100 models');
    expect(wholePage.find('sk-...').value).toBe('');
  });

  test('a refused sign-in says so', async () => {
    pi.refusal = 'PROVIDER_AUTH_REQUIRED';
    await open('zed');
    await press('Reconnect');
    expect(wholePage.text()).toContain('Authorization was declined or did not complete.');
  });
});

describe('signing in with the browser', () => {
  const start = async (prompt: PiProviderLoginState['prompt'], rest: Partial<PiProviderLoginState> = {}) => {
    pi.login = { id: 'l1', providerId: 'zed', state: 'pending', authUrl: { url: 'https://auth.example/authorize' }, prompt, ...rest };
    await open('zed');
    await press('Reconnect');
  };

  test('takes the pasted redirect address, and no other one', async () => {
    await start({ type: 'manual_code', placeholder: REDIRECT });
    expect(wholePage.find('Open sign-in page').getAttribute('href')).toBe('https://auth.example/authorize');
    await wholePage.type('Redirect URL', 'https://auth.example/');
    expect(wholePage.text()).toContain(`This isn't the redirect address. Paste the URL that starts with ${REDIRECT}.`);
    await submit();
    expect(pi.replies).toEqual([]);
    await wholePage.type('Redirect URL', `${REDIRECT}?code=abc`);
    await submit();
    expect(pi.replies).toEqual([`${REDIRECT}?code=abc`]);
    expect(wholePage.has('Connected')).toBe(true);
  });

  test('takes a code when Pi asks for one', async () => {
    await start({ type: 'manual_code', message: 'Paste the code shown.', placeholder: 'code#state' });
    expect(wholePage.text()).toContain('Paste the code shown.');
    await wholePage.type('Authorization code', 'abc');
    await submit();
    expect(pi.replies).toEqual(['abc']);
  });

  test('takes a choice from a list', async () => {
    await start({ type: 'select', message: 'Which account?', options: [{ id: 'work', label: 'Work' }] });
    await pick(wholePage.select('[role="combobox"]')[0], 'Work');
    await press('Continue');
    expect(pi.replies).toEqual(['work']);
  });

  test('finishes by itself once the browser is done, or says it failed', async () => {
    await start(undefined, { deviceCode: { userCode: 'AB-12', verificationUri: 'https://auth.example/device' } });
    expect(wholePage.text()).toContain('AB-12');
    pi.finish('zed', 'from the browser');
    await pass(1_000);
    await settle();
    expect(wholePage.has('Connected')).toBe(true);
  });
});

describe('a custom provider', () => {
  const create = async (fields: Record<string, string> = {}) => {
    await open();
    await press('Add custom provider');
    await fill({ ...DETAILS, ...fields });
    await wholePage.type(field('Model ID'), ' m-1 ');
  };

  test('is saved to Pi with its key handed to the sign-in, then shown', async () => {
    await create();
    await pick('API format', 'Anthropic Messages');
    await fill({ 'Header name': ' X-Team ', 'Header value': ' blue ' });
    await submit();
    expect(pi.saved).toEqual([{
      providerId: 'my-box', label: 'My box', baseUrl: 'https://box.example/v1', api: 'anthropic-messages',
      models: [{ id: 'm-1', providerId: 'my-box' }], headers: { 'X-Team': 'blue' },
    }]);
    expect(pi.keys).toEqual({ 'my-box': 'sk-1' });
    expect(wholePage.text()).toContain('My box');
    expect(wholePage.has('Connected')).toBe(true);
  });

  test('can read its key from the environment instead', async () => {
    await create({ 'API key': '{env:BOX_KEY}' });
    await submit();
    expect(pi.saved[0].apiKeyReference).toBe('{env:BOX_KEY}');
    expect(pi.keys).toEqual({});
  });

  test.each([
    [{ 'Provider ID': '' }, 'Provider ID is required'],
    [{ 'Provider ID': 'My Box' }, 'Use lowercase letters, numbers, hyphens, or underscores'],
    [{ 'Provider ID': 'acme' }, 'A provider with this ID is already connected'],
    [{ 'Display name': ' ' }, 'Display name is required'],
    [{ 'Base URL': '' }, 'Base URL is required'],
    [{ 'Base URL': 'box.example' }, 'Base URL must start with http:// or https://'],
    [{ 'API key': '' }, 'API key or {env:VAR_NAME} is required'],
    [{ 'Header value': 'blue' }, 'Required'],
    [{ 'Header name': 'X-Team' }, 'Required'],
  ] as Array<[Record<string, string>, string]>)('%j is not saved: %s', async (fields, message) => {
    await create(fields);
    await submit();
    expect(wholePage.lines()).toContain(message);
    expect(pi.saved).toEqual([]);
  });

  test('a repeated model or header is not saved until the second row goes', async () => {
    await create({ 'Header name': 'X-Team', 'Header value': 'blue' });
    await press('Add model');
    await wholePage.type(field('Model ID', 1), 'm-1');
    await press('Add header');
    await wholePage.type(wholePage.all('Header name')[1], 'x-team');
    await wholePage.type(wholePage.all('Header value')[1], 'red');
    await submit();
    expect(wholePage.lines().filter((line) => line === 'Duplicate')).toHaveLength(2);
    await wholePage.click(wholePage.all('Remove model')[1]);
    await wholePage.click(wholePage.all('Remove header')[1]);
    await submit();
    expect(pi.saved[0]).toMatchObject({ models: [{ id: 'm-1' }], headers: { 'X-Team': 'blue' } });
  });

  test.each([
    ['SESSION_BUSY', 'Provider configuration could not be changed while a session is running. Try again when it finishes.'],
    ['PI_MODEL_CONFIG_INVALID', 'Could not save the provider. Check its details and try again.'],
  ])('a refusal (%s) keeps the form and says why', async (code, message) => {
    pi.refusal = code;
    await create();
    await submit();
    expect(toasts).toEqual([message]);
    expect(wholePage.find('Display name').value).toBe(' My box ');
  });

  test('its key waits while Pi is still busy with the old configuration', async () => {
    pi.isDeferred = true;
    await create();
    await submit();
    expect(pi.keys).toEqual({});
    expect(toasts).toEqual(['Provider configuration saved. Connect it after active sessions are idle.']);
  });

  test('an edit keeps everything it does not touch, and the next edit starts from it', async () => {
    const models = [
      model('acme', 'swift', {
        label: 'Swift', name: 'Swift', contextWindow: 200_000, maxTokens: 32_000, input: ['text', 'image'],
        supportsThinking: true, thinkingLevelMap: { low: 'fast, "really"', minimal: null, off: 'null' },
      }),
      model('acme', 'slow'),
    ];
    pi.configure({ providerId: 'acme', label: 'Acme', baseUrl: 'https://acme.example', api: 'openai-responses', models });
    await open('acme');
    await press('Update provider');
    expect(wholePage.find('Provider ID').hasAttribute('disabled')).toBe(true);
    await wholePage.type('Display name', 'Acme 2');
    await submit();
    expect(pi.saved).toEqual([{
      providerId: 'acme', label: 'Acme 2', baseUrl: 'https://acme.example', api: 'openai-responses',
      models: [
        {
          id: 'swift', providerId: 'acme', name: 'Swift', label: 'Swift', contextWindow: 200_000, maxTokens: 32_000,
          input: ['text', 'image'], reasoning: true, thinkingLevelMap: { low: 'fast, "really"', minimal: null, off: 'null' },
        },
        { id: 'slow', providerId: 'acme' },
      ],
    }]);
    await press('Update provider');
    expect(wholePage.find('Display name').value).toBe('Acme 2');
    await press('Back');
    expect(wholePage.has('Available models')).toBe(true);
  });
});

describe('adding one model', () => {
  const start = async () => {
    await open('acme');
    await press('Add model to Acme');
  };
  const advanced = async (fields: Record<string, string>, thinking?: string) => {
    if (!wholePage.has('Context window')) await press('Advanced settings');
    await fill(fields);
    if (thinking === undefined) return;
    await wholePage.click('Supports thinking');
    await wholePage.type('Add thinking level', thinking);
    await wholePage.press('Add thinking level', 'Enter');
  };

  test('needs only its ID, and Pi fills in the rest', async () => {
    await start();
    await submit();
    expect(wholePage.lines()).toContain('Required');
    await wholePage.type('Model ID', ' extra ');
    await submit();
    expect(pi.added).toEqual({ id: 'extra' });
    expect(toasts).toEqual(['Model added']);
    expect(wholePage.has('extra')).toBe(true);
  });

  test('takes a name, limits, inputs, and thinking levels', async () => {
    await start();
    await wholePage.type('Model ID', 'extra');
    await advanced({ 'Display name': ' Extra ', 'Context window': '200000', 'Max output tokens': '32000' }, 'low="fast,careful"\nminimal=null, high-effort, gone-soon');
    await wholePage.click('Remove gone-soon');
    await wholePage.click('Text input');
    await wholePage.click('Image input');
    await submit();
    expect(pi.added).toEqual({
      id: 'extra', name: 'Extra', contextWindow: 200_000, maxTokens: 32_000, input: ['text', 'image'], reasoning: true,
      thinkingLevelMap: { low: 'fast,careful', minimal: null, high: 'high-effort' },
    });
  });

  test('a comma adds a level, except inside quotes', async () => {
    await start();
    await advanced({}, '');
    for (const text of ['low="fast', 'low="fast\\"']) {
      await wholePage.type('Add thinking level', text);
      await wholePage.press('Add thinking level', ',');
      expect(wholePage.find('Add thinking level').value).toBe(text);
    }
    await wholePage.type('Add thinking level', 'low="fast,careful"');
    await wholePage.press('Add thinking level', ',');
    expect(wholePage.has('Remove low="fast,careful"')).toBe(true);
  });

  test.each([
    [{ 'Context window': '0' }, undefined, 'Enter a positive whole number'],
    [{ 'Max output tokens': '1e3' }, undefined, 'Enter a positive whole number'],
    [{ 'Model ID': 'x'.repeat(513) }, undefined, 'Use 512 characters or fewer'],
    [{ 'Display name': 'x'.repeat(513) }, undefined, 'Use 512 characters or fewer'],
    [{}, 'turbo', 'Use off, minimal, low, medium, high, xhigh, or max, optionally as key=value'],
    [{}, 'low-a\nlow=null', 'Only one low value is allowed'],
    [{}, 'low=', 'Thinking values cannot be empty'],
    [{}, 'low="a" b', 'Quoted thinking values must be valid strings'],
    [{}, `low=${'x'.repeat(513)}`, 'Thinking values must be 512 characters or fewer'],
  ] as Array<[Record<string, string>, string | undefined, string]>)('%j with levels %j is not sent: %s', async (fields, thinking, message) => {
    await start();
    await wholePage.type('Model ID', 'extra');
    await advanced(fields, thinking);
    await submit();
    expect(wholePage.lines()).toContain(message);
    expect(pi.added).toBeUndefined();
  });

  test('thinking levels need a model that thinks', async () => {
    await start();
    await wholePage.type('Model ID', 'extra');
    await advanced({}, 'low-effort');
    await wholePage.click('Supports thinking');
    await submit();
    expect(wholePage.lines()).toContain('Enable Supports thinking to add thinking levels');
  });

  test.each([
    ['INVALID_ARGUMENT', 'Could not add this model. It may already exist, or this provider cannot accept manual models.'],
    ['PROVIDER_NOT_FOUND', 'This provider is no longer available. Refresh providers and try again.'],
    ['PI_MODEL_CONFIG_INVALID', 'Pi model configuration is invalid.'],
    ['SESSION_BUSY', 'Could not add model (SESSION_BUSY). Try again.'],
  ])('a refusal (%s) stays in the dialog', async (code, message) => {
    pi.refusal = code;
    await start();
    await wholePage.type('Model ID', 'extra');
    await submit();
    expect(wholePage.lines()).toContain(message);
    expect(wholePage.find('Model ID').value).toBe('extra');
  });

  test('the list waits for a model Pi loads later, and the next edit keeps it', async () => {
    pi.configure({ providerId: 'acme', label: 'Acme', baseUrl: 'https://acme.example', api: 'openai-responses', models: [model('acme', 'swift')] });
    pi.isDeferred = true;
    await start();
    await wholePage.type('Model ID', 'extra');
    await submit();
    expect(toasts).toEqual(['Model saved. It will apply when active sessions are idle.']);
    expect(wholePage.has('extra')).toBe(false);
    pi.isDeferred = false;
    pi.provider('acme').models = [...pi.configs.acme.models];
    await press('Refresh model catalog');
    expect(wholePage.has('extra')).toBe(true);
    await press('Update provider');
    await submit();
    expect(pi.saved[0].models.map(({ id }) => id)).toEqual(['swift', 'extra']);
  });
});
