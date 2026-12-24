import React from 'react';
import { createPortal } from 'react-dom';

import { Icon } from '@/components/icon/Icon';
import { cn } from '@/lib/utils';
import { mobileSurfaceRoot } from './surfaceRoot';

const ENTER_DELAY_MS = 16;
const ENTER_DURATION_MS = 200;
const FOCUSABLE = ['button', '[href]', 'input', 'select', 'textarea', '[tabindex]:not([tabindex="-1"])']
  .map((selector) => `${selector}:not([disabled], [aria-hidden="true"])`)
  .join(', ');

type MobileFullscreenSurfaceProps = {
  onClose: () => void;
  /** Names the page, and heads it unless the page brings its own header. */
  title: string;
  headerless?: boolean;
  /**
   * `dialog` packs the same surface into a centered card over a scrim instead
   * of covering the app, for tablets, where a stretched page is mostly empty.
   */
  variant?: 'fullscreen' | 'dialog';
  children: React.ReactNode;
};

/** Fullscreen overlay surface for the phone layout: covers the whole app
    (including the header), slides in from the right like a navigation push,
    and closes via the header back arrow, Escape, or the Android back button. */
export const MobileFullscreenSurface: React.FC<MobileFullscreenSurfaceProps> = ({
  onClose,
  title,
  headerless = false,
  variant = 'fullscreen',
  children,
}) => {
  const [entered, setEntered] = React.useState(false);
  // Its content mounts when the slide has ended, so that drawing it does not
  // disturb the slide. The timer is for a slide that never reports its end.
  const [contentReady, setContentReady] = React.useState(false);
  const surfaceRef = React.useRef<HTMLElement | null>(null);
  // Focus is taken once, on opening: were `onClose` a dependency below, every
  // render of the parent would take it from the field the user is typing in.
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  React.useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const previousFocus = document.activeElement as HTMLElement | null;
    document.body.style.overflow = 'hidden';
    const getFocusable = () => Array.from(surfaceRef.current!.querySelectorAll<HTMLElement>(FOCUSABLE));
    const focus = (element: HTMLElement | undefined) => (element ?? surfaceRef.current!).focus({ preventScroll: true });

    const enterTimer = window.setTimeout(() => {
      setEntered(true);
      focus(getFocusable()[0]);
    }, ENTER_DELAY_MS);
    const contentTimer = window.setTimeout(() => setContentReady(true), ENTER_DELAY_MS + ENTER_DURATION_MS + 80);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
      if (event.key !== 'Tab') return;
      const focusable = getFocusable();
      const [leaving, entering] = event.shiftKey ? [focusable[0], focusable.at(-1)] : [focusable.at(-1), focusable[0]];
      if (leaving && document.activeElement !== leaving) return;
      event.preventDefault();
      focus(entering);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(enterTimer);
      window.clearTimeout(contentTimer);
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', handleKeyDown);
      previousFocus?.focus({ preventScroll: true });
    };
  }, []);

  const isDialog = variant === 'dialog';

  const surface = (
    <section
      ref={surfaceRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
      className={cn(
        'flex flex-col bg-background text-foreground',
        isDialog
          ? 'h-[min(88dvh,860px)] w-full max-w-[720px] overflow-hidden rounded-2xl border border-border/70 shadow-[0_24px_64px_rgb(0_0_0_/_0.32)]'
          : 'oc-keyboard-inset-surface fixed inset-0 z-50',
      )}
      style={isDialog ? {
        // Scale/fade instead of the push slide: the card is not a navigation
        // step, and a settled `transform: none` keeps it off its own
        // compositing layer (iOS clips those to the safe-area viewport).
        opacity: entered ? 1 : 0,
        transform: entered ? 'none' : 'scale(0.97)',
        transition: `opacity ${ENTER_DURATION_MS}ms ease-out, transform ${ENTER_DURATION_MS}ms cubic-bezier(0.32, 0.72, 0, 1)`,
      } : {
        paddingTop: 'var(--oc-safe-area-top, 0px)',
        // Push-style enter: slide in from the right edge; settled state drops
        // the transform entirely so the surface isn't kept on a compositing
        // layer (iOS clips those to the safe-area viewport).
        transform: entered ? 'none' : 'translateX(100%)',
        transition: `transform ${ENTER_DURATION_MS}ms cubic-bezier(0.32, 0.72, 0, 1)`,
      }}
      onTransitionEnd={(event) => {
        if (entered && event.target === event.currentTarget && event.propertyName === 'transform') {
          setContentReady(true);
        }
      }}
    >
      {!headerless ? (
        <header className="flex h-[var(--oc-header-height,56px)] shrink-0 items-center gap-2 border-b border-border/70 px-3">
          <button
            type="button"
            className="-ml-1 flex size-10 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            aria-label={"Close"}
            onClick={onClose}
            style={{ touchAction: 'manipulation' }}
          >
            <Icon name="close" className="size-5" />
          </button>
          <div className="min-w-0 flex-1 px-1">
            <h2 className="truncate typography-ui-label text-foreground">{title}</h2>
          </div>
        </header>
      ) : null}
      <div className="min-h-0 flex-1 overflow-hidden">
        {contentReady ? (
          <div className="h-full" style={{ animation: 'oc-surface-content-in 200ms ease-out' }}>
            {children}
          </div>
        ) : null}
      </div>
      <style>{'@keyframes oc-surface-content-in { from { opacity: 0 } to { opacity: 1 } }'}</style>
    </section>
  );

  if (!isDialog) return createPortal(surface, mobileSurfaceRoot('pages'));

  return createPortal(
    <div
      className="oc-keyboard-inset-surface fixed inset-0 z-50 flex items-center justify-center p-4 transition-opacity duration-200 ease-out"
      style={{
        background: 'rgb(0 0 0 / 0.45)',
        opacity: entered ? 1 : 0,
        paddingTop: 'max(1rem, var(--oc-safe-area-top, 0px))',
      }}
      onClick={onClose}
    >
      <div className="flex w-full max-w-[720px] justify-center" onClick={(event) => event.stopPropagation()}>
        {surface}
      </div>
    </div>,
    mobileSurfaceRoot('pages'),
  );
};
