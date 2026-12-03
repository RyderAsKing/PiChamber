import React from 'react';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { isExternalHttpUrl } from '@/lib/url';
import { useUIStore } from '@/stores/useUIStore';
import { openChatLink } from '../openRequestActions';
import type { EditorAPI } from '@/lib/api/types';
import { isDesktopLocalOriginActive, isDesktopShell } from '@/lib/desktop';
import { isMobileSurfaceRuntime } from '@/lib/runtimeSurface';
import { toast } from '@/components/ui';
import { ensureOutsideFileGrantForDesktop } from '@/lib/outsideFileGrants';
import { getDirectoryForFilePath, isFilePathWithinDirectory, toAbsoluteFilePath } from '@/lib/path-utils';
import { findTextPosition } from './textPosition';
import { getMarkdownCodeText } from './decorate';
import {
  BLOCK_PATH_TOKEN_RE,
  isAbsoluteReferencePath,
  isLikelyFilePathValue,
  normalizeReferencePath,
  parseFileReference,
  toLocalLinkReference,
  type ParsedFileReference,
} from '../fileReferenceParser';

const LOCAL_PATH_ATTR = 'data-pichamber-local-path';
const LOCAL_LINE_ATTR = 'data-pichamber-local-line';
const LOCAL_COLUMN_ATTR = 'data-pichamber-local-column';

const readPositiveIntAttr = (element: Element, name: string): number | undefined => {
  const value = Number.parseInt(element.getAttribute(name) ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

/**
 * The file a link names, or null when it is a URL or an in-page anchor. The
 * markdown renderer leaves the decoded path and its line in data attributes;
 * the href is read only for links it did not render.
 */
const readLinkReference = (anchor: Element): ParsedFileReference | null => {
  const path = anchor.getAttribute(LOCAL_PATH_ATTR);
  if (path) {
    const line = readPositiveIntAttr(anchor, LOCAL_LINE_ATTR);
    const column = line === undefined ? undefined : readPositiveIntAttr(anchor, LOCAL_COLUMN_ATTR);
    return { path, line, column };
  }
  return toLocalLinkReference(anchor.getAttribute('href') ?? '');
};

/**
 * Link clicks inside rendered markdown. A link to a file on the server opens
 * it (or explains why it cannot) instead of loading the path as a page, on
 * every surface. `enabled: false` only turns off the http(s) link handling,
 * for surfaces that let the browser open those links itself.
 */
export const useExternalLinkInteractions = ({
  containerRef,
  effectiveDirectory,
  enabled,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  effectiveDirectory: string;
  enabled?: boolean;
}) => {
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const findAnchor = (target: EventTarget | null): HTMLAnchorElement | null => {
      if (!(target instanceof Element)) {
        return null;
      }
      const anchor = target.closest(`a[href], a[${LOCAL_PATH_ATTR}]`);
      if (!(anchor instanceof HTMLAnchorElement)) {
        return null;
      }
      // Links already marked as file references open through
      // useFileReferenceInteractions.
      return anchor.getAttribute('data-pichamber-file-link') === 'true' ? null : anchor;
    };

    const handleClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) {
        return;
      }

      const anchor = findAnchor(event.target);
      if (!anchor) {
        return;
      }

      const localReference = readLinkReference(anchor);
      if (localReference) {
        event.preventDefault();
        event.stopPropagation();
        void openLocalFileLink(localReference, effectiveDirectory);
        return;
      }

      if (
        enabled === false ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }

      const href = anchor.getAttribute('href') ?? '';
      if (!isExternalHttpUrl(href)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      openChatLink(href);
    };

    // A link whose `file:` or `C:/` href the sanitizer dropped gets no native
    // Enter-to-click, so Enter opens it here.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Enter') {
        return;
      }
      const anchor = findAnchor(event.target);
      if (!anchor || anchor !== event.target || anchor.hasAttribute('href')) {
        return;
      }
      const localReference = readLinkReference(anchor);
      if (!localReference) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void openLocalFileLink(localReference, effectiveDirectory);
    };

    container.addEventListener('click', handleClick);
    container.addEventListener('keydown', handleKeyDown);
    return () => {
      container.removeEventListener('click', handleClick);
      container.removeEventListener('keydown', handleKeyDown);
    };
  }, [containerRef, effectiveDirectory, enabled]);
};

