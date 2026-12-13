import { describe, expect, test } from 'bun:test';
import {
  buildAuthSetRequest,
  buildProviderUpsertRequest,
  createModelRow,
  isConfigDefinedCustomProvider,
  isCustomOpenAICompatibleProvider,
  providerToCustomFormState,
  resolveProviderConfigScope,
  validateCustomProvider,
  type CustomProviderConfig,
  type CustomProviderFormState,
} from './custom-provider-form';


const modelRow = (overrides: Partial<CustomProviderFormState['models'][number]> = {}): CustomProviderFormState['models'][number] => ({
  ...createModelRow(),
  row: 'm0',
  modelId: 'model-a',
  displayName: 'Model A',
  ...overrides,
});

const baseForm = (overrides: Partial<CustomProviderFormState> = {}): CustomProviderFormState => ({
  providerID: 'custom-provider',
  name: 'Custom Provider',
  baseURL: 'https://api.example.com/v1',
  api: 'openai-completions',
  apiKey: 'sk-test',
  models: [modelRow()],
  headers: [{ row: 'h0', key: '', value: '' }],
  ...overrides,
});

/** Mirrors server upsert semantics for request-construction tests. */
function mergeProviderConfig(
  existing: Record<string, unknown>,
  providerID: string,
  config: CustomProviderConfig,
): Record<string, unknown> {
  const providerSection = (
    typeof existing.provider === 'object' && existing.provider !== null && !Array.isArray(existing.provider)
      ? { ...(existing.provider as Record<string, unknown>) }
      : {}
  );
  providerSection[providerID] = config;
  const next: Record<string, unknown> = {
    ...existing,
    provider: providerSection,
  };
  if (Array.isArray(existing.disabled_providers)) {
    next.disabled_providers = existing.disabled_providers.filter((entry) => entry !== providerID);
  }
  return next;
}

