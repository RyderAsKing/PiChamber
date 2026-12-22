import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  areOptionsEqual,
  VirtualizedFileDiff,
  Virtualizer,
  type DiffLineAnnotation,
  type FileContents,
  type FileDiffMetadata,
  type FileDiffOptions,
  type SelectedLineRange,
} from '@pierre/diffs';

import { useWorkerPool } from '@/contexts/DiffWorkerProvider';
import { useOptionalThemeSystem } from '@/contexts/useThemeSystem';
import { ensurePierreThemeRegistered, getResolvedShikiTheme } from '@/lib/shiki/appThemeRegistry';
import { getDefaultTheme } from '@/lib/theme/themes';
import { PIERRE_STICKY_SCROLLBAR_HIDE_CSS } from './pierreScrollSync';
import { StickyHorizontalScrollbar } from './StickyHorizontalScrollbar';

/** Above this many characters a side, lines are no longer highlighted. */
const LARGE_CONTENT_LENGTH = 500_000;
const VIRTUAL_METRICS = { lineHeight: 24, hunkSeparatorHeight: 24, spacing: 0 };

interface PierreDiffViewerProps<T> {
  original?: string;
  modified?: string;
  /** A parsed patch, drawn instead of `original` and `modified`. */
  fileDiff?: FileDiffMetadata;
  language: string;
  fileName?: string;
  renderSideBySide: boolean;
  wrapLines?: boolean;
  /** For reviews: a button beside the hovered line, and lines that can be selected. Keep the callbacks stable. */
  enableGutterUtility?: boolean;
  enableLineSelection?: boolean;
  onGutterUtilityClick?: (range: SelectedLineRange) => void;
  onLineSelectionEnd?: (range: SelectedLineRange | null) => void;
  /**
   * Content under diff lines. Pierre wants an element for each, so each has its
   * own React root: a portal from the app's root would get events retargeted to
   * the shadow host. So this content has no React context, and must hold its
   * own state (a half-typed reply), or typing would render the whole diff.
   */
  lineAnnotations?: DiffLineAnnotation<T>[];
  renderAnnotation?: (annotation: DiffLineAnnotation<T>) => React.ReactNode;
}

/**
 * CSS injected into Pierre's Shadow DOM: the app's font family and size, touch
 * selection, thin separators, and no native per-file scrollbar (the sticky
 * proxy bar below replaces it). Avoid will-change and contain:paint here: they
 * break resizing.
 */
const DIFF_CSS = `
  :host {
    --diffs-bg-separator-override: var(--surface-elevated);
  }

  :host, pre, [data-code] {
    font-family: var(--font-mono);
    font-size: var(--text-code);
  }

  /* Mobile touch selection support */
  [data-line-number] {
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
    cursor: pointer;
  }

  /* With wrapping on, a line's later rows hang 4ch in from its first row, so a
     continuation never starts at the code edge where the next line does. The
     +/- marker is absolutely placed, so it stays put, but it is an inline-block
     that would inherit the negative indent and push its glyph out of view. */
  [data-overflow="wrap"] [data-line] {
    padding-inline-start: calc(2ch + 4ch);
    text-indent: -4ch;
  }
  [data-overflow="wrap"] [data-line]:before {
    text-indent: 0;
  }

  [data-separator="line-info-basic"] {
    height: 24px !important;
    background: var(--diffs-bg) !important;
    position: relative;
  }

  [data-diff-type="single"] [data-gutter],
  [data-diff-type="split"] [data-deletions] [data-gutter] {
    [data-separator-wrapper] {
      position: absolute;
      left: 100%;
      display: flex;
      align-items: center;
      gap: unset;
      width: max-content;
      background: transparent;
      color: var(--diffs-fg-number);
      font-family: var(--diffs-header-font-family, var(--font-sans));
      font-size: 0.75rem;
      line-height: 1;
      margin-left: calc(-2ch - 2px);
    }

    [data-separator-wrapper][data-separator-multi-button] {
      margin-left: calc(-3ch - 2px);
    }

    [data-expand-button],
    [data-separator-content] {
      display: block;
      align-self: unset;
      min-width: unset;
      min-height: unset;
      padding: 0;
      flex-shrink: 0;
      grid-column: unset;
      border: none;
      width: auto;
      height: auto;
      background-color: transparent;
      color: inherit;
      font: inherit;
    }

    [data-expand-button]:not([data-expand-all-button]) {
      &[data-expand-down]::before {
        content: '\\2191';
      }

      &[data-expand-up]::before {
        content: '\\2193';
      }

      &[data-expand-both]::before {
        content: '\\2195';
      }

      svg {
        display: none;
      }
    }

    [data-separator-content] {
      background: transparent;
      margin-left: calc(2px + 1ch);
    }

    [data-expand-all-button] {
      position: relative;
      margin-left: 14px;
      text-transform: lowercase;
    }

    [data-expand-all-button]::before {
      content: '';
      display: block;
      position: absolute;
      top: 50%;
      left: -8px;
      margin-top: -1px;
      width: 3px;
      height: 3px;
      border-radius: 2px;
      background-color: var(--diffs-fg-number);
      pointer-events: none;
    }

    [data-separator-content]:hover,
    [data-expand-button]:hover,
    [data-expand-all-button]:hover {
      color: var(--diffs-fg);
    }

    [data-expand-all-button]:hover {
      text-decoration: underline;
    }
  }
  ${PIERRE_STICKY_SCROLLBAR_HIDE_CSS}
`;

