import React from 'react';

export type ContentChangeReason = 'structural' | 'animation';

/** Rows still arrive for this long after a turn ends. */
const SETTLE_MS = 300;
/** A scroll of our own is recognised for this long, this close to where it went. */
const OWN_SCROLL_MS = 1500;
const OWN_SCROLL_PX = 2;
/** A row that opens changes size on every frame for about this long. */
const ANIMATION_MS = 350;
/**
 * New rows grow while they are drawn, on a busy machine seconds later: the end
 * is held for this long, or until the reader does something in the chat.
 */
const HOLD_MS = 8000;
const FINGER_SLIP_PX = 2;
const RELEASE_KEYS = ['ArrowUp', 'PageUp', 'Home'];

const distanceFromEnd = (chat: HTMLElement) => chat.scrollHeight - chat.scrollTop - chat.clientHeight;
const canScroll = (chat: HTMLElement) => chat.scrollHeight - chat.clientHeight > 1;

/** A list under the pointer that can still scroll up keeps the gesture for itself. */
const isForInnerList = (chat: HTMLElement, target: EventTarget | null): boolean => {
  const list = target instanceof Element ? target.closest('[data-scrollable]') : null;
  return list !== null && list !== chat && list.scrollTop > 0;
};

type View = { isPinned: boolean; showScrollButton: boolean };

/**
 * Keeps the end of the chat in view while the reader is there. Scrolling up
 * lets go of it; coming back to the end, or sending, takes hold of it again.
 */