describe('validateCustomProvider', () => {
  test('builds trimmed config and auth payloads', () => {
    const result = validateCustomProvider({
      form: baseForm({
        providerID: ' custom-provider ',
        name: ' Custom Provider ',
        baseURL: ' https://api.example.com/v1 ',
        apiKey: ' sk-secret ',
        models: [modelRow({ modelId: ' model-a ', displayName: ' Model A ' })],
        headers: [
          { row: 'h0', key: ' X-Test ', value: ' enabled ' },
          { row: 'h1', key: '', value: '' },
        ],
      }),
      existingProviderIDs: new Set(),
    });

    expect(result.result).toEqual({
      providerID: 'custom-provider',
      name: 'Custom Provider',
      apiKey: 'sk-secret',
      config: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Custom Provider',
        api: 'openai-completions',
        options: {
          baseURL: 'https://api.example.com/v1',
          headers: {
            'X-Test': 'enabled',
          },
        },
        models: {
          'model-a': { id: 'model-a', name: 'Model A' },
        },
      },
    });
  });

  for (const api of [
    'openai-completions',
    'openai-responses',
    'anthropic-messages',
    'google-generative-ai',
  ] as const) {
    test(`persists the ${api} API format`, () => {
      const result = validateCustomProvider({
        form: baseForm({ api }),
        existingProviderIDs: new Set(),
      });

      expect(result.result?.config.api).toBe(api);
    });
  }

  test('preserves supported advanced model options while omitting untouched defaults', () => {
    const result = validateCustomProvider({
      form: baseForm({
        models: [modelRow({
          contextWindowText: '200000',
          maxTokensText: '8192',
          inputText: true,
          inputImage: true,
          supportsThinking: true,
          thinkingLevelMapText: 'high-effort',
        })],
      }),
      existingProviderIDs: new Set(),
    });

    expect(result.result?.config.models['model-a']).toEqual({
      id: 'model-a',
      name: 'Model A',
      reasoning: true,
      thinkingLevelMap: { high: 'high-effort' },
      input: ['text', 'image'],
      contextWindow: 200000,
      maxTokens: 8192,
    });
  });

  test('supports {env:VAR} credentials without writing an auth key', () => {
    const result = validateCustomProvider({
      form: baseForm({
        apiKey: '{env: CUSTOM_PROVIDER_KEY}',
      }),
      existingProviderIDs: new Set(),
    });

    expect(result.result?.apiKey).toEqual(undefined);
    expect(result.result?.config.env).toEqual(['CUSTOM_PROVIDER_KEY']);
  });

  test('rejects missing credentials', () => {
    const result = validateCustomProvider({
      form: baseForm({ apiKey: '   ' }),
      existingProviderIDs: new Set(),
    });

    expect(result.result).toEqual(undefined);
    expect(result.err.apiKey).toBe('API key or {env:VAR_NAME} is required');
  });

  test('allows empty api key when editing with existing auth', () => {
    const result = validateCustomProvider({
      form: baseForm({ apiKey: '' }),
      existingProviderIDs: new Set(['custom-provider']),
      editingProviderID: 'custom-provider',
      allowExistingAuth: true,
    });

    expect(result.result?.providerID).toBe('custom-provider');
    expect(result.err.apiKey).toEqual(undefined);
    expect(result.result?.apiKey).toEqual(undefined);
  });

  test('rejects invalid provider id, base URL, and duplicate rows', () => {
    const result = validateCustomProvider({
      form: baseForm({
        providerID: 'Bad ID',
        baseURL: 'ftp://example.com',
        models: [
          modelRow(),
          modelRow({ row: 'm1', displayName: 'Model A 2' }),
        ],
        headers: [
          { row: 'h0', key: 'Authorization', value: 'one' },
          { row: 'h1', key: 'authorization', value: 'two' },
        ],
      }),
      existingProviderIDs: new Set(),
    });

    expect(result.result).toEqual(undefined);
    expect(result.err.providerID).toBe("Use lowercase letters, numbers, hyphens, or underscores");
    expect(result.err.baseURL).toBe("Base URL must start with http:// or https://");
    expect(result.models[1]?.modelId).toBe('Duplicate');
    expect(result.headers[1]).toEqual({
      key: 'Duplicate',
      value: undefined,
    });
  });

  test('allows reconnecting a disabled provider id', () => {
    const result = validateCustomProvider({
      form: baseForm(),
      existingProviderIDs: new Set(['custom-provider']),
      disabledProviders: ['custom-provider'],
    });

    expect(result.result?.providerID).toBe('custom-provider');
    expect(result.err.providerID).toEqual(undefined);
  });

  test('rejects an already-connected provider id on create', () => {
    const result = validateCustomProvider({
      form: baseForm(),
      existingProviderIDs: new Set(['custom-provider']),
    });

    expect(result.result).toEqual(undefined);
    expect(result.err.providerID).toBe('A provider with this ID is already connected');
  });

  test('allows updating the same provider id while editing', () => {
    const result = validateCustomProvider({
      form: baseForm({ apiKey: 'sk-updated' }),
      existingProviderIDs: new Set(['custom-provider']),
      editingProviderID: 'custom-provider',
    });

    expect(result.result?.providerID).toBe('custom-provider');
    expect(result.err.providerID).toEqual(undefined);
  });
});

describe('request construction', () => {
  test('builds auth.set and provider upsert requests', () => {
    const validated = validateCustomProvider({
      form: baseForm(),
      existingProviderIDs: new Set(),
    });
    const plan = validated.result!;

    expect(buildAuthSetRequest(plan)).toEqual({
      providerID: 'custom-provider',
      auth: { type: 'api', key: 'sk-test' },
    });
    expect(buildProviderUpsertRequest(plan)).toEqual({
      providerID: 'custom-provider',
      config: plan.config,
      scope: 'user',
    });
  });

  test('includes explicit project/custom scope on upsert requests', () => {
    const validated = validateCustomProvider({
      form: baseForm(),
      existingProviderIDs: new Set(),
    });
    const plan = validated.result!;

    expect(buildProviderUpsertRequest(plan, { scope: 'project' }).scope).toBe('project');
    expect(buildProviderUpsertRequest(plan, { scope: 'custom' }).scope).toBe('custom');
  });

  test('omits auth.set when using env credentials', () => {
    const validated = validateCustomProvider({
      form: baseForm({ apiKey: '{env:MY_KEY}' }),
      existingProviderIDs: new Set(),
    });

    expect(buildAuthSetRequest(validated.result!)).toBeNull();
  });
});

