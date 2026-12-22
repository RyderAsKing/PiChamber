import React from 'react';

import type { ProjectFileSearchHit } from '@/lib/fsApi';
import type { CatalogCommand } from '@/stores/useCommandCatalogStore';
import { toProjectRelativeMentionPath } from '../attachments/filePaths';
import { resolveAutocompleteTrigger, type AutocompleteTrigger } from '../language/triggers';
import type { ComposerPickerHandle, PickerListbox } from '../ui/ComposerPicker';
import type { ComposerBox } from './useComposerBox';

/**
 * The `/`, `#` and `@` menu: which one is open for the word being typed, and
 * what a choice puts in the box. `blocked` keeps it away, so a half-typed "/"
 * does not float over an extension's own screen.
 */
export function useComposerMenu(box: ComposerBox, text: string, directory: string | null, blocked: boolean) {
  const [trigger, setTrigger] = React.useState<(AutocompleteTrigger & { text: string }) | null>(null);
  // Text that did not come from typing closes the menu.
  const open = !blocked && trigger?.text === text ? trigger : null;
  const [listbox, setListbox] = React.useState<PickerListbox | null>(null);
  const pickerRef = React.useRef<ComposerPickerHandle>(null);

  const close = React.useCallback(() => setTrigger(null), []);
  const update = React.useCallback((typed: string, caret: number) => {
    const found = resolveAutocompleteTrigger(typed, caret);
    setTrigger(found && { ...found, text: typed });
  }, []);

  const picks = React.useMemo(() => {
    /** Puts the name in place of the word being typed, or at the caret when there is none. */
    const pick = (sigil: '@' | '#', name: string) => {
      const editor = box.editorRef.current;
      if (!editor) return;
      const caret = editor.getSelection().start;
      const typed = editor.getValue().slice(0, caret).lastIndexOf(sigil);
      const start = typed === -1 ? caret : typed;
      const inserted = `${sigil}${name} `;
      editor.replaceRange(start, caret, inserted, start + inserted.length);
      editor.focus();
    };
    return {
      pickFile: (file: Pick<ProjectFileSearchHit, 'name' | 'path' | 'relativePath'>) => {
        const path = file.relativePath?.trim() || toProjectRelativeMentionPath(file.path, directory ?? '') || file.name;
        box.mentions.add(path);
        pick('@', path);
      },
      pickSnippet: (name: string) => pick('#', name),
      /** Writes the name Pi runs it by over the command word, and keeps what follows it. */
      pickCommand: (command: CatalogCommand) => {
        const word = `/${command.invocationName} `;
        box.write(word + box.textRef.current.replace(/^\S*\s?/, ''), word.length);
      },
    };
  }, [box, directory]);

  return { kind: open?.kind ?? null, query: open?.query ?? '', listbox, setListbox, pickerRef, update, close, ...picks };
}

export type ComposerMenu = ReturnType<typeof useComposerMenu>;