const createChatFollow = (show: React.Dispatch<React.SetStateAction<View>>) => {
  let chat: HTMLElement | null = null;
  let isFollowing = true;
  let isWorking = false;
  let isMobile = false;
  let isKeyboardMoving = false;
  let settledAt = 0;
  let animatedUntil = 0;
  let ownScroll = { top: 0, until: 0 };
  let heldUntil = 0;
  let placeKeptUntil = 0;
  let lastTop = 0;
  let lastWidth = 0;

  const findMessage = (messageId: string) => chat?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
  /** Where a message starts in the chat, wherever the chat is scrolled to. */
  const placeOf = (message: Element) => message.getBoundingClientRect().top + (chat?.scrollTop ?? 0);

  /** The empty space under the last message counts as the end. */
  const isNearEnd = (element: HTMLElement) =>
    distanceFromEnd(element) <= (isMobile ? 40 : Math.max(48, element.clientHeight * 0.1));

  const update = () => {
    const isAway = !isFollowing && chat !== null && canScroll(chat) && !isNearEnd(chat);
    show((view) => (view.isPinned === isFollowing && view.showScrollButton === isAway
      ? view : { isPinned: isFollowing, showScrollButton: isAway }));
  };
  const goToEnd = () => {
    if (!chat) return;
    ownScroll = { top: Math.max(0, chat.scrollHeight - chat.clientHeight), until: Date.now() + OWN_SCROLL_MS };
    chat.scrollTop = chat.scrollHeight + 4096;
  };
  const isHeld = () => Date.now() < heldUntil;
  const holdEnd = () => {
    goToEnd();
    heldUntil = Date.now() + HOLD_MS;
  };
  const keepUp = () => {
    if (isFollowing && (isWorking || isHeld() || Date.now() < settledAt)) goToEnd();
  };

  /** A session opens at its end; the button and sending go there. */
  const follow = () => {
    isFollowing = true;
    holdEnd();
    update();
  };
  const release = () => {
    heldUntil = 0;
    if (!chat || !isFollowing) return;
    isFollowing = !canScroll(chat);
    update();
  };

  const onScroll = () => {
    if (!chat) return;
    const isScrollingDown = chat.scrollTop > lastTop + 0.5;
    lastTop = chat.scrollTop;
    if (!canScroll(chat)) isFollowing = true;
    // A panel that closes can bring the end to a reader who did not go there.
    else if (isNearEnd(chat)) isFollowing ||= isScrollingDown || (Date.now() >= placeKeptUntil && distanceFromEnd(chat) <= OWN_SCROLL_PX);
    else {
      const isOwn = Date.now() < ownScroll.until && Math.abs(chat.scrollTop - ownScroll.top) < OWN_SCROLL_PX;
      // While the end is held, only a gesture lets go: rows that get their
      // real height move the chat too.
      if (isHeld()) goToEnd();
      else if (isFollowing && (isOwn || Date.now() < animatedUntil)) keepUp();
      else release();
    }
    update();
  };
  const onResize = () => {
    if (!chat || isKeyboardMoving) return update();
    const { clientWidth } = chat;
    // From or to zero the chat was hidden, not resized.
    const isRewrapped = lastWidth > 0 && clientWidth > 0 && clientWidth !== lastWidth;
    lastWidth = clientWidth;
    if (!canScroll(chat)) isFollowing = true;
    // A side panel or a rotation wraps every row anew over the next frames.
    else if (isFollowing && isRewrapped) holdEnd();
    else keepUp();
    update();
  };

  return {
    follow,
    release,
    setMobile: (value: boolean) => { isMobile = value; },
    setWorking: (value: boolean) => {
      isWorking = value;
      if (!value) settledAt = Date.now() + SETTLE_MS;
      else if (isFollowing) follow();
    },
    /** A row that came while nothing runs: a notice, a shell command, a message from another device. */
    rowAdded: () => {
      if (isFollowing && !isWorking) holdEnd();
      update();
    },
    contentChanged: (reason?: ContentChangeReason) => {
      if (reason === 'animation') animatedUntil = Date.now() + ANIMATION_MS;
      keepUp();
      update();
    },
    /**
     * A panel above a message is about to close by itself. A reader at the end
     * stays there, wherever the message is. One further up keeps the message
     * where they see it. False when that cannot be: the message is not drawn
     * or out of their view, as they may be reading the panel, or the chat is
     * scrolled by less than the panel takes away.
     */
    closeAbove: (panelId: string, messageId: string): boolean => {
      if (isFollowing) {
        holdEnd();
        return true;
      }
      const scroller = chat;
      const panel = scroller?.querySelector(`#${CSS.escape(panelId)}`);
      const message = findMessage(messageId);
      if (!scroller || !panel || !message) return false;
      if (scroller.scrollTop < panel.getBoundingClientRect().height) return false;
      const view = scroller.getBoundingClientRect();
      const { top, bottom } = message.getBoundingClientRect();
      if (bottom <= view.top || top >= view.bottom) return false;
      placeKeptUntil = Date.now() + ANIMATION_MS;
      let place = placeOf(message);
      let scrolledTo = scroller.scrollTop;
      // What a whole-pixel scroll position could not take, for the next frame.
      let owed = 0;
      const keepPlace = () => {
        const now = findMessage(messageId);
        if (!now || chat !== scroller || isFollowing) return;
        // At the end and further up than before, the browser moved the chat:
        // it got too short. That is taken back; the reader's own scroll is not.
        const isCutShort = scroller.scrollTop < scrolledTo && distanceFromEnd(scroller) < 1;
        const from = isCutShort ? scrolledTo : scroller.scrollTop;
        const next = placeOf(now);
        owed += next - place;
        place = next;
        if (owed !== 0) scroller.scrollTop = from + owed;
        scrolledTo = scroller.scrollTop;
        owed -= scrolledTo - from;
        if (Date.now() < placeKeptUntil) requestAnimationFrame(keepPlace);
      };
      requestAnimationFrame(keepPlace);
      return true;
    },
    attach: (element: HTMLElement) => {
      chat = element;
      lastTop = element.scrollTop;
      lastWidth = element.clientWidth;
      let fingerY: number | null = null;
      const listeners = new AbortController();
      const on = <Type extends keyof HTMLElementEventMap>(type: Type, run: (event: HTMLElementEventMap[Type]) => void) =>
        element.addEventListener(type, run, { passive: true, signal: listeners.signal });
      on('scroll', onScroll);
      on('wheel', ({ deltaY, target }) => { if (deltaY < 0 && !isForInnerList(element, target)) release(); });
      on('touchstart', ({ touches }) => { fingerY = touches.item(0)?.clientY ?? null; });
      on('touchmove', ({ touches, target }) => {
        const from = fingerY;
        fingerY = touches.item(0)?.clientY ?? null;
        if (from !== null && fingerY !== null && fingerY - from > FINGER_SLIP_PX && !isForInnerList(element, target)) release();
      });
      on('keydown', ({ key, altKey, ctrlKey, metaKey }) => {
        if (RELEASE_KEYS.includes(key) && !altKey && !ctrlKey && !metaKey) release();
      });
      const onWindow = (type: string, run: (event: Event) => void, capture = false) =>
        window.addEventListener(type, run, { capture, signal: listeners.signal });
      onWindow('pointerdown', ({ target }) => {
        if (!(target instanceof Element)) return;
        if (target.closest('[data-overlay-scrollbar-thumb]')) release();
        else if (element.contains(target)) heldUntil = 0;
      }, true);
      // Find in page (Ctrl+F) moves the chat too, from wherever the focus is.
      onWindow('keydown', (event) => {
        const { ctrlKey, metaKey, target } = event as KeyboardEvent;
        if (ctrlKey || metaKey || element.contains(target as Node)) heldUntil = 0;
      }, true);
      onWindow('oc:keyboard-anim', (event) => {
        isKeyboardMoving = true;
        animatedUntil = Date.now() + (event as CustomEvent<{ durationMs: number }>).detail.durationMs + ANIMATION_MS;
      });
      onWindow('oc:keyboard-settled', () => {
        isKeyboardMoving = false;
        if (isFollowing) goToEnd();
        update();
      });
      const sizes = new ResizeObserver(onResize);
      sizes.observe(element);
      if (element.firstElementChild) sizes.observe(element.firstElementChild);
      return () => {
        listeners.abort();
        sizes.disconnect();
        isKeyboardMoving = false;
        chat = null;
      };
    },
  };
};

