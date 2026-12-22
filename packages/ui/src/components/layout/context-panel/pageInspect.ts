import React from 'react';

import { toast } from '@/components/ui';
import { formatPreviewAnnotationMarkdown, type PreviewElementMetadata } from '@/lib/preview/screenshot-capture';
import { attachContext, useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';

/** Whether a chat is there to attach to; says so when none is. */
export const canAttach = (what: 'annotations' | 'logs'): boolean => {
  const { currentSessionId, newSessionDraft } = useSessionUIStore.getState();
  if (currentSessionId || newSessionDraft?.open) return true;
  toast.error(`Open a chat session before attaching preview ${what}`);
  return false;
};

type PageLook = { viewport: { width: number; height: number }; devicePixelRatio?: number; screenshot: File | null };

const INTRO = 'This is a selected DOM element from the in-app preview.';

/** Attaches a picked element to the chat. A page whose picture fails is described without one. */
export const attachElement = async (
  target: PreviewElementMetadata,
  pageUrl: string,
  viewport: PageLook['viewport'],
  look: () => Promise<PageLook | null>,
): Promise<void> => {
  if (!canAttach('annotations')) return;
  const page = await look().catch(() => null) ?? { viewport, screenshot: null };
  let screenshotAttached = false;
  if (page.screenshot) {
    screenshotAttached = await useInputStore.getState().addAttachedFile(page.screenshot).catch(() => false);
  }
  attachContext('page-element.md', formatPreviewAnnotationMarkdown({
    pageUrl,
    viewport: page.viewport,
    devicePixelRatio: page.devicePixelRatio ?? (window.devicePixelRatio || 1),
    target,
    screenshotAttached,
    intro: screenshotAttached
      ? `${INTRO} A screenshot of the visible preview area with the selected element highlighted is attached.`
      : INTRO,
  }));
  toast.success('Preview annotation attached to chat');
};

/** Escape leaves inspect mode before the page or the app sees it. */
export const useEscapeLeaves = (active: boolean, leave: () => void): void => {
  const leaveRef = React.useRef(leave);
  leaveRef.current = leave;
  React.useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      leaveRef.current();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active]);
};