/** Names a file's contents for Pierre's caches of parsed and highlighted text. */
const contentKey = (contents: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < contents.length; i += 1) hash = Math.imul(hash ^ contents.charCodeAt(i), 0x01000193);
  return `${contents.length}:${(hash >>> 0).toString(16)}`;
};

const scrollParentOf = (node: HTMLElement): HTMLElement | null => {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (/auto|scroll|overlay/.test(window.getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
};

/** Holds the diff's height and place in its pane while it is drawn again. Returns what lets go of it. */
const holdPlace = (container: HTMLElement): (() => void) => {
  const pane = scrollParentOf(container);
  const { height } = container.getBoundingClientRect();
  if (!pane || !height) return () => {};
  const offset = () => container.getBoundingClientRect().top - pane.getBoundingClientRect().top;
  const before = offset();
  container.style.minHeight = `${Math.ceil(height)}px`;
  let isHeld = true;
  return () => {
    if (!isHeld) return;
    isHeld = false;
    container.style.minHeight = '';
    const moved = offset() - before;
    if (moved) pane.scrollTop += moved;
  };
};

/** Calls back two frames after the first line is in the diff's shadow root. */
const whenDrawn = (container: HTMLElement, onDrawn: () => void): (() => void) => {
  let frame = 0;
  let watched: ShadowRoot | null = null;
  const check = () => {
    const root = container.querySelector('diffs-container')?.shadowRoot ?? null;
    if (root?.querySelector('[data-line]')) {
      observer.disconnect();
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(onDrawn);
      });
    } else if (root && root !== watched) {
      watched = root;
      observer.observe(root, { childList: true, subtree: true });
    }
  };
  const observer = new MutationObserver(check);
  observer.observe(container, { childList: true, subtree: true });
  check();
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  };
};

/** One virtualizer per scrolling pane, shared by the diffs in it. */
const virtualizers = new WeakMap<Document | Element, { virtualizer: Virtualizer; users: number }>();

const joinVirtualizer = (container: HTMLElement) => {
  const pane = container.closest<HTMLElement>('[data-diff-virtual-root]') ?? document;
  let entry = virtualizers.get(pane);
  if (!entry) {
    entry = { virtualizer: new Virtualizer(), users: 0 };
    const content = pane === document ? null : pane.querySelector<HTMLElement>('[data-diff-virtual-content]');
    entry.virtualizer.setup(pane as Document | HTMLElement, content ?? undefined);
    virtualizers.set(pane, entry);
  }
  const { virtualizer } = entry;
  entry.users += 1;
  return {
    virtualizer,
    /** Has the lines in view worked out again, now that the heights are real. */
    wake: () => {
      pane.dispatchEvent(new Event('scroll'));
      window.dispatchEvent(new Event('resize'));
    },
    leave: () => {
      entry.users -= 1;
      if (entry.users > 0) return;
      virtualizer.cleanUp();
      virtualizers.delete(pane);
    },
  };
};

const annotationKey = ({ side, lineNumber }: Pick<DiffLineAnnotation, 'side' | 'lineNumber'>): string => `${side}:${lineNumber}`;

