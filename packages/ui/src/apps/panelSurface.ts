import { createRef, type CSSProperties } from 'react';

import { prefersReducedMotion } from '@/lib/device';

export type PanelSide = 'left' | 'right';

/**
 * How a finger moves a side panel. The styles go straight to the page, so a
 * drag renders nothing in React and moves the chat's layout only once, when
 * the open state changes. What `settle` writes is what React renders for that
 * state, so the two never disagree afterwards.
 */
export interface PanelSurface {
  width(): number;
  /** The finger takes hold: the panel is visible and stops animating. */
  grab(): void;
  /** 0 is closed, 1 is open. */
  follow(openness: number): void;
  settle(open: boolean): void;
}

const DRAWER_MS = 320;
const PANEL_MS = 200;

const animate = (property: string, durationMs: number): string =>
  (prefersReducedMotion() ? 'none' : `${property} ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`);

/** No transform at all once open: iOS clips a composited layer to the safe area. */
const position = (side: PanelSide, openness: number): string =>
  (openness === 1 ? 'none' : `translateX(${(side === 'left' ? openness - 1 : 1 - openness) * 100}%)`);

export const phoneDrawerStyles = (side: PanelSide, open: boolean) => ({
  // Hidden only after it has slid out.
  root: {
    pointerEvents: open ? 'auto' : 'none',
    visibility: open ? 'visible' : 'hidden',
    transition: open ? 'none' : `visibility 0s linear ${DRAWER_MS}ms`,
  },
  scrim: { opacity: open ? 1 : 0, transition: animate('opacity', DRAWER_MS) },
  drawer: { transform: position(side, open ? 1 : 0), transition: animate('transform', DRAWER_MS) },
}) satisfies Record<string, CSSProperties>;

/** A drawer over the chat, with a scrim behind it. */
export const createPhoneDrawer = (side: PanelSide) => {
  const root = createRef<HTMLDivElement>();
  const scrim = createRef<HTMLButtonElement>();
  const drawer = createRef<HTMLDivElement>();
  const write = (styles: { root?: CSSProperties; scrim?: CSSProperties; drawer?: CSSProperties }) => {
    Object.assign(root.current?.style ?? {}, styles.root);
    Object.assign(scrim.current?.style ?? {}, styles.scrim);
    Object.assign(drawer.current?.style ?? {}, styles.drawer);
  };
  return {
    side,
    root,
    scrim,
    drawer,
    width: () => drawer.current?.offsetWidth || window.innerWidth,
    grab: () => write({
      root: { visibility: 'visible', transition: 'none' },
      scrim: { transition: 'none' },
      drawer: { transition: 'none' },
    }),
    follow: (openness: number) => write({
      scrim: { opacity: openness },
      drawer: { transform: position(side, openness) },
    }),
    settle: (open: boolean) => write(phoneDrawerStyles(side, open)),
  } satisfies PanelSurface & Record<string, unknown>;
};

export const tabletPanelStyles = (side: PanelSide, open: boolean): CSSProperties =>
  ({ transform: position(side, open ? 1 : 0), transition: animate('transform', PANEL_MS) });

/**
 * A panel beside the chat, in two layers: the shell takes the room and is as
 * wide as the open state says, the content keeps the full width and slides.
 * While a finger drags it, the content shows past the shell, over the chat.
 */
export const createTabletPanel = (side: PanelSide) => {
  const shell = createRef<HTMLElement>();
  const content = createRef<HTMLDivElement>();
  let settled: number | undefined;
  const write = (target: HTMLElement | null, styles: CSSProperties) => { Object.assign(target?.style ?? {}, styles); };
  return {
    side,
    shell,
    content,
    width: () => content.current?.offsetWidth || window.innerWidth,
    grab: () => {
      window.clearTimeout(settled);
      write(shell.current, { overflow: 'visible', zIndex: 40 });
      write(content.current, { transition: 'none' });
    },
    follow: (openness: number) => write(content.current, { transform: position(side, openness) }),
    settle: (open: boolean) => {
      write(content.current, tabletPanelStyles(side, open));
      settled = window.setTimeout(() => write(shell.current, { overflow: '', zIndex: '' }), PANEL_MS + 20);
    },
  } satisfies PanelSurface & Record<string, unknown>;
};
