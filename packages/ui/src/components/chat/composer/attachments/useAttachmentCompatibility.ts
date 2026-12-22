import React from 'react';

import { toast } from '@/components/ui';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { useConfigStore } from '@/stores/useConfigStore';
import { getUnsupportedAttachmentInputs } from '@/sync/attachment-files';

const MODALITY_NAMES = { text: 'Text', image: 'Image', pdf: 'PDF', audio: 'Audio', video: 'Video' };

/** A file's type can change once it has been read. */
const checkKey = (file: AttachedFile) => `${file.id}:${file.mimeType}`;

/** Warns once about each file the chosen model cannot read, and again after another model is chosen. */
export function useAttachmentCompatibility(files: readonly AttachedFile[]): void {
  const modelKey = useConfigStore((state) => `${state.currentProviderId}/${state.currentModelId}`);
  const model = useConfigStore((state) => state.currentProviderId && state.currentModelId
    ? state.getModelMetadata(state.currentProviderId, state.currentModelId)
    : undefined);
  const checkedRef = React.useRef({ modelKey: '', ids: new Set<string>() });

  React.useEffect(() => {
    const reads = model?.modalities?.input;
    if (!reads) return;
    const checked = checkedRef.current.modelKey === modelKey ? checkedRef.current.ids : new Set<string>();
    checkedRef.current = { modelKey, ids: new Set(files.map(checkKey)) };
    const unread = getUnsupportedAttachmentInputs(files.filter((file) => !checked.has(checkKey(file))), reads);
    if (unread.length === 0) return;

    const names = unread.map(({ attachment }) => attachment.filename);
    const listed = names.slice(0, 3).join(', ') + (names.length > 3 ? ` (+${names.length - 3})` : '');
    const kinds = [...new Set(unread.map(({ modality }) => MODALITY_NAMES[modality]))].join(', ');
    toast.warning(
      `${model.name || model.id} does not support ${kinds} input required by ${listed}. You can still send the message, but these attachments may be ignored.`,
      { id: `attachment-modalities:${modelKey}` },
    );
  }, [files, model, modelKey]);
}
