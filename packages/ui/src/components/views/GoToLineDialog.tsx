import React from 'react';
import { EditorView } from '@codemirror/view';

import { Input } from '@/components/ui/input';

/**
 * Asks for a line over the open file and moves there while it is typed. Enter
 * stays; Escape or a click elsewhere goes back to where the caret was.
 */
export function GoToLineDialog({ view, onClose }: { view: EditorView; onClose: () => void }) {
  const [value, setValue] = React.useState('');
  const [start] = React.useState(() => view.state.selection);
  const panelRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const startLine = view.state.doc.lineAt(Math.min(start.main.head, view.state.doc.length));
  const typed = Number.parseInt(value, 10);
  const line = typed >= 1 ? Math.min(typed, view.state.doc.lines) : null;

  const goBack = React.useCallback(() => {
    view.dispatch({ selection: start, effects: EditorView.scrollIntoView(start.main.from, { y: 'center' }) });
  }, [start, view]);

  const type = (next: string) => {
    setValue(next);
    const asked = Number.parseInt(next, 10);
    if (!(asked >= 1)) return goBack();
    const target = view.state.doc.line(Math.min(asked, view.state.doc.lines));
    const position = Math.min(target.to, target.from + start.main.head - startLine.from);
    view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'center' }) });
  };

  // The menu this opens from takes the focus back as it closes.
  React.useEffect(() => { requestAnimationFrame(() => inputRef.current?.focus()); }, []);

  React.useEffect(() => {
    const cancel = () => { goBack(); onClose(); };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !panelRef.current?.contains(event.target)) cancel();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [goBack, onClose]);

  return (
    <div
      ref={panelRef}
      className="absolute left-3 top-3 z-40 w-[min(32rem,calc(100%-1.5rem))] rounded-xl border border-[var(--interactive-border)] bg-[var(--surface-elevated)] p-2.5 shadow-lg"
    >
      <Input
        ref={inputRef}
        type="number"
        min={1}
        inputMode="numeric"
        value={value}
        onChange={(event) => type(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || line === null) return;
          event.preventDefault();
          onClose();
          view.focus();
        }}
        placeholder="Line number"
        aria-label="Line number"
        className="h-8 w-full rounded-md border-border/70 bg-background/60 typography-ui-label"
      />
      <div className="mt-2 rounded-md bg-primary/15 px-3 py-1.5 typography-ui-label text-foreground">
        {line === null
          ? `Current Line: ${startLine.number}. Type a line number between 1 and ${view.state.doc.lines} to navigate to.`
          : `Go to line ${line}`}
      </div>
    </div>
  );
}
