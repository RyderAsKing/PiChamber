import React from 'react';

import { toast } from '@/components/ui';
import { errorMessage } from '@/lib/errorMessage';
import { useInputStore } from '@/sync/input-store';
import {
  assignImageAttachmentFilenames,
  buildAttachmentCitationText,
  renameFileForAttachmentCitation,
} from '../../attachmentCitations';
import type { ComposerBox } from '../state/useComposerBox';
import { buildImagePasteInsertion, shouldWrapSelectionAsLink, withInlineInsertionBoundaries } from '../text';
import { attachFiles } from './attachFiles';

/** Text longer than this is attached as a file instead of filling the box. */
const MAX_PASTED_TEXT = 16_000;

/** The pictures on the clipboard. Browsers list the same one as a file, an item or both. */
function pastedImages({ files, items }: DataTransfer): File[] {
  const images = new Map<string, File>();
  const listed = Array.from(items ?? []).flatMap((item) => (item.kind === 'file' ? item.getAsFile() : null) ?? []);
  for (const file of [...Array.from(files ?? []), ...listed]) {
    if (file.type.startsWith('image/')) images.set(`${file.name}-${file.size}`, file);
  }
  return [...images.values()];
}

/** What pasting does beyond inserting text: a link over the selected words, pictures and very long text as attachments. */
export function useComposerPaste(box: ComposerBox, enabled: boolean, isShell: boolean): (event: ClipboardEvent) => void {
  /** Names given to pictures that are still being attached. */
  const pendingNamesRef = React.useRef(new Set<string>());

  return (event) => {
    const editor = box.editorRef.current;
    if (!enabled || !event.clipboardData || !editor) return;
    const pasted = event.clipboardData.getData('text');
    const tooLong = pasted.length > MAX_PASTED_TEXT;
    const text = editor.getValue();
    const { start, end } = editor.getSelection();

    const url = pasted.trim();
    if (!isShell && !tooLong && end > start && shouldWrapSelectionAsLink(url, text.slice(start, end))) {
      event.preventDefault();
      box.insert(`[${text.slice(start, end)}](${url})`);
      return;
    }

    const images = pastedImages(event.clipboardData);
    if (!tooLong && images.length === 0) return;
    event.preventDefault();
    if (tooLong) void attachFiles([new File([pasted], 'pasted-text.txt', { type: 'text/plain' })], 'Failed to attach pasted text as file');
    if (images.length === 0) return;

    const pendingNames = pendingNamesRef.current;
    const names = assignImageAttachmentFilenames(images, [
      ...useInputStore.getState().attachedFiles.map((file) => file.filename),
      ...pendingNames,
    ]);
    box.insert(withInlineInsertionBoundaries(
      buildImagePasteInsertion(tooLong ? '' : pasted, buildAttachmentCitationText(names)),
      text.slice(0, start),
      text.slice(end),
    ));
    images.forEach((image, index) => {
      const name = names[index];
      pendingNames.add(name);
      useInputStore.getState().addAttachedFile(renameFileForAttachmentCitation(image, name))
        .catch((error: unknown) => {
          console.error('Clipboard image attach failed', error);
          toast.error(errorMessage(error, 'Failed to attach image from clipboard'));
        })
        .finally(() => pendingNames.delete(name));
    });
  };
}