describe('mergeProviderConfig persistence shape', () => {
  test('merges provider block and clears disabled_providers entry', () => {
    const validated = validateCustomProvider({
      form: baseForm(),
      existingProviderIDs: new Set(),
    });
    const plan = validated.result!;

    const next = mergeProviderConfig(
      {
        model: 'openai/gpt-4o',
        provider: {
          openai: { name: 'OpenAI' },
        },
        disabled_providers: ['custom-provider', 'other'],
      },
      plan.providerID,
      plan.config,
    );

    expect(next).toEqual({
      model: 'openai/gpt-4o',
      provider: {
        openai: { name: 'OpenAI' },
        'custom-provider': plan.config,
      },
      disabled_providers: ['other'],
    });
  });

  test('creates provider section when missing', () => {
    const validated = validateCustomProvider({
      form: baseForm(),
      existingProviderIDs: new Set(),
    });
    const plan = validated.result!;

    const next = mergeProviderConfig({}, plan.providerID, plan.config);
    expect(next.provider).toEqual({
      'custom-provider': plan.config,
    });
  });
});

describe('provider edit helpers', () => {
  test('detects openai-compatible custom providers and prefills form state', () => {
    expect(isCustomOpenAICompatibleProvider({
      id: 'campus-llm',
      options: { baseURL: 'https://llm.example.edu/v1' },
      models: [],
    })).toBe(true);

    const state = providerToCustomFormState({
      id: 'campus-llm',
      name: 'Campus LLM',
      env: ['CAMPUS_KEY'],
      api: 'anthropic-messages',
      options: {
        baseURL: 'https://llm.example.edu/v1',
        headers: { 'X-Campus': '1' },
      },
      models: [{
        id: 'fast', name: 'Fast', contextWindow: 200000,
        maxTokens: 8192, input: ['text', 'image'], reasoning: true,
        thinkingLevelMap: { high: 'high' },
      }],
    });

    expect(state.providerID).toBe('campus-llm');
    expect(state.name).toBe('Campus LLM');
    expect(state.baseURL).toBe('https://llm.example.edu/v1');
    expect(state.api).toBe('anthropic-messages');
    expect(state.apiKey).toBe('{env:CAMPUS_KEY}');
    expect(state.models[0]?.modelId).toBe('fast');
    expect(state.models[0]?.displayName).toBe('Fast');
    expect(state.models[0]).toMatchObject({
      contextWindowText: '200000', maxTokensText: '8192',
      inputText: true, inputImage: true, supportsThinking: true,
      thinkingLevelMapText: 'high="high"',
    });
    expect(state.headers[0]).toEqual({ row: state.headers[0].row, key: 'X-Campus', value: '1' });
  });

  test('preserves advanced metadata from keyed model records', () => {
    const state = providerToCustomFormState({
      id: 'custom-provider',
      options: { baseURL: 'https://api.example.com/v1' },
      models: {
        'model-a': {
          name: 'Model A',
          contextWindow: 200000,
          maxTokens: 8192,
          input: ['text', 'image'],
          reasoning: true,
          thinkingLevelMap: { high: 'high-effort' },
        },
      },
    });

    expect(state.models[0]).toMatchObject({
      modelId: 'model-a',
      displayName: 'Model A',
      contextWindowText: '200000',
      maxTokensText: '8192',
      inputText: true,
      inputImage: true,
      supportsThinking: true,
      thinkingLevelMapText: 'high="high-effort"',
    });
  });

  test('prefills display names from the provider-config label projection', () => {
    // `providers.config.get` projects a model's persisted `name` as `label`,
    // so the Edit form must read that spelling or Update Provider saves blanks.
    const config = {
      providerId: 'campus-llm',
      label: 'Campus LLM',
      baseUrl: 'https://llm.example.edu/v1',
      api: 'openai-completions' as const,
      models: [
        { id: 'fast', providerId: 'campus-llm', label: 'Campus Fast' },
        { id: 'plain', providerId: 'campus-llm' },
      ],
    };

    const state = providerToCustomFormState({
      id: config.providerId,
      name: config.label,
      options: { baseURL: config.baseUrl },
      api: config.api,
      models: config.models,
    });

    expect(state.models[0]).toMatchObject({ modelId: 'fast', displayName: 'Campus Fast' });
    // No stored name stays blank rather than inventing one.
    expect(state.models[1]).toMatchObject({ modelId: 'plain', displayName: '' });

    // Re-saving the untouched form must preserve the stored display name.
    const result = validateCustomProvider({
      form: state,
      existingProviderIDs: new Set([config.providerId]),
      editingProviderID: config.providerId,
      allowExistingAuth: true,
    });
    expect(result.result?.config.models['fast']?.name).toBe('Campus Fast');
    expect(result.result?.config.models['plain']).toEqual({ id: 'plain' });
  });

  test('round-trips explicit thinking-level keys, arbitrary values, and hidden levels', () => {
    const state = providerToCustomFormState({
      id: 'custom-provider',
      name: 'Custom Provider',
      env: ['CUSTOM_KEY'],
      api: 'openai-completions',
      options: { baseURL: 'https://api.example.com/v1' },
      models: [{
        id: 'model-a',
        reasoning: true,
        thinkingLevelMap: { low: 'thinking-2000', minimal: null, off: 'null' },
      }],
    });

    expect(state.models[0]?.thinkingLevelMapText).toBe('low="thinking-2000"\nminimal=null\noff="null"');
    const result = validateCustomProvider({
      form: state,
      existingProviderIDs: new Set(['custom-provider']),
      editingProviderID: 'custom-provider',
      allowExistingAuth: true,
    });
    expect(result.result?.config.models['model-a']?.thinkingLevelMap).toEqual({
      low: 'thinking-2000',
      minimal: null,
      off: 'null',
    });
  });

  test('requires a config-layer source before treating a provider as editable custom', () => {
    const catalogLike = {
      id: 'openai',
      options: { baseURL: 'https://api.openai.com/v1' },
      models: [{ id: 'gpt-4o', name: 'GPT-4o', api: { npm: '@ai-sdk/openai-compatible' } }],
    };

    expect(isCustomOpenAICompatibleProvider(catalogLike)).toBe(true);
    expect(isConfigDefinedCustomProvider(catalogLike, undefined)).toBe(false);
    expect(isConfigDefinedCustomProvider(catalogLike, {
      user: { exists: false },
      project: { exists: false },
      custom: { exists: false },
    })).toBe(false);
    expect(isConfigDefinedCustomProvider(catalogLike, {
      user: { exists: true },
      project: { exists: false },
    })).toBe(true);
  });

  test('resolveProviderConfigScope follows custom > project > user precedence', () => {
    expect(resolveProviderConfigScope(undefined)).toBe('user');
    expect(resolveProviderConfigScope({
      user: { exists: true },
      project: { exists: false },
      custom: { exists: false },
    })).toBe('user');
    expect(resolveProviderConfigScope({
      user: { exists: true },
      project: { exists: true },
      custom: { exists: false },
    })).toBe('project');
    expect(resolveProviderConfigScope({
      user: { exists: true },
      project: { exists: true },
      custom: { exists: true },
    })).toBe('custom');
    expect(resolveProviderConfigScope({
      user: { exists: false },
      project: { exists: false },
      custom: { exists: true },
    })).toBe('custom');
  });
});
