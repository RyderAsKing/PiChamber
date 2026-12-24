import React from 'react';
import { renderMermaidSVG } from 'beautiful-mermaid';
import type { Theme } from '@/types/theme';
import { useOpenChatPreview } from '../chatPreviewContext';
import type { MermaidRender } from './decorate';
import { MERMAID_BLOCK_SELECTOR } from './mermaidViewer';
import { RecentMap } from '@/lib/recentMap';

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

/** Diagrams drawn lately, by theme, mode, and source: layout is slow, and a reply being written asks for each one again and again. */
export const mermaidRenders = new RecentMap<MermaidRender>(100);

/** The library asks Google for its fonts in every drawing. The app draws with its own, and asks no one. */
const WEB_FONTS = /^\s*@import url\('https:\/\/fonts\.googleapis\.com\/[^']*'\);\n/gm;

export const drawMermaid = (source: string, colors: ReturnType<typeof mermaidColorsFromTheme>): string =>
  renderMermaidSVG(source, colors).replace(WEB_FONTS, '');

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