/**
 * Pierre's `renderAnnotation`, made from ours. A line keeps its React root, and
 * so what was typed in it, for as long as it has an annotation.
 */
function useAnnotationElements<T>(
  annotations: DiffLineAnnotation<T>[] | undefined,
  render: ((annotation: DiffLineAnnotation<T>) => React.ReactNode) | undefined,
) {
  const [roots] = React.useState(() => new Map<string, { root: Root; element: HTMLElement }>());
  const latestRender = React.useRef(render);
  latestRender.current = render;

  // Pierre keeps an element without asking for it again, so changes are drawn
  // here too, and the roots of removed annotations let go.
  React.useEffect(() => {
    const live = new Map(annotations?.map((annotation) => [annotationKey(annotation), annotation]));
    for (const [key, { root }] of roots) {
      const annotation = live.get(key);
      if (annotation) {
        root.render(render?.(annotation));
      } else {
        root.unmount();
        roots.delete(key);
      }
    }
  }, [annotations, render, roots]);
  React.useEffect(() => () => {
    for (const { root } of roots.values()) root.unmount();
    roots.clear();
  }, [roots]);

  return React.useCallback((annotation: DiffLineAnnotation<T>): HTMLElement => {
    const key = annotationKey(annotation);
    let entry = roots.get(key);
    if (!entry) {
      const element = document.createElement('div');
      entry = { root: createRoot(element), element };
      roots.set(key, entry);
    }
    entry.root.render(latestRender.current?.(annotation));
    return entry.element;
  }, [roots]);
}

const lengthOf = (lines: string[]): number => lines.reduce((total, line) => total + line.length, 0);

