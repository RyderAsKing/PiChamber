import { observeNativeKeyboardHeight } from '@/lib/hardwareKeyboard';
import { getClientPlatform } from '@/lib/platform';
import type { UndoList } from './undoList';

const RISE_MS = 250;
/** Putting it away reads faster than bringing it up. */
const FALL_MS = 200;
const EASING = 'cubic-bezier(0.38, 0.7, 0.125, 1)';
/** How long after the rise iOS takes to put its own caret in place. */
const CARET_MS = 250;

/** What rides on the keyboard, and which share of the way: a centred title ends up half as far. */
const RIDERS = [['.oc-mobile-composer', 1], ['.oc-draft-center', 0.5]] as const;

const isTextInput = (node: unknown): boolean =>
  node instanceof HTMLElement
  && (node.tagName === 'TEXTAREA' || node.tagName === 'INPUT' || node.isContentEditable);

/** The chat follows its end again, and the terminal and pickers measure themselves. */
const announceSettled = () => window.dispatchEvent(new CustomEvent('oc:keyboard-settled'));
const announceSlide = (durationMs: number) =>
  window.dispatchEvent(new CustomEvent('oc:keyboard-anim', { detail: { durationMs } }));

/**
 * Keeps the composer on the on-screen keyboard in the native app. Android
 * resizes the window for it, so there the page only hears that it is up. iOS
 * lays it over the page: the composer slides with it by transform alone, and
 * the shell takes its new height once, at the moment nobody can see it (behind
 * the keyboard, or as the slide ends). mobile.css has the other half.
 */
export const startNativeKeyboard = async (undo: UndoList): Promise<void> => {
  const { Keyboard } = await import('@capacitor/keyboard');
  const root = document.documentElement;
  const { classList, style } = root;

  if (getClientPlatform() === 'android') {
    undo.add(() => classList.remove('oc-keyboard-open'));
    undo.add(await Keyboard.addListener('keyboardWillShow', ({ keyboardHeight }) => {
      observeNativeKeyboardHeight(keyboardHeight);
      classList.add('oc-keyboard-open');
      // The composer grew on the tap: the chat follows now, so the window's resize is the only movement left.
      announceSettled();
    }));
    undo.add(await Keyboard.addListener('keyboardDidShow', announceSettled));
    undo.add(await Keyboard.addListener('keyboardWillHide', () => classList.remove('oc-keyboard-open')));
    undo.add(await Keyboard.addListener('keyboardDidHide', announceSettled));
    return;
  }

  // The bar with arrows and Done only takes room: there is one field.
  await Keyboard.setAccessoryBarVisible({ isVisible: false }).catch(() => undefined);

  const setHeight = (name: string, px: number) => style.setProperty(name, `${Math.max(0, Math.round(px))}px`);
  const riders = () => RIDERS.flatMap(([selector, share]) => {
    const element = document.querySelector<HTMLElement>(selector);
    return element ? [{ style: element.style, share }] : [];
  });
  // Inline: WebKit does not reliably animate a transform whose value comes from a CSS variable.
  const lift = (px: number, transition: string) => riders().forEach((rider) => {
    rider.style.transition = transition;
    rider.style.transform = `translateY(${-px * rider.share}px)`;
  });
  const slide = (durationMs: number) => `transform ${durationMs}ms ${EASING}`;

  let state: 'down' | 'rising' | 'up' = 'down';
  /** The shell's bottom safe area, which it gives up while the keyboard is there. */
  let safeArea = 0;
  /** How much higher the composer sits with the keyboard up. */
  let height = 0;
  let settling: number | undefined;
  let caret: number | undefined;

  const settle = (afterMs: number, end: 'up' | 'down', layoutHeight: number) => {
    settling = window.setTimeout(() => {
      state = end;
      // In one frame, so nothing is seen to move.
      classList.remove('oc-kb-animating');
      setHeight('--oc-kb-layout', layoutHeight);
      riders().forEach((rider) => Object.assign(rider.style, { transition: '', transform: '' }));
      announceSettled();
    }, afterMs + 20);
  };

  const rise = ({ keyboardHeight }: { keyboardHeight: number }) => {
    window.clearTimeout(settling);
    window.clearTimeout(caret);
    observeNativeKeyboardHeight(keyboardHeight);
    if (state !== 'up') {
      const shell = document.querySelector('.oc-mobile-app-shell');
      safeArea = shell ? parseFloat(getComputedStyle(shell).paddingBottom) || 0 : 0;
    }
    // Already up, it only changes size (another language, emoji): the shell has the old height.
    const alreadyUp = state === 'up' ? height : 0;
    height = Math.max(0, keyboardHeight - safeArea);
    if (state === 'down') state = 'rising';

    // The caret is a native layer that ignores transforms and would fly after the field: hidden until it lands.
    classList.add('oc-keyboard-open', 'oc-kb-animating', 'oc-kb-caret-hold');
    setHeight('--oc-keyboard-inset', keyboardHeight);
    lift(height - alreadyUp, slide(RISE_MS));
    // Room at the chat's end now, so its last line moves as the keyboard starts and not after it.
    setHeight('--oc-kb-scroll-inset', height);
    announceSettled();
    announceSlide(RISE_MS);
    settle(RISE_MS, 'up', keyboardHeight);
    caret = window.setTimeout(() => classList.remove('oc-kb-caret-hold'), RISE_MS + 20 + CARET_MS);
  };

  const fall = () => {
    if (state === 'down') return;
    window.clearTimeout(settling);
    window.clearTimeout(caret);
    classList.remove('oc-keyboard-open', 'oc-kb-caret-hold');
    setHeight('--oc-keyboard-inset', 0);
    setHeight('--oc-kb-scroll-inset', 0);
    if (state === 'up') {
      // Full height again behind the keyboard, with the composer held where it was.
      setHeight('--oc-kb-layout', 0);
      lift(height, 'none');
      // Read, so the browser draws that before the slide starts.
      void document.querySelector<HTMLElement>('.oc-mobile-app-shell')?.offsetHeight;
    }
    state = 'down';
    classList.add('oc-kb-animating');
    announceSlide(FALL_MS);
    lift(0, slide(FALL_MS));
    settle(FALL_MS, 'down', 0);
  };

  /**
   * iOS says the keyboard goes away a beat after it started to. Losing focus
   * is what makes it go, and the page hears of that first. Checked a task
   * later: the focus may have moved to another field, and then it stays.
   */
  const onFocusOut = (event: FocusEvent) => {
    if (state === 'down' || !isTextInput(event.target) || isTextInput(event.relatedTarget)) return;
    window.setTimeout(() => {
      if (!isTextInput(document.activeElement)) fall();
    }, 0);
  };

  undo.add(() => {
    window.clearTimeout(settling);
    window.clearTimeout(caret);
    classList.remove('oc-keyboard-open', 'oc-kb-animating', 'oc-kb-caret-hold');
    ['--oc-keyboard-inset', '--oc-kb-layout', '--oc-kb-scroll-inset'].forEach((name) => style.removeProperty(name));
  });
  undo.add(await Keyboard.addListener('keyboardWillShow', rise));
  undo.add(await Keyboard.addListener('keyboardWillHide', fall));
  document.addEventListener('focusout', onFocusOut, true);
  undo.add(() => document.removeEventListener('focusout', onFocusOut, true));
};