export interface ChatAutoFollowOptions {
  /** The chat is on screen. A session opened behind something else goes to its end once it shows. */
  isActive: boolean;
  sessionKey: string | null;
  messageCount: number;
  /** The newest row that is not a message, as extension notices are. Their list has a limit, so a count would not do. */
  latestTailEntryId?: string | null;
  isWorking: boolean;
  isMobile: boolean;
}

export const useChatAutoFollow = ({
  isActive, sessionKey, messageCount, latestTailEntryId = null, isWorking, isMobile,
}: ChatAutoFollowOptions) => {
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const [container, setContainer] = React.useState<HTMLDivElement | null>(null);
  const [view, setView] = React.useState<View>({ isPinned: true, showScrollButton: false });
  const [chat] = React.useState(() => createChatFollow(setView));

  // The scroller comes and goes with what the chat shows.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  React.useLayoutEffect(() => { setContainer(scrollRef.current); });
  React.useLayoutEffect(() => (container ? chat.attach(container) : undefined), [chat, container]);
  React.useLayoutEffect(() => chat.setMobile(isMobile), [chat, isMobile]);
  React.useLayoutEffect(() => chat.setWorking(isWorking), [chat, isWorking]);

  const opened = React.useRef<{ container: HTMLElement; sessionKey: string } | null>(null);
  React.useLayoutEffect(() => {
    if (!isActive || !container || !sessionKey) return;
    if (opened.current?.container === container && opened.current.sessionKey === sessionKey) return;
    opened.current = { container, sessionKey };
    chat.follow();
  }, [chat, container, isActive, sessionKey]);

  const tail = React.useRef({ sessionKey, messageCount, latestTailEntryId });
  React.useEffect(() => {
    const before = tail.current;
    tail.current = { sessionKey, messageCount, latestTailEntryId };
    if (before.sessionKey !== sessionKey) return;
    if (messageCount > before.messageCount || (latestTailEntryId !== null && latestTailEntryId !== before.latestTailEntryId)) chat.rowAdded();
  }, [chat, latestTailEntryId, messageCount, sessionKey]);

  return {
    scrollRef,
    container,
    ...view,
    contentChanged: chat.contentChanged,
    closeAbove: chat.closeAbove,
    goToEnd: chat.follow,
    release: chat.release,
  };
};
