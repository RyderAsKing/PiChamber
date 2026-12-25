import React from 'react';
import { toast } from '@/components/ui';
import { isDesktopLocalOriginActive, isDesktopShell } from '@/lib/desktop';
import { ensureOutsideFileGrantForDesktop } from '@/lib/outsideFileGrants';
import { getDirectoryForFilePath, isFilePathWithinDirectory, toAbsoluteFilePath } from '@/lib/path-utils';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { isMobileSurfaceRuntime } from '@/lib/runtimeSurface';
import { isExternalHttpUrl } from '@/lib/url';
import { useUIStore } from '@/stores/useUIStore';
import { openChatLink } from '../openRequestActions';
import {
  isLikelyFilePathValue,
  parseFileReference,
  toLocalLinkReference,
  type ParsedFileReference,
} from '../fileReferenceParser';

const FILE_LINK_ATTR = 'data-pichamber-file-link';
/** Long enough that a pointer crossing a paragraph asks about nothing. */
const HOVER_MS = 80;

const positiveIntAttr = (element: Element, name: string): number | undefined => {
  const value = Number.parseInt(element.getAttribute(name) ?? '', 10);
  return value > 0 ? value : undefined;
};

/**
 * The file a link names, or null when it is a URL or an in-page anchor. The
 * markdown renderer leaves the decoded path and its line in data attributes;
 * the href is read only for links it did not render.
 */
const linkReference = (anchor: Element): ParsedFileReference | null => {
  const path = anchor.getAttribute('data-pichamber-local-path');
  if (!path) return toLocalLinkReference(anchor.getAttribute('href') ?? '');
  return {
    path,
    line: positiveIntAttr(anchor, 'data-pichamber-local-line'),
    column: positiveIntAttr(anchor, 'data-pichamber-local-column'),
  };
};

/** The file inline code spells out. It may not exist: `React.memo` looks like one. */
const codeReference = (code: Element): ParsedFileReference | null => {
  const parsed = parseFileReference(code.textContent ?? '');
  return parsed && isLikelyFilePathValue(parsed.path) ? parsed : null;
};

const canOpenOutsideFiles = () => isDesktopShell() && isDesktopLocalOriginActive();

// Never cached: a file Pi has just written must count, and a failed request
// must not read as "missing".
const readFileState = async (path: string, directory: string): Promise<'exists' | 'missing' | 'unavailable'> => {
  try {
    const params = new URLSearchParams({ path, optional: 'true', directory });
    const response = await runtimeFetch(`/api/fs/stat?${params}`, { cache: 'no-store' });
    if (!response.ok) return 'unavailable';
    return (await response.json() as { exists?: unknown }).exists === false ? 'missing' : 'exists';
  } catch {
    return 'unavailable';
  }
};

const isOpenable = async (reference: ParsedFileReference, directory: string): Promise<boolean> => {
  const path = toAbsoluteFilePath(directory, reference.path);
  if (!directory || !path) return false;
  if (!isFilePathWithinDirectory(path, directory)) return canOpenOutsideFiles();
  return await readFileState(path, directory) === 'exists';
};

/**
 * Files inside the project open in the Files viewer. Files outside it open
 * only in the desktop app on its own machine, which can grant access; the web
 * server keeps reads inside the project, so elsewhere a toast says why nothing
 * opened.
 */
const openFile = async (reference: ParsedFileReference, directory: string): Promise<void> => {
  const path = toAbsoluteFilePath(directory, reference.path);
  if (!path) return;
  if (isMobileSurfaceRuntime()) {
    toast.info('Chat can\'t open files on a phone', { description: path });
    return;
  }

  if (directory && isFilePathWithinDirectory(path, directory)) {
    const state = await readFileState(path, directory);
    if (state !== 'exists') {
      toast.error(state === 'missing' ? 'File not found' : 'Couldn\'t open the file', { description: path });
      return;
    }
  } else if (!directory || !canOpenOutsideFiles()) {
    toast.info('This file is outside the project', { description: path });
    return;
  } else if (!await ensureOutsideFileGrantForDesktop(path, directory)) {
    // Missing, a folder, or not permitted: the Files viewer would show nothing.
    toast.error('Couldn\'t open the file', { description: path });
    return;
  }

  const owner = directory || getDirectoryForFilePath(directory, path);
  const ui = useUIStore.getState();
  if (reference.line === undefined) ui.openContextFile(owner, path);
  else ui.openContextFileAtLine(owner, path, reference.line, reference.column ?? 1);
};

/**
 * Links and file paths inside rendered markdown. A link to a file on the
 * server opens it (or explains why it cannot) instead of loading the path as a
 * page, web links follow the user's choice of browser, and inline code that
 * names an existing file becomes a link once the pointer rests on it.
 */
export const useMarkdownLinks = (
  containerRef: React.RefObject<HTMLDivElement | null>,
  directory: string,
  enabled = true,
) => {
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || !enabled) return;

    const anchorAt = (target: EventTarget | null) =>
      target instanceof Element ? target.closest('a[href], a[data-pichamber-local-path]') : null;
    const codeAt = (target: EventTarget | null) =>
      target instanceof HTMLElement && !isMobileSurfaceRuntime() && !target.closest('a')
        ? target.closest('[data-markdown="inline-code"]')
        : null;

    let hover: ReturnType<typeof setTimeout> | undefined;
    const handlePointerOver = (event: PointerEvent) => {
      clearTimeout(hover);
      const code = codeAt(event.target);
      const reference = code && !code.hasAttribute(FILE_LINK_ATTR) ? codeReference(code) : null;
      if (!code || !reference) return;
      hover = setTimeout(async () => {
        if (!await isOpenable(reference, directory)) return;
        code.setAttribute(FILE_LINK_ATTR, 'true');
        code.setAttribute('title', 'Open file');
      }, HOVER_MS);
    };

    const handleClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const anchor = anchorAt(event.target);
      if (!anchor) {
        const code = codeAt(event.target);
        const reference = code && codeReference(code);
        // Letting go after selecting text is a click too.
        if (!code || !reference || window.getSelection()?.isCollapsed === false) return;
        // Shown as a link, so the message under it must not take the click too.
        if (code.hasAttribute(FILE_LINK_ATTR)) {
          event.preventDefault();
          event.stopPropagation();
        }
        void isOpenable(reference, directory).then((openable) => {
          if (openable) void openFile(reference, directory);
        });
        return;
      }

      const reference = linkReference(anchor);
      const href = anchor.getAttribute('href') ?? '';
      const modified = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
      if (!reference && (modified || !isExternalHttpUrl(href))) return;
      event.preventDefault();
      event.stopPropagation();
      if (reference) void openFile(reference, directory);
      else openChatLink(href);
    };

    // A link whose `file:` or `C:/` href the sanitizer dropped gets no native
    // Enter-to-click, so Enter opens it here.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Enter') return;
      const anchor = anchorAt(event.target);
      const reference = anchor && anchor === event.target && !anchor.hasAttribute('href') ? linkReference(anchor) : null;
      if (!reference) return;
      event.preventDefault();
      event.stopPropagation();
      void openFile(reference, directory);
    };

    container.addEventListener('pointerover', handlePointerOver);
    container.addEventListener('click', handleClick);
    container.addEventListener('keydown', handleKeyDown);
    return () => {
      clearTimeout(hover);
      container.removeEventListener('pointerover', handlePointerOver);
      container.removeEventListener('click', handleClick);
      container.removeEventListener('keydown', handleKeyDown);
    };
  }, [containerRef, directory, enabled]);
};
