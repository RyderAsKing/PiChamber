import { parseModelIdentifier } from '@/lib/modelIdentifier';
import type { PiChamberDefaultsUpdateInput } from './protocol';
import type { PiModelRef } from './types';

type LegacyUiModelDefaults = {
  defaultModel?: unknown;
  smallModelUseDefault?: unknown;
  smallModelOverride?: unknown;
};

export const formatPiModelRef = (model?: PiModelRef | null): string | undefined => {
  if (!model) return undefined;
  const providerId = model.providerId.trim();
  const modelId = model.modelId.trim();
  if (!providerId || !modelId) return undefined;
  return `${providerId}/${modelId}`;
};

const parsePiModelRef = (value: unknown): PiModelRef | null => (
  typeof value === 'string' ? parseModelIdentifier(value) : null
);

/** Copy leftover UI/desktop model strings into sidecar fields that are still unset. */
export const legacyUiModelDefaultsPatch = (
  uiSettings: LegacyUiModelDefaults | null | undefined,
  current: { defaultModel?: PiModelRef; smallModel?: PiModelRef } = {},
): PiChamberDefaultsUpdateInput => {
  if (!uiSettings) return {};
  const patch: PiChamberDefaultsUpdateInput = {};
  if (!current.defaultModel) {
    const model = parsePiModelRef(uiSettings.defaultModel);
    if (model) patch.defaultModel = model;
  }
  if (!current.smallModel && uiSettings.smallModelUseDefault === false) {
    const small = parsePiModelRef(uiSettings.smallModelOverride);
    if (small) patch.smallModel = small;
  }
  return patch;
};

export const hasLegacyUiModelDefaultsPatch = (patch: PiChamberDefaultsUpdateInput): boolean => (
  Boolean(patch.defaultModel || patch.smallModel)
);
