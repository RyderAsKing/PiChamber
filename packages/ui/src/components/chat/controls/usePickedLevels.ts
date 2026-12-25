import React from 'react';
import { modelKey, type ModelRef } from '@/components/model-picker/useModelGroups';
import type { PiThinkingLevel } from '@/lib/pi/types';
import type { ComposerModel } from './useComposerModel';

/** Thinking levels chosen for rows of an open picker. They count only for the model that is then picked. */
export function usePickedLevels(composer: ComposerModel) {
  const [levels, setLevels] = React.useState<ReadonlyMap<string, PiThinkingLevel | null>>(new Map());
  return {
    isPicked: (model: ModelRef) => levels.has(modelKey(model)),
    levelOf: (model: ModelRef) => {
      const picked = levels.get(modelKey(model));
      return picked === undefined ? composer.thinkingFor(model.providerID, model.modelID) : picked ?? undefined;
    },
    setLevel: (model: ModelRef, level: PiThinkingLevel | undefined) =>
      setLevels((current) => new Map(current).set(modelKey(model), level ?? null)),
    pick: (model: ModelRef) => composer.pickModel(model.providerID, model.modelID, levels.get(modelKey(model))),
  };
}
