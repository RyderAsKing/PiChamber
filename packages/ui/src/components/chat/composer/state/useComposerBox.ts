/**
 * The message box's text and the draft it is saved as.
 *
 * A draft belongs to a (runtime, directory, session) identity. Switching any of
 * those saves the draft being left and loads the one being entered, so moving
 * between sessions neither loses typed text nor carries it into another
 * conversation. Writes wait while typing, but are made at every point where the
 * page may stop running (tab hidden, frozen, unloading, unmounting).
 */

import React from 'react';

import {
  getChatDraftIdentityKey,
  readChatDraft,
  subscribeChatDraftDeletion,
  writeChatDraft,
  type ChatDraftIdentity,
} from '@/lib/chatDraftPersistence';
import { shouldApplySentDraftClear, useInputStore } from '@/sync/input-store';
import type { ComposerEditorHandle } from '../editor/ComposerEditor';

const SAVE_DELAY_MS = 500;

export interface ComposerBox {
  editorRef: React.RefObject<ComposerEditorHandle | null>;
  /** The text now, without waiting for a render. */
  textRef: { current: string };
  /** File mentions picked by the user, for names that do not look like a path. One set for life. */
  mentions: Set<string>;
  /** The `!` or `!!` of a shell command, which the draft keeps and the text does not show. */
  marks: string;
  /** Shows `text`, with the caret at its end; `mentions` replaces the picked ones. */
  set: (text: string, mentions?: Iterable<string>) => void;
  /** Puts `text` at the caret and focuses the box. */
  insert: (text: string) => void;
  /** Shows `text` with the caret at `caret`, and focuses the box. */
  write: (text: string, caret: number) => void;
  /** Focuses the box once what is closing now has given the focus back. */
  focusSoon: () => void;
  /** Saves `text` as the draft of `identity` at once. */
  save: (identity: ChatDraftIdentity | null, text: string) => void;
  /** The draft the text in the box belongs to. */
  shown: ChatDraftIdentity | null;
  /** Empties the draft whose `text` has gone out, on screen as well. Words typed since then stay. */
  sent: (identity: ChatDraftIdentity | null, text: string) => void;
}

const keyOf = (identity: ChatDraftIdentity | null) => identity ? getChatDraftIdentityKey(identity) : '';

function createBox(draft: string, shown: ChatDraftIdentity | null, setText: (text: string) => void): ComposerBox {
  const marks = /^!{0,2}/.exec(draft)![0];
  const box: ComposerBox = {
    editorRef: { current: null },
    textRef: { current: draft.slice(marks.length) },
    marks,
    mentions: new Set(),
    shown,
    set(text, mentions) {
      if (mentions) {
        const picked = [...mentions];
        box.mentions.clear();
        for (const mention of picked) box.mentions.add(mention);
      }
      box.textRef.current = text;
      setText(text);
    },
    insert(text) {
      const editor = box.editorRef.current;
      // Right after a session switch the editor still holds the old text.
      if (editor?.getValue() !== box.textRef.current) {
        box.set(box.textRef.current + text);
        return;
      }
      editor.insertText(text);
      editor.focus({ preventScroll: true });
    },
    write(text, caret) {
      const editor = box.editorRef.current;
      if (editor) editor.replaceRange(0, editor.getValue().length, text, caret);
      else box.set(text);
      box.focusSoon();
    },
    focusSoon() {
      const focus = () => {
        const editor = box.editorRef.current;
        if (editor && !editor.isFocused()) editor.focus({ preventScroll: true });
      };
      requestAnimationFrame(focus);
      setTimeout(focus, 60);
    },
    save(identity, written) {
      if (!identity) return;
      const text = written && box.marks + written;
      const mentions = new Set([...box.mentions].filter((mention) => text.includes(`@${mention}`)));
      const saved = readChatDraft(identity);
      if (saved.text === text && saved.confirmedMentions.size === mentions.size && [...mentions].every((mention) => saved.confirmedMentions.has(mention))) return;
      writeChatDraft(identity, text, mentions);
    },
    sent(identity, text) {
      const key = keyOf(identity);
      if (key !== keyOf(box.shown)) {
        box.save(identity, '');
        return;
      }
      if (box.textRef.current === text) box.set('', []);
      box.save(identity, box.textRef.current);
      // The box that sent a message can be gone by the time Pi accepts it: the
      // transcript replaces the empty chat, and the new box started from the
      // draft that was still unsent. This is word for the one there now.
      useInputStore.getState().publishSentDraftClear(key, text);
    },
  };
  return box;
}

/** `draftKey` is the draft `text` belongs to, a render behind `identity`. `onSwitch` runs when the box moves on to another draft. */
export function useComposerBox(identity: ChatDraftIdentity | null, onSwitch: () => void): { text: string; draftKey: string; box: ComposerBox } {
  const [restored] = React.useState(() => readChatDraft(identity));
  const [box] = React.useState(() => {
    const created = createBox(restored.text, identity, (next) => setText(next));
    for (const mention of restored.confirmedMentions) created.mentions.add(mention);
    return created;
  });
  const [text, setText] = React.useState(box.textRef.current);
  const key = keyOf(identity);
  const [draftKey, setDraftKey] = React.useState(key);
  const onSwitchRef = React.useRef(onSwitch);
  React.useEffect(() => { onSwitchRef.current = onSwitch; });

  // A restored draft is selected, so typing replaces it.
  React.useEffect(() => {
    if (restored.text) requestAnimationFrame(() => box.editorRef.current?.selectAll());
  }, [box, restored]);

  React.useEffect(() => {
    // The files belong to the same draft. The store keeps track of whose they
    // are, so a box mounted while a session loads cannot adopt another's.
    useInputStore.getState().activateAttachmentsDraft(key);
    if (keyOf(box.shown) === key) return;
    box.save(box.shown, box.textRef.current);
    box.shown = identity;
    setDraftKey(key);
    const next = readChatDraft(identity);
    box.set(next.text, next.confirmedMentions);
    onSwitchRef.current();
    if (next.text) requestAnimationFrame(() => box.editorRef.current?.selectAll());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key stands for the identity
  }, [box, key]);

  React.useEffect(() => {
    const timer = setTimeout(() => box.save(box.shown, box.textRef.current), SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [box, key, text]);

  React.useEffect(() => {
    const saveNow = () => box.save(box.shown, box.textRef.current);
    const onVisibilityChange = () => { if (document.visibilityState === 'hidden') saveNow(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('freeze', saveNow);
    window.addEventListener('pagehide', saveNow);
    // Deleting the open session, or its draft, empties the box.
    const unsubscribe = subscribeChatDraftDeletion((deleted) => {
      if (keyOf(box.shown) === keyOf(deleted)) box.set('', []);
    });
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('freeze', saveNow);
      window.removeEventListener('pagehide', saveNow);
      unsubscribe();
      saveNow();
    };
  }, [box]);

  const sentDraftClear = useInputStore((state) => state.sentDraftClear);
  React.useEffect(() => {
    if (!sentDraftClear || !key || sentDraftClear.draftKey !== key) return;
    useInputStore.getState().consumeSentDraftClear(sentDraftClear.nonce);
    if (shouldApplySentDraftClear(sentDraftClear, key, box.textRef.current)) box.set('', []);
    else box.save(box.shown, box.textRef.current);
  }, [box, key, sentDraftClear]);

  return { text, draftKey, box };
}
