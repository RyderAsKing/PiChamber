import React from 'react';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { piClient } from '@/lib/pi/client';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import type { ComposerBox } from './useComposerBox';

const DRAFT_DELAY_MS = 250;

let lastRevision = Date.now();
const nextRevision = () => (lastRevision = Math.max(lastRevision + 1, Date.now()));

/**
 * What the session's extensions do with the message box: write into it, and,
 * where one asked to, follow what is typed in it.
 */
export function useExtensionEditor(box: ComposerBox, text: string, sessionId: string | null, directory: string | null): void {
  const topic = sessionId ? `session:${sessionId}` as const : 'chrome';

  const lastWrite = usePiSessionSnapshot(
    (state) => {
      const session = sessionId ? state.reducer.bySession.get(sessionId) : undefined;
      return session?.extensionEditorOps?.at(-1)?.sequence ?? session?.extensionEditor?.sequence;
    },
    Object.is,
    topic,
    sessionId ?? '',
  );
  React.useEffect(() => {
    if (!sessionId || lastWrite === undefined) return;
    const store = getPiSessionStore();
    const session = store.getState().reducer.bySession.get(sessionId);
    const writes = session?.extensionEditorOps ?? (session?.extensionEditor ? [session.extensionEditor] : []);
    if (writes.length === 0) return;
    // Only what follows the last whole text still counts.
    const whole = writes.map((write) => write.mode !== 'paste').lastIndexOf(true);
    const written = writes.slice(Math.max(whole, 0)).map((write) => write.text).join('');
    if (whole === -1) box.insert(written);
    else box.set(written, []);
    store.consumeExtensionEditor(sessionId, writes.at(-1)!.sequence);
  }, [box, lastWrite, sessionId]);

  const followed = usePiSessionSnapshot(
    (state) => Boolean(sessionId && state.reducer.bySession.get(sessionId)?.extensionDraftTracked),
    Object.is,
    topic,
    sessionId ?? '',
  );
  const directoryRef = React.useRef(directory);
  React.useEffect(() => { directoryRef.current = directory; });
  const sendRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => {
    if (!sessionId || !followed) return;
    let sent: string | null = null;
    const send = () => {
      if (document.visibilityState !== 'visible' || !document.hasFocus?.()) return;
      const draft = box.textRef.current;
      if (draft === sent) return;
      sent = draft;
      piClient.updateExtensionDraft({
        sessionId,
        text: draft,
        revision: nextRevision(),
        ...(directoryRef.current ? { directory: directoryRef.current } : {}),
      }).catch(() => { if (sent === draft) sent = null; });
    };
    send();
    sendRef.current = send;
    window.addEventListener('focus', send);
    document.addEventListener('visibilitychange', send);
    return () => {
      sendRef.current = null;
      window.removeEventListener('focus', send);
      document.removeEventListener('visibilitychange', send);
    };
  }, [box, followed, sessionId]);

  // An extension that follows nothing must not cost anything per key.
  const followedText = followed ? text : null;
  React.useEffect(() => {
    if (followedText === null) return;
    const timer = setTimeout(() => sendRef.current?.(), DRAFT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [followedText]);
}