export const FILE_LINK_SELECTOR = '[data-pichamber-file-link="true"]';
export const BLOCK_PATH_TOKEN_ATTR = 'data-pichamber-block-path-token';
export const BLOCK_PATH_TOKEN_SELECTOR = `[${BLOCK_PATH_TOKEN_ATTR}]`;
export const CODE_BLOCK_PATH_SCANNED_ATTR = 'data-pichamber-block-paths-scanned';
export const MAX_BLOCK_CODE_SCAN_LENGTH = 200_000;
export const FILE_REFERENCE_STAT_CONCURRENCY = 4;
export const FILE_REFERENCE_STAT_CACHE_MAX = 1000;
export const FILE_REFERENCE_LINK_LIMIT = 80;
export const FILE_REFERENCE_ANNOTATION_DELAY_MS = 160;
export const FILE_REFERENCE_STAT_CACHE = new Map<string, Promise<boolean>>();
let activeFileReferenceStatCount = 0;
const pendingFileReferenceStats: Array<() => void> = [];

export const getFileReferenceStatCacheMax = (): number => FILE_REFERENCE_STAT_CACHE_MAX;

export const getFileReferenceLinkLimit = (): number => FILE_REFERENCE_LINK_LIMIT;

export const normalizePath = (value: string): string => {
  return normalizeReferencePath(value);
};

export const isAbsolutePath = (value: string): boolean => {
  return isAbsoluteReferencePath(value);
};

export const toAbsolutePath = (basePath: string, targetPath: string): string => {
  return toAbsoluteFilePath(basePath, targetPath);
};

export const isLikelyFilePath = (value: string): boolean => {
  const parsed = parseFileReference(value);
  if (!parsed) {
    return false;
  }
  return isLikelyFilePathValue(parsed.path);
};

export const unwrapBlockCodePathTokens = (container: HTMLElement): void => {
  const tokenSpans = container.querySelectorAll<HTMLElement>(BLOCK_PATH_TOKEN_SELECTOR);
  for (const span of Array.from(tokenSpans)) {
    span.replaceWith(container.ownerDocument.createTextNode(span.textContent ?? ''));
  }

  const scannedBlocks = container.querySelectorAll<HTMLElement>(`code[${CODE_BLOCK_PATH_SCANNED_ATTR}]`);
  for (const codeBlock of Array.from(scannedBlocks)) {
    codeBlock.removeAttribute(CODE_BLOCK_PATH_SCANNED_ATTR);
    codeBlock.normalize();
  }
};

export const extractPathCandidateFromElement = (element: HTMLElement): string => {
  return (element.textContent || '').trim();
};

