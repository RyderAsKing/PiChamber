/** The form behind a custom provider in Settings, and the Pi request it becomes. */

import type { PiProviderModelsConfig, PiProviderSetModelsInput } from '@/lib/pi/protocol';
import {
  validateAddProviderModel,
  type AddProviderModelFieldErrors,
  type AddProviderModelFormInput,
} from './add-provider-model';

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-_]*$/;
const BASE_URL_PATTERN = /^https?:\/\//;
const ENV_KEY_PATTERN = /^\{env:([^}]+)\}$/;

const CUSTOM_PROVIDER_APIS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
] as const;
type CustomProviderApi = typeof CUSTOM_PROVIDER_APIS[number];

export function isCustomProviderApi(value: string | undefined): value is CustomProviderApi {
  return CUSTOM_PROVIDER_APIS.some((api) => api === value);
}

export type ModelRow = AddProviderModelFormInput & {
  row: string;
  advancedOpen: boolean;
};

export type CustomProviderFormState = {
  providerID: string;
  name: string;
  baseURL: string;
  api: CustomProviderApi;
  apiKey: string;
  models: ModelRow[];
  headers: Array<{ row: string; key: string; value: string }>;
};

export type FieldErrors = {
  providerID?: string;
  name?: string;
  baseURL?: string;
  apiKey?: string;
};

export type ModelFieldErrors = AddProviderModelFieldErrors;

export type HeaderFieldErrors = {
  key?: string;
  value?: string;
};

export type CustomProviderPersistPlan = {
  provider: PiProviderSetModelsInput;
  /** A key to hand to Pi's sign-in. Absent for a `{env:VAR}` reference or a kept credential. */
  apiKey?: string;
};

let rowCounter = 0;
const nextRow = (): string => `row-${rowCounter++}`;

export const createModelRow = (): ModelRow => ({
  row: nextRow(),
  advancedOpen: false,
  modelId: '',
  displayName: '',
  contextWindowText: '',
  maxTokensText: '',
  inputText: false,
  inputImage: false,
  supportsThinking: false,
  thinkingLevelMapText: '',
});

export const createHeaderRow = () => ({ row: nextRow(), key: '', value: '' });

export const createEmptyCustomProviderForm = (): CustomProviderFormState => ({
  providerID: '',
  name: '',
  baseURL: '',
  api: 'openai-completions',
  apiKey: '',
  models: [createModelRow()],
  headers: [createHeaderRow()],
});

/**
 * The saved provider as the form edits it. Pi keeps a model's display name as
 * `name`, and this projection carries it as `label`: losing it here would erase
 * it on the next save. The key and header values are write-only.
 */
export function providerToCustomFormState(provider: PiProviderModelsConfig): CustomProviderFormState {
  return {
    ...createEmptyCustomProviderForm(),
    providerID: provider.providerId,
    name: provider.label?.trim() ? provider.label : provider.providerId,
    baseURL: provider.baseUrl ?? '',
    api: isCustomProviderApi(provider.api) ? provider.api : 'openai-completions',
    models: provider.models.length === 0 ? [createModelRow()] : provider.models.map((model) => ({
      ...createModelRow(),
      modelId: model.id,
      displayName: model.label ?? '',
      contextWindowText: model.contextWindow === undefined ? '' : String(model.contextWindow),
      maxTokensText: model.maxTokens === undefined ? '' : String(model.maxTokens),
      inputText: model.input?.includes('text') ?? false,
      inputImage: model.input?.includes('image') ?? false,
      supportsThinking: model.supportsThinking === true,
      thinkingLevelMapText: Object.entries(model.thinkingLevelMap ?? {})
        .map(([level, value]) => `${level}=${value === null ? 'null' : JSON.stringify(value)}`)
        .join('\n'),
    })),
  };
}

export function validateCustomProvider({ form, existingProviderIDs, isEdit = false, keepsCredential = false }: {
  form: CustomProviderFormState;
  existingProviderIDs: ReadonlySet<string>;
  isEdit?: boolean;
  /** Pi already holds a credential for it, so the key may stay blank. */
  keepsCredential?: boolean;
}): {
  err: FieldErrors;
  models: ModelFieldErrors[];
  headers: HeaderFieldErrors[];
  result?: CustomProviderPersistPlan;
} {
  const providerId = form.providerID.trim();
  const label = form.name.trim();
  const baseUrl = form.baseURL.trim();
  const key = form.apiKey.trim();
  const env = key.match(ENV_KEY_PATTERN)?.[1]?.trim();

  const err: FieldErrors = {
    providerID: !providerId
      ? 'Provider ID is required'
      : !PROVIDER_ID_PATTERN.test(providerId)
        ? 'Use lowercase letters, numbers, hyphens, or underscores'
        : !isEdit && existingProviderIDs.has(providerId)
          ? 'A provider with this ID is already connected'
          : undefined,
    name: label ? undefined : 'Display name is required',
    baseURL: !baseUrl
      ? 'Base URL is required'
      : !BASE_URL_PATTERN.test(baseUrl)
        ? 'Base URL must start with http:// or https://'
        : undefined,
    apiKey: key || keepsCredential ? undefined : 'API key or {env:VAR_NAME} is required',
  };

  const modelIds = form.models.map((model) => model.modelId.trim());
  const models = form.models.map((model, index) => {
    const { errors, result } = validateAddProviderModel(model);
    const isRepeated = result && modelIds.indexOf(result.id) < index;
    return isRepeated ? { errors: { ...errors, modelId: 'Duplicate' } } : { errors, result };
  });

  const filled = form.headers.map((header) => ({ key: header.key.trim(), value: header.value.trim() }));
  const names = filled.map((header) => header.key.toLowerCase());
  const headers = filled.map((header, index): HeaderFieldErrors => (!header.key && !header.value ? {} : {
    key: !header.key ? 'Required' : names.indexOf(names[index]) < index ? 'Duplicate' : undefined,
    value: header.value ? undefined : 'Required',
  }));
  const headerValues = Object.fromEntries(filled.filter((header) => header.key).map((header) => [header.key, header.value]));

  const errors = { err, models: models.map((model) => model.errors), headers };
  const isValid = [err, ...headers].every((fields) => !Object.values(fields).some(Boolean))
    && models.every((model) => model.result !== undefined);
  if (!isValid) return errors;
  return {
    ...errors,
    result: {
      ...(key && !env ? { apiKey: key } : {}),
      provider: {
        providerId,
        label,
        baseUrl,
        api: form.api,
        models: models.flatMap(({ result }) => (result ? [{ ...result, providerId, ...(result.name ? { label: result.name } : {}) }] : [])),
        ...(Object.keys(headerValues).length > 0 ? { headers: headerValues } : {}),
        ...(env ? { apiKeyReference: `{env:${env}}` } : {}),
      },
    },
  };
}
