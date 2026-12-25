import React from 'react';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

import { useThemeSystem } from '@/contexts/useThemeSystem';
import { createFlexokiCodeMirrorTheme } from '@/lib/codemirror/flexokiTheme';
import { wrappedLineHangingIndent } from '@/lib/codemirror/hangingIndent';
import { languageByExtension, loadLanguageByExtension } from '@/lib/codemirror/languageByExtension';
import { shikiHighlightExtension } from '@/lib/codemirror/shikiHighlight';
import { getLanguageFromExtension } from '@/lib/fileTypes';
import { normalizeFilePath } from '@/lib/path-utils';
import { getResolvedShikiTheme } from '@/lib/shiki/appThemeRegistry';
import { useUIStore } from '@/stores/useUIStore';

/** Colors, language and wrapping for editing a file. */
export function useEditorExtensions(path: string, wrapLines: boolean): Extension[] {
  const { currentTheme } = useThemeSystem();
  const fontSize = useUIStore((state) => state.editorFontSize);
  const [language, setLanguage] = React.useState(() => languageByExtension(path));

  React.useEffect(() => {
    if (language) return;
    let current = true;
    void loadLanguageByExtension(path).then((loaded) => { if (current && loaded) setLanguage(loaded); });
    return () => { current = false; };
  }, [language, path]);

  return React.useMemo(() => {
    // The highlighter of the read-only view colors the tokens here too, so both
    // look the same; CodeMirror's own language still does indentation and folding.
    const highlighted = getLanguageFromExtension(path);
    return [
      createFlexokiCodeMirrorTheme(currentTheme, highlighted ? { syntaxColors: false, fontSize } : { fontSize }),
      ...(language ? [language] : []),
      ...(highlighted ? [shikiHighlightExtension({
        language: highlighted, themeName: currentTheme.metadata.id, theme: getResolvedShikiTheme(currentTheme),
      })] : []),
      ...(wrapLines ? [EditorView.lineWrapping, wrappedLineHangingIndent] : []),
    ];
  }, [currentTheme, fontSize, language, path, wrapLines]);
}

/** Room between the caret and the keyboard, in pixels. */
const CARET_CLEARANCE = 20;

/** On a phone, scrolls the caret out from under the on-screen keyboard. */
export function useCaretAboveKeyboard(view: EditorView | null) {
  React.useEffect(() => {
    const viewport = window.visualViewport;
    if (!view || !viewport) return;
    const nudge = () => requestAnimationFrame(() => {
      const visibleBottom = Math.round(viewport.offsetTop + viewport.height);
      if (!view.hasFocus || document.documentElement.clientHeight <= visibleBottom) return;
      const caret = view.coordsAtPos(view.state.selection.main.head);
      if (caret) view.scrollDOM.scrollTop += Math.max(0, caret.bottom + CARET_CLEARANCE - visibleBottom);
    });
    viewport.addEventListener('resize', nudge);
    viewport.addEventListener('scroll', nudge, { passive: true });
    document.addEventListener('selectionchange', nudge);
    return () => {
      viewport.removeEventListener('resize', nudge);
      viewport.removeEventListener('scroll', nudge);
      document.removeEventListener('selectionchange', nudge);
    };
  }, [view]);
}

/** Moves to the line or puts the caret where a link, a search or the tree asked for it. */
export function useRequestedPosition({ path, ready, canEdit, editing, showEditor, view }: {
  path: string;
  ready: boolean;
  canEdit: boolean;
  editing: boolean;
  showEditor: () => void;
  view: EditorView | null;
}) {
  const target = useUIStore((state) => (normalizeFilePath(state.pendingFileNavigation?.path) === path ? state.pendingFileNavigation : null));
  const wantsFocus = useUIStore((state) => normalizeFilePath(state.pendingFileFocusPath) === path);

  React.useEffect(() => {
    if (!target || !ready) return;
    if (canEdit && !editing) return showEditor();
    if (canEdit && !view) return;
    useUIStore.getState().setPendingFileNavigation(null);
    if (!view || !canEdit) return;
    const line = view.state.doc.line(Math.max(1, Math.min(target.line, view.state.doc.lines)));
    const position = Math.min(line.to, line.from + Math.max(1, target.column || 1) - 1);
    const go = () => {
      view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'center' }) });
      view.focus();
    };
    go();
    // Once more when its lines are measured, for the exact center.
    requestAnimationFrame(() => { if (view.dom?.isConnected) go(); });
  }, [canEdit, editing, ready, showEditor, target, view]);

  React.useEffect(() => {
    if (!wantsFocus || !ready || (canEdit && editing && !view)) return;
    if (canEdit && editing) view?.focus();
    useUIStore.getState().setPendingFileFocusPath(null);
  }, [canEdit, editing, ready, view, wantsFocus]);
}
