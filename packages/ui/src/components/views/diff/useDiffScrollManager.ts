import React from 'react';
import { findDiffScrollAnchor, getRestoredDiffScrollTop, type DiffScrollAnchor } from '../diffScrollAnchor';
import { STACKED_DIFF_MOUNT_MARGIN } from './diffTurnUtils';
import type { FileEntry } from './diffTypes';

export function useDiffScrollManager({
  scrollRequestNonce,
  changedFiles,
  expandedFiles,
  setMountedStackedFiles,
  fileDiffRefreshNonce,
}: {
  scrollRequestNonce: number;
  changedFiles: FileEntry[];
  expandedFiles: Set<string>;
  setMountedStackedFiles: React.Dispatch<React.SetStateAction<Set<string>>>;
  fileDiffRefreshNonce: Map<string, number>;
}) {
  const diffScrollRef = React.useRef<HTMLElement | null>(null);
  const fileSectionRefs = React.useRef(new Map<string, HTMLDivElement | null>());
  const pendingScrollTargetRef = React.useRef<string | null>(null);
  const pendingScrollFrameRef = React.useRef<number | null>(null);
  const visibleSyncFrameRef = React.useRef<number | null>(null);
  const expandedFilesRef = React.useRef(expandedFiles);
  const lastScrollAnchorRef = React.useRef<DiffScrollAnchor | null>(null);
  React.useLayoutEffect(() => {
    expandedFilesRef.current = expandedFiles;
  }, [expandedFiles]);
  const pendingScrollAnchorRestoreRef = React.useRef<DiffScrollAnchor | null>(null);

  const captureScrollAnchor = React.useCallback((): DiffScrollAnchor | null => {
    const scrollRoot = diffScrollRef.current;
    if (!scrollRoot) return null;

    const rootTop = scrollRoot.getBoundingClientRect().top;
    const sections: Array<{ path: string; top: number }> = [];
    for (const [path, node] of fileSectionRefs.current) {
      if (node) sections.push({ path, top: node.getBoundingClientRect().top });
    }
    return findDiffScrollAnchor(rootTop, sections);
  }, []);

  const cancelPendingScrollAlignment = React.useCallback(() => {
    pendingScrollTargetRef.current = null;
    if (pendingScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(pendingScrollFrameRef.current);
      pendingScrollFrameRef.current = null;
    }
  }, []);

  const syncVisibleStackedFiles = React.useCallback(() => {
    visibleSyncFrameRef.current = null;
    const scrollRoot = diffScrollRef.current;
    if (!scrollRoot) return;

    const rootRect = scrollRoot.getBoundingClientRect();
    const top = rootRect.top - STACKED_DIFF_MOUNT_MARGIN;
    const bottom = rootRect.bottom + STACKED_DIFF_MOUNT_MARGIN;
    const next: Record<string, boolean> = {};
    const sectionPositions: Array<{ path: string; top: number }> = [];

    for (const [path, node] of fileSectionRefs.current) {
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      sectionPositions.push({ path, top: rect.top });
      if (!expandedFilesRef.current.has(path)) continue;
      if (rect.bottom < top || rect.top > bottom) continue;
      next[path] = true;
    }
    lastScrollAnchorRef.current = findDiffScrollAnchor(rootRect.top, sectionPositions);

    setMountedStackedFiles((previous) => {
      let changed = false;
      const mounted = new Set(previous);
      for (const path of Object.keys(next)) {
        if (mounted.has(path)) continue;
        mounted.add(path);
        changed = true;
      }
      return changed ? mounted : previous;
    });
  }, [setMountedStackedFiles]);

  const queueVisibleStackedFilesSync = React.useCallback(() => {
    if (typeof window === 'undefined') return;
    if (visibleSyncFrameRef.current !== null) return;
    visibleSyncFrameRef.current = window.requestAnimationFrame(syncVisibleStackedFiles);
  }, [syncVisibleStackedFiles]);

  React.useEffect(() => {
    const scrollRoot = diffScrollRef.current;
    if (!scrollRoot) return;

    queueVisibleStackedFilesSync();
    scrollRoot.addEventListener('scroll', queueVisibleStackedFilesSync, { passive: true });
    window.addEventListener('resize', queueVisibleStackedFilesSync);

    return () => {
      scrollRoot.removeEventListener('scroll', queueVisibleStackedFilesSync);
      window.removeEventListener('resize', queueVisibleStackedFilesSync);
      if (visibleSyncFrameRef.current !== null) {
        window.cancelAnimationFrame(visibleSyncFrameRef.current);
        visibleSyncFrameRef.current = null;
      }
    };
  }, [changedFiles, expandedFiles, queueVisibleStackedFilesSync]);

  React.useLayoutEffect(() => {
    const anchor = pendingScrollAnchorRestoreRef.current;
    if (!anchor) return;
    pendingScrollAnchorRestoreRef.current = null;

    const scrollRoot = diffScrollRef.current;
    const node = fileSectionRefs.current.get(anchor.path);
    if (!scrollRoot || !node) return;

    const rootTop = scrollRoot.getBoundingClientRect().top;
    const currentTopOffset = node.getBoundingClientRect().top - rootTop;
    scrollRoot.scrollTop = getRestoredDiffScrollTop(
      scrollRoot.scrollTop,
      anchor.topOffset,
      currentTopOffset,
      scrollRoot.scrollHeight - scrollRoot.clientHeight,
    );
    lastScrollAnchorRef.current = anchor;
  }, [fileDiffRefreshNonce]);

  const registerSectionRef = React.useCallback(
    (path: string, node: HTMLDivElement | null) => {
      const map = fileSectionRefs.current;
      if (node) {
        map.set(path, node);
      } else {
        map.delete(path);
      }
      queueVisibleStackedFilesSync();
    },
    [queueVisibleStackedFilesSync],
  );

  const scrollToFile = React.useCallback((path: string): boolean => {
    const node = fileSectionRefs.current.get(path);
    const scrollRoot = diffScrollRef.current;
    if (!node || !scrollRoot) {
      return false;
    }

    const scrollOffset = node.getBoundingClientRect().top - scrollRoot.getBoundingClientRect().top;
    scrollRoot.scrollTo({ top: scrollRoot.scrollTop + scrollOffset, behavior: 'auto' });
    return true;
  }, []);

  React.useEffect(() => {
    if (!pendingScrollTargetRef.current) return;

    // The section may not be drawn yet, so give it a few frames to appear.
    let framesLeft = 20;
    const tryAlign = () => {
      const target = pendingScrollTargetRef.current;
      framesLeft -= 1;
      if (target && !scrollToFile(target) && framesLeft > 0) {
        pendingScrollFrameRef.current = window.requestAnimationFrame(tryAlign);
        return;
      }
      pendingScrollTargetRef.current = null;
      pendingScrollFrameRef.current = null;
    };
    pendingScrollFrameRef.current = window.requestAnimationFrame(tryAlign);

    return () => {
      if (pendingScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(pendingScrollFrameRef.current);
        pendingScrollFrameRef.current = null;
      }
    };
  }, [scrollRequestNonce, scrollToFile]);

  return {
    diffScrollRef,
    pendingScrollTargetRef,
    pendingScrollAnchorRestoreRef,
    lastScrollAnchorRef,
    captureScrollAnchor,
    cancelPendingScrollAlignment,
    queueVisibleStackedFilesSync,
    registerSectionRef,
  };
}