export const wrapBlockCodePathTokens = (container: HTMLElement): void => {
  const codeBlocks = container.querySelectorAll<HTMLElement>('pre code');
  if (codeBlocks.length === 0) {
    return;
  }

  const doc = container.ownerDocument;
  if (!doc) {
    return;
  }

  for (const codeBlock of Array.from(codeBlocks)) {
    if (codeBlock.getAttribute(CODE_BLOCK_PATH_SCANNED_ATTR) === 'true') {
      continue;
    }

    if ((codeBlock.textContent ?? '').length > MAX_BLOCK_CODE_SCAN_LENGTH) {
      codeBlock.setAttribute(CODE_BLOCK_PATH_SCANNED_ATTR, 'true');
      continue;
    }

    const walker = doc.createTreeWalker(codeBlock, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let currentNode = walker.nextNode();
    while (currentNode) {
      const textNode = currentNode as Text;
      if (!textNode.parentElement?.closest('[data-md-code-line-number]')) {
        textNodes.push(textNode);
      }
      currentNode = walker.nextNode();
    }

    const fullText = getMarkdownCodeText(codeBlock);
    if (!fullText.includes('.')) {
      codeBlock.setAttribute(CODE_BLOCK_PATH_SCANNED_ATTR, 'true');
      continue;
    }

    BLOCK_PATH_TOKEN_RE.lastIndex = 0;
    const matches: Array<{ start: number; end: number; raw: string }> = [];
    let match: RegExpExecArray | null = BLOCK_PATH_TOKEN_RE.exec(fullText);
    while (match) {
      const raw = match[0];
      if (raw && isLikelyFilePath(raw)) {
        matches.push({ start: match.index, end: match.index + raw.length, raw });
      }
      match = BLOCK_PATH_TOKEN_RE.exec(fullText);
    }

    for (const { start, end, raw } of matches.reverse()) {
      const startPosition = findTextPosition(textNodes, start, 'right');
      const endPosition = findTextPosition(textNodes, end, 'left');
      if (!startPosition || !endPosition) {
        continue;
      }

      const range = doc.createRange();
      range.setStart(startPosition.node, startPosition.offset);
      range.setEnd(endPosition.node, endPosition.offset);

      const span = doc.createElement('span');
      span.setAttribute(BLOCK_PATH_TOKEN_ATTR, 'true');
      span.textContent = raw;

      range.deleteContents();
      range.insertNode(span);
    }

    codeBlock.setAttribute(CODE_BLOCK_PATH_SCANNED_ATTR, 'true');
  }
};

type ResolvedFileReference = ParsedFileReference & { resolvedPath: string };

const resolveParsedReference = (
  parsed: ParsedFileReference,
  effectiveDirectory: string
): ResolvedFileReference | null => {
  const resolvedPath = isAbsolutePath(parsed.path)
    ? normalizePath(parsed.path)
    : toAbsolutePath(effectiveDirectory, parsed.path);
  if (!resolvedPath) {
    return null;
  }

  return {
    ...parsed,
    resolvedPath,
  };
};

/** A path found in prose, kept only when it looks like a file. */
export const getResolvedReference = (
  rawValue: string,
  effectiveDirectory: string
): ResolvedFileReference | null => {
  const parsed = parseFileReference(rawValue);
  if (!parsed || !isLikelyFilePathValue(parsed.path)) {
    return null;
  }
  return resolveParsedReference(parsed, effectiveDirectory);
};

/**
 * The file an element refers to: a link's target when it names a file,
 * otherwise the path its text spells out.
 */
const resolveElementReference = (
  element: HTMLElement,
  effectiveDirectory: string
): ResolvedFileReference | null => {
  if (element.tagName.toLowerCase() === 'a') {
    const linkReference = readLinkReference(element);
    if (linkReference) {
      return resolveParsedReference(linkReference, effectiveDirectory);
    }
  }
  return getResolvedReference(extractPathCandidateFromElement(element), effectiveDirectory);
};

// The server judges a path against the project in `directory`; without it
// the server falls back to its own working directory, which need not contain
// the project.
const buildFileStatUrl = (path: string, directory: string): string => {
  const params = new URLSearchParams({ path, optional: 'true' });
  if (directory) {
    params.set('directory', directory);
  }
  return `/api/fs/stat?${params.toString()}`;
};

export const fileReferenceExists = (resolvedPath: string, directory: string): Promise<boolean> => {
  const normalizedPath = normalizePath(resolvedPath);
  if (!normalizedPath) {
    return Promise.resolve(false);
  }

  const cacheKey = `${directory}\0${normalizedPath}`;
  const cached = FILE_REFERENCE_STAT_CACHE.get(cacheKey);
  if (cached) {
    FILE_REFERENCE_STAT_CACHE.delete(cacheKey);
    FILE_REFERENCE_STAT_CACHE.set(cacheKey, cached);
    return cached;
  }

  const request = new Promise<boolean>((resolve) => {
    const run = () => {
      activeFileReferenceStatCount += 1;
      void runtimeFetch(buildFileStatUrl(normalizedPath, directory), {
        method: 'GET',
        cache: 'no-store',
      })
        .then(async (response) => {
          if (!response.ok) {
            resolve(false);
            return;
          }
          const payload = (await response.json().catch(() => null)) as {
            exists?: unknown;
          } | null;
          resolve(payload?.exists !== false);
        })
        .catch(() => resolve(false))
        .finally(() => {
          activeFileReferenceStatCount = Math.max(0, activeFileReferenceStatCount - 1);
          pendingFileReferenceStats.shift()?.();
        });
    };

    if (activeFileReferenceStatCount < FILE_REFERENCE_STAT_CONCURRENCY) {
      run();
      return;
    }

    pendingFileReferenceStats.push(run);
  });

  const maxCacheEntries = getFileReferenceStatCacheMax();
  while (FILE_REFERENCE_STAT_CACHE.size >= maxCacheEntries) {
    const oldest = FILE_REFERENCE_STAT_CACHE.keys().next().value;
    if (typeof oldest !== 'string') {
      break;
    }
    FILE_REFERENCE_STAT_CACHE.delete(oldest);
  }
  FILE_REFERENCE_STAT_CACHE.set(cacheKey, request);
  return request;
};

export const getContextDirectory = (
  effectiveDirectory: string,
  resolvedPath: string
): string => {
  return effectiveDirectory || getDirectoryForFilePath(effectiveDirectory, resolvedPath);
};

const openResolvedReferenceInFilesView = (
  resolved: ResolvedFileReference,
  effectiveDirectory: string
): void => {
  const contextDirectory = getContextDirectory(effectiveDirectory, resolved.resolvedPath);
  const uiStore = useUIStore.getState();
  if (Number.isFinite(resolved.line ?? Number.NaN)) {
    uiStore.openContextFileAtLine(
      contextDirectory,
      resolved.resolvedPath,
      Math.max(1, Math.trunc(resolved.line as number)),
      Number.isFinite(resolved.column ?? Number.NaN)
        ? Math.max(1, Math.trunc(resolved.column as number))
        : 1
    );
    return;
  }
  uiStore.openContextFile(contextDirectory, resolved.resolvedPath);
};

type LocalFileState = 'exists' | 'missing' | 'unavailable';

// Fresh, uncached: the link was clicked, so the answer must be current, and a
// failed request must not read as "missing".
const readLocalFileState = async (path: string, directory: string): Promise<LocalFileState> => {
  try {
    const response = await runtimeFetch(buildFileStatUrl(path, directory), {
      method: 'GET',
      cache: 'no-store',
    });
    if (!response.ok) {
      return 'unavailable';
    }
    const payload = (await response.json().catch(() => null)) as { exists?: unknown } | null;
    if (!payload) {
      return 'unavailable';
    }
    return payload.exists === false ? 'missing' : 'exists';
  } catch {
    return 'unavailable';
  }
};

/**
 * Opens a link to a file that was not (or not yet) marked as a file
 * reference: a `file:` URL, a path outside the project, a missing file, or
 * any path link on a surface without file references. Files inside the
 * project open in the Files viewer. Files outside it open only in the desktop
 * app on its own machine, which can grant access; the web server keeps reads
 * inside the project, so elsewhere a toast says why nothing opened.
 */
const openLocalFileLink = async (
  reference: ParsedFileReference,
  effectiveDirectory: string
): Promise<void> => {
  const resolved = resolveParsedReference(reference, effectiveDirectory);
  if (!resolved) {
    return;
  }
  const path = resolved.resolvedPath;

  if (isMobileSurfaceRuntime()) {
    toast.info('Chat can\'t open files on a phone', { description: path });
    return;
  }

  const insideProject = Boolean(effectiveDirectory) && isFilePathWithinDirectory(path, effectiveDirectory);
  if (!insideProject) {
    if (effectiveDirectory && isDesktopShell() && isDesktopLocalOriginActive()) {
      // The grant fails when the desktop app cannot read the file (missing,
      // a folder, no permission); the Files viewer would then show nothing.
      const grant = await ensureOutsideFileGrantForDesktop(path, effectiveDirectory);
      if (!grant) {
        toast.error('Couldn\'t open the file', { description: path });
        return;
      }
      openResolvedReferenceInFilesView(resolved, effectiveDirectory);
      return;
    }
    toast.info('This file is outside the project', { description: path });
    return;
  }

  const state = await readLocalFileState(path, effectiveDirectory);
  if (state === 'missing') {
    toast.error('File not found', { description: path });
    return;
  }
  if (state === 'unavailable') {
    toast.error('Couldn\'t open the file', { description: path });
    return;
  }
  openResolvedReferenceInFilesView(resolved, effectiveDirectory);
};

export const useFileReferenceInteractions = ({
  containerRef,
  effectiveDirectory,
  editor,
  preferRuntimeEditor,
  enabled,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>;
  effectiveDirectory: string;
  editor?: EditorAPI;
  preferRuntimeEditor?: boolean;
  enabled: boolean;
}) => {
  const annotationDebounceRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    let cancelled = false;
    const fileReferenceLinkLimit = getFileReferenceLinkLimit();
    const fileReferencesEnabled = enabled && !isMobileSurfaceRuntime();

    const clearFileLinkAttributes = (candidate: HTMLElement) => {
      candidate.removeAttribute('data-pichamber-file-link');
      candidate.removeAttribute('data-pichamber-file-path');
      if (candidate.getAttribute('title') === 'Open file') {
        candidate.removeAttribute('title');
      }
      if (candidate.tagName.toLowerCase() !== 'a') {
        candidate.removeAttribute('role');
        candidate.removeAttribute('tabindex');
      }
    };

    const clearAnnotatedFileLinks = () => {
      const annotated = container.querySelectorAll<HTMLElement>(FILE_LINK_SELECTOR);
      for (const candidate of Array.from(annotated)) {
        clearFileLinkAttributes(candidate);
      }
      unwrapBlockCodePathTokens(container);
    };

    if (!fileReferencesEnabled) {
      clearAnnotatedFileLinks();
      return;
    }

    const scheduleAnnotation = (delayMs = 0) => {
      if (annotationDebounceRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(annotationDebounceRef.current);
      }
      if (typeof window === 'undefined') {
        annotateFileLinks();
        return;
      }
      annotationDebounceRef.current = window.setTimeout(() => {
        annotationDebounceRef.current = null;
        window.requestAnimationFrame(() => {
          if (!cancelled) {
            annotateFileLinks();
          }
        });
      }, delayMs);
    };

    const annotateFileLinks = () => {
      if (fileReferencesEnabled) {
        wrapBlockCodePathTokens(container);
      }
      const candidates = container.querySelectorAll<HTMLElement>(
        `[data-markdown="inline-code"], a, ${BLOCK_PATH_TOKEN_SELECTOR}`
      );
      let linkedCount = 0;

      for (const candidate of Array.from(candidates)) {
        const resolved = resolveElementReference(candidate, effectiveDirectory);
        clearFileLinkAttributes(candidate);

        if (!resolved) {
          continue;
        }

        if (linkedCount >= fileReferenceLinkLimit) {
          continue;
        }

        linkedCount += 1;

        const canGrantOutsideFile =
          isDesktopShell() &&
          isDesktopLocalOriginActive() &&
          !isFilePathWithinDirectory(resolved.resolvedPath, effectiveDirectory);
        const existsPromise = canGrantOutsideFile
          ? Promise.resolve(true)
          : fileReferenceExists(resolved.resolvedPath, effectiveDirectory);

        void existsPromise.then((exists) => {
          if (cancelled || !exists || !container.contains(candidate)) {
            return;
          }

          const latestResolved = resolveElementReference(candidate, effectiveDirectory);
          if (
            !latestResolved ||
            latestResolved.resolvedPath !== resolved.resolvedPath
          ) {
            return;
          }

          candidate.setAttribute('data-pichamber-file-link', 'true');
          candidate.setAttribute(
            'data-pichamber-file-path',
            latestResolved.resolvedPath
          );
          candidate.setAttribute('title', 'Open file');
          if (candidate.tagName.toLowerCase() !== 'a') {
            candidate.setAttribute('role', 'button');
            candidate.setAttribute('tabindex', '0');
          }
        });
      }
    };

    const openFileReference = async (sourceElement: HTMLElement) => {
      const resolved = resolveElementReference(sourceElement, effectiveDirectory);
      if (!resolved) {
        return;
      }

      if (preferRuntimeEditor && editor) {
        void editor.openFile(
          resolved.resolvedPath,
          Number.isFinite(resolved.line ?? Number.NaN)
            ? Math.max(1, Math.trunc(resolved.line as number))
            : undefined,
          Number.isFinite(resolved.column ?? Number.NaN)
            ? Math.max(1, Math.trunc(resolved.column as number))
            : undefined
        );
        return;
      }

      // Outside files are marked on desktop without a stat (the grant reads
      // them), so a failed grant is the first sign the file cannot be read.
      if (
        effectiveDirectory &&
        isDesktopShell() &&
        isDesktopLocalOriginActive() &&
        !isFilePathWithinDirectory(resolved.resolvedPath, effectiveDirectory)
      ) {
        const grant = await ensureOutsideFileGrantForDesktop(
          resolved.resolvedPath,
          effectiveDirectory
        );
        if (!grant) {
          toast.error('Couldn\'t open the file', { description: resolved.resolvedPath });
          return;
        }
      }

      openResolvedReferenceInFilesView(resolved, effectiveDirectory);
    };

    const handleClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }

      const fileRefElement = target.closest(FILE_LINK_SELECTOR);
      if (!(fileRefElement instanceof HTMLElement)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      void openFileReference(fileRefElement);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') {
        return;
      }

      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        target.getAttribute('data-pichamber-file-link') !== 'true'
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      void openFileReference(target);
    };

    scheduleAnnotation(FILE_REFERENCE_ANNOTATION_DELAY_MS);

    const observer = new MutationObserver(() => {
      scheduleAnnotation(FILE_REFERENCE_ANNOTATION_DELAY_MS);
    });
    observer.observe(container, {
      childList: true,
      subtree: true,
    });

    container.addEventListener('click', handleClick);
    container.addEventListener('keydown', handleKeyDown);

    return () => {
      cancelled = true;
      if (
        annotationDebounceRef.current !== null &&
        typeof window !== 'undefined'
      ) {
        window.clearTimeout(annotationDebounceRef.current);
      }
      annotationDebounceRef.current = null;
      observer.disconnect();
      container.removeEventListener('click', handleClick);
      container.removeEventListener('keydown', handleKeyDown);
    };
  }, [containerRef, editor, effectiveDirectory, preferRuntimeEditor, enabled]);
};
