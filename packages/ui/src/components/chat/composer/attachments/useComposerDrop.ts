import React from 'react';

import type { ComposerBox } from '../state/useComposerBox';
import { withInlineInsertionBoundaries } from '../text';
import { attachFiles } from './attachFiles';
import { carriesFiles, collectDroppedFiles, INTERNAL_FILE_PATH_TYPE } from './dataTransfer';

/** Dropping files on the message box attaches them; a row of the file tree becomes a mention of it. */
export function useComposerDrop(box: ComposerBox, enabled: boolean) {
  const [dragged, setDragged] = React.useState<'files' | 'mention' | null>(null);
  /** Every element the pointer enters inside the box reports itself, so only the last one left ends the drag. */
  const depthRef = React.useRef(0);

  const onDrag = (event: React.DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.type === 'dragenter') depthRef.current += 1;
    else event.dataTransfer.dropEffect = 'copy';
    if (enabled) setDragged(Array.from(event.dataTransfer.types ?? []).includes(INTERNAL_FILE_PATH_TYPE) ? 'mention' : 'files');
  };
  const onDragLeave = () => {
    depthRef.current = Math.max(0, depthRef.current - 1);
    if (depthRef.current === 0) setDragged(null);
  };
  /** Before the editor sees the drop: it would write the file's text into the message. */
  const onDropCapture = (event: React.DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    depthRef.current = 0;
    setDragged(null);
    if (!enabled) return;

    const path = event.dataTransfer.getData(INTERNAL_FILE_PATH_TYPE);
    if (!path || path === '.') {
      void attachFiles(collectDroppedFiles(event.dataTransfer));
      return;
    }
    const editor = box.editorRef.current;
    if (!editor) return;
    const { start, end } = editor.getSelection();
    const text = editor.getValue();
    box.mentions.add(path);
    box.insert(withInlineInsertionBoundaries(`@${path}`, text.slice(0, start), text.slice(end)));
  };

  return { dragged, handlers: { onDragEnter: onDrag, onDragOver: onDrag, onDragLeave, onDropCapture } };
}