export function PierreDiffViewer<T = unknown>({
  original = '',
  modified = '',
  fileDiff,
  language,
  fileName = '',
  renderSideBySide,
  wrapLines = false,
  enableGutterUtility = false,
  enableLineSelection = false,
  onGutterUtilityClick,
  onLineSelectionEnd,
  lineAnnotations,
  renderAnnotation,
}: PierreDiffViewerProps<T>) {
  const themes = useOptionalThemeSystem();
  const isDark = themes?.currentTheme.metadata.variant === 'dark';
  const lightTheme = themes?.availableThemes.find(({ metadata }) => metadata.id === themes.lightThemeId) ?? getDefaultTheme(false);
  const darkTheme = themes?.availableThemes.find(({ metadata }) => metadata.id === themes.darkThemeId) ?? getDefaultTheme(true);
  const light = lightTheme.metadata.id;
  const dark = darkTheme.metadata.id;
  ensurePierreThemeRegistered(lightTheme);
  ensurePierreThemeRegistered(darkTheme);

  const isLarge = React.useMemo(() => LARGE_CONTENT_LENGTH < (fileDiff
    ? Math.max(lengthOf(fileDiff.deletionLines), lengthOf(fileDiff.additionLines))
    : Math.max(original.length, modified.length)), [fileDiff, modified, original]);
  const workerPool = useWorkerPool(renderSideBySide && !isLarge ? 'split' : 'unified');
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const annotationElement = useAnnotationElements(lineAnnotations, renderAnnotation);

  // An open diff takes the new theme's colors at once; highlighting follows.
  React.useLayoutEffect(() => {
    const host = containerRef.current?.querySelector<HTMLElement>('diffs-container');
    if (!host) return;
    const colorsOf = (theme: typeof lightTheme) => {
      const { bg, fg, colors } = getResolvedShikiTheme(theme);
      const ansi = (name: string) => (colors as Record<string, string> | undefined)?.[`terminal.ansi${name}`];
      return { bg, fg, addition: ansi('Green'), deletion: ansi('Red'), modified: ansi('Blue') };
    };
    const vars: Record<string, string | undefined> = {};
    for (const [scheme, theme] of [['light', lightTheme], ['dark', darkTheme]] as const) {
      const { bg, fg, ...changes } = colorsOf(theme);
      vars[`--shiki-${scheme}`] = fg;
      vars[`--shiki-${scheme}-bg`] = bg;
      const isShown = isDark === (scheme === 'dark');
      if (isShown) Object.assign(vars, { '--diffs-bg': bg, '--diffs-fg': fg });
      for (const [change, color] of Object.entries(changes)) {
        vars[`--shiki-${scheme}-${change}-color`] = color;
        if (isShown) vars[`--diffs-${change}-color-override`] = color;
      }
    }
    // Pierre also writes them on its <pre>, which hides the host's.
    for (const element of [host, host.shadowRoot?.querySelector('pre')]) {
      for (const [name, value] of Object.entries(vars)) if (value) element?.style.setProperty(name, value);
    }
  }, [darkTheme, isDark, lightTheme]);

  const options = React.useMemo((): FileDiffOptions<T> => ({
    theme: { dark, light },
    themeType: isDark ? 'dark' : 'light',
    diffStyle: renderSideBySide ? 'split' : 'unified',
    diffIndicators: 'classic',
    hunkSeparators: 'line-info-basic',
    // Word-level changes cost too much on long lines.
    lineDiffType: 'none',
    maxLineDiffLength: isLarge ? 0 : 1000,
    tokenizeMaxLineLength: isLarge ? 1 : 1000,
    collapsedContextThreshold: 0,
    expansionLineCount: 20,
    overflow: wrapLines ? 'wrap' : 'scroll',
    disableFileHeader: true,
    enableLineSelection,
    enableGutterUtility,
    ...(onGutterUtilityClick && { onGutterUtilityClick }),
    ...(onLineSelectionEnd && { onLineSelectionEnd }),
    renderAnnotation: annotationElement,
    unsafeCSS: DIFF_CSS,
  }), [annotationElement, dark, enableGutterUtility, enableLineSelection, isDark, isLarge, light, onGutterUtilityClick, onLineSelectionEnd, renderSideBySide, wrapLines]);

  const files = React.useMemo(() => {
    if (fileDiff) return { fileDiff };
    const file = (side: string, contents: string): FileContents => ({
      name: fileName,
      contents,
      lang: language as FileContents['lang'],
      cacheKey: [side, light, dark, isDark, fileName, contentKey(contents)].join(':'),
    });
    return { oldFile: file('old', original), newFile: file('new', modified) };
  }, [dark, fileDiff, fileName, isDark, language, light, modified, original]);

  const paneRef = React.useRef<ReturnType<typeof joinVirtualizer> | null>(null);
  /** What is drawn, with what it was made for: another file or worker pool needs a new instance. */
  const drawnRef = React.useRef<{ diff: VirtualizedFileDiff<T>; target: object; workerPool: object } | null>(null);
  const discard = (container: HTMLElement) => {
    drawnRef.current?.diff.cleanUp();
    drawnRef.current = null;
    container.innerHTML = '';
  };
  React.useEffect(() => {
    const container = containerRef.current;
    return () => {
      if (container) discard(container);
      paneRef.current?.leave();
      paneRef.current = null;
    };
  }, []);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || !workerPool) return;
    const letGo = holdPlace(container);
    const pane = paneRef.current ??= joinVirtualizer(container);
    const drawn = drawnRef.current;
    const target = files.fileDiff ?? files;
    if (drawn && (drawn.target !== target || drawn.workerPool !== workerPool)) discard(container);
    const kept = drawnRef.current?.diff;
    const forceRender = kept !== undefined && !areOptionsEqual(kept.options, options);
    const diff = kept ?? new VirtualizedFileDiff<T>(options, pane.virtualizer, VIRTUAL_METRICS, workerPool);
    kept?.setOptions(options);
    drawnRef.current = { diff, target, workerPool };
    diff.render({ ...files, forceRender, containerWrapper: container, ...(lineAnnotations && { lineAnnotations }) });

    let frame = 0;
    const stopWaiting = whenDrawn(container, () => {
      letGo();
      const wake = () => {
        diff.rerender();
        pane.wake();
      };
      // Once more, because the first can change what is in view.
      frame = requestAnimationFrame(() => {
        wake();
        frame = requestAnimationFrame(wake);
      });
    });
    return () => {
      stopWaiting();
      cancelAnimationFrame(frame);
      letGo();
    };
  }, [files, lineAnnotations, options, workerPool]);

  // This box must not scroll or clip: the bar sticks to the pane around it.
  return (
    <div className="pierre-diff-wrapper relative w-full" data-no-drawer-swipe="true">
      <div ref={containerRef} className="w-full" />
      <StickyHorizontalScrollbar hostRef={containerRef} enabled={!wrapLines} />
    </div>
  );
}
