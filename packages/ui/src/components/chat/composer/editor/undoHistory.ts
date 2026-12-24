import { history } from '@codemirror/commands';
import { Compartment, type Extension } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

const compartment = new Compartment();
/** The draft each view last showed. A kept view outlives the component. */
const drafts = new WeakMap<object, string>();

/** What Ctrl+Z can take back. */
export const undoHistory = (): Extension => compartment.of(history());

/** Forgets the edits of the draft shown before `draft`, so undo cannot bring its text into this one. */
export function keepUndoWithin(view: Pick<EditorView, 'dispatch'>, draft: string): void {
    const previous = drafts.get(view);
    drafts.set(view, draft);
    if (previous === undefined || previous === draft) return;
    // The history starts anew only when it was gone for a moment.
    view.dispatch({ effects: compartment.reconfigure([]) });
    view.dispatch({ effects: compartment.reconfigure(history()) });
}
