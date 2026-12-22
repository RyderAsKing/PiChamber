import React from 'react';
import type { Theme } from '@/types/theme';
import { useOpenChatPreview } from '../chatPreviewContext';
import type { MermaidRender } from './decorate';
import { MERMAID_BLOCK_SELECTOR } from './mermaidViewer';

/** In a chat, a click on a diagram opens it large. */
export const useMermaidPreview = (containerRef: React.RefObject<HTMLDivElement | null>) => {
  const openPreview = useOpenChatPreview();
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || !openPreview) return;

    const handleClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || target.closest('button, a, [role="button"]')) return;
      const block = target.closest(MERMAID_BLOCK_SELECTOR);
      if (!block) return;
      // The click that ends a drag to pan.
      if (block.hasAttribute('data-mermaid-suppress-click')) {
        block.removeAttribute('data-mermaid-suppress-click');
        return;
      }
      const diagram = block.getAttribute('data-md-source');
      if (diagram?.trim()) openPreview({ diagram });
    };

    container.addEventListener('click', handleClick);
    return () => container.removeEventListener('click', handleClick);
  }, [containerRef, openPreview]);
};

// Mermaid layout is expensive; `decorate` would otherwise re-render every
// diagram on every streaming morph. Memoize by theme+mode+source so a
// stable diagram is laid out once and served from cache thereafter.
const MERMAID_RENDER_CACHE = new Map<string, MermaidRender>();
const MERMAID_RENDER_CACHE_MAX = 100;

export const cachedMermaidRender = (
  key: string,
  compute: () => MermaidRender
): MermaidRender => {
  const existing = MERMAID_RENDER_CACHE.get(key);
  if (existing) {
    MERMAID_RENDER_CACHE.delete(key);
    MERMAID_RENDER_CACHE.set(key, existing);
    return existing;
  }
  const value = compute();
  MERMAID_RENDER_CACHE.set(key, value);
  if (MERMAID_RENDER_CACHE.size > MERMAID_RENDER_CACHE_MAX) {
    const oldest = MERMAID_RENDER_CACHE.keys().next().value;
    if (oldest) MERMAID_RENDER_CACHE.delete(oldest);
  }
  return value;
};

export const mermaidColorsFromTheme = (theme: Theme) => ({
  bg: theme.colors.surface.elevated,
  fg: theme.colors.surface.foreground,
  line: theme.colors.interactive.border,
  accent: theme.colors.primary.base,
  muted: theme.colors.surface.mutedForeground,
  surface: theme.colors.surface.muted,
  border: theme.colors.interactive.border,
  transparent: true,
  font: 'system-ui, sans-serif',
});
