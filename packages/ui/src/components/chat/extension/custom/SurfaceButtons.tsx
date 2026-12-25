import * as React from 'react';

import { Button } from '@/components/ui/button';
import type { PiExtensionSurfaceState } from '@/lib/pi/reducers/customSurfaceReducers';
import { cn } from '@/lib/utils';
import { focusSurfaceElement, surfaceSelector } from './surfaceDom';
import { closeSurface, revealSurface } from './surfaceTransport';

/**
 * Presses Esc for the extension, Pi's key for closing. It does what Esc does
 * in Pi's terminal, so an extension that asks first, or only stops work on
 * the first Esc, stays open until the next press.
 */
export const EscButton: React.FC<{ sessionId: string; surface: PiExtensionSurfaceState }> = ({ sessionId, surface }) => {
  const press = (button: HTMLButtonElement) => {
    closeSurface(sessionId, surface.surfaceId);
    // Pressed from the keyboard: give the keys back to the surface at once.
    // Keys typed now queue behind the Esc, and a confirmation the Esc opens
    // takes focus from the surface when it arrives.
    if (document.activeElement !== button) return;
    const element = document.querySelector<HTMLElement>(surfaceSelector(surface.surfaceId));
    if (element && element.tabIndex >= 0) focusSurfaceElement(surface.surfaceId);
  };
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="shrink-0 px-1.5 font-sans text-muted-foreground hover:text-foreground"
      aria-label={`Press Esc in ${surface.title}`}
      title="Press Esc"
      // A click keeps focus (and the keys) where it is.
      onPointerDown={(event) => event.preventDefault()}
      onClick={(event) => press(event.currentTarget)}
    >
      Esc
    </Button>
  );
};

/**
 * Show, on the row of an overlay its own `visible()` rule keeps off this
 * screen, and Hide, on its title tab once shown. The daemon does both, so
 * the overlay it shows is the real one: laid out for this screen, focused,
 * and taking keys.
 */
export const RevealButton: React.FC<{ sessionId: string; surface: PiExtensionSurfaceState; show: boolean }> = ({ sessionId, surface, show }) => {
  const [sending, setSending] = React.useState(false);
  return (
    <Button
      type="button"
      variant={show ? 'outline' : 'ghost'}
      size="xs"
      className={cn('shrink-0 font-sans', !show && 'px-1.5 text-muted-foreground hover:text-foreground')}
      aria-label={`${show ? 'Show' : 'Hide'} ${surface.title}`}
      disabled={sending}
      // A click keeps focus (and the keys) where it is.
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        setSending(true);
        void revealSurface(sessionId, surface, show).finally(() => setSending(false));
      }}
    >
      {show ? 'Show' : 'Hide'}
    </Button>
  );
};
