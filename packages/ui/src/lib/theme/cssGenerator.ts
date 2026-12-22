import type { Theme } from '@/types/theme';
import { SEMANTIC_TYPOGRAPHY, getTypographyVariable, type SemanticTypographyKey } from '@/lib/typography';
import { deriveSubtle, ensureContrast } from './contrast';
import { withInkStates } from './inkStates';

type Variables = Record<string, string | undefined>;

const STYLE_ELEMENT_ID = 'pichamber-theme-variables';

const hexByte = (value: number): string => Math.round(value).toString(16).padStart(2, '0');

const opacity = (color: string, alpha: number): string => {
  if (color.startsWith('#')) {
    // A colour that already has alpha (derived borders do) keeps its share of it.
    const own = color.length === 9 ? Number.parseInt(color.slice(7), 16) / 255 : 1;
    return `${color.length === 9 ? color.slice(0, 7) : color}${hexByte(own * alpha * 255)}`;
  }
  if (color.startsWith('rgb')) {
    return color.replace('rgb', 'rgba').replace(')', `, ${alpha})`);
  }
  return color;
};

const darken = (color: string, percent: number): string => {
  if (!color.startsWith('#')) return color;
  const rgb = parseInt(color.slice(1), 16);
  const channels = [rgb >> 16, (rgb >> 8) & 0xff, rgb & 0xff];
  const step = Math.round(2.55 * percent);
  return `#${channels.map((channel) => hexByte(Math.min(255, Math.max(0, channel - step)))).join('')}`;
};

/**
 * Holds the theme's secondary text to WCAG AA on every surface it is drawn on
 * (app background, sidebar, cards). Themes that already meet it keep their
 * exact color; the rest are moved toward their primary text just far enough.
 */
function withReadableSecondaryText(theme: Theme): Theme {
  const { surface } = theme.colors;
  const mutedForeground = ensureContrast(
    surface.mutedForeground,
    [surface.background, surface.muted, surface.elevated],
    surface.foreground,
  );
  if (mutedForeground === surface.mutedForeground) return theme;
  return { ...theme, colors: { ...theme.colors, surface: { ...surface, mutedForeground } } };
}

/** The names Tailwind utilities read. They win over the stylesheet's own defaults. */
const tailwindVariables = ({ surface, interactive, primary, status }: Theme['colors']): Variables => ({
  background: surface.background,
  foreground: surface.foreground,
  muted: surface.muted,
  'muted-foreground': surface.mutedForeground,
  card: surface.elevated,
  'card-foreground': surface.elevatedForeground,
  popover: surface.elevated,
  'popover-foreground': surface.elevatedForeground,
  border: interactive.border,
  input: interactive.border,
  primary: primary.base,
  'primary-foreground': primary.foreground,
  secondary: surface.muted,
  'secondary-foreground': surface.mutedForeground,
  accent: surface.subtle,
  'accent-foreground': surface.foreground,
  destructive: status.error,
  'destructive-foreground': status.errorForeground,
  ring: interactive.focusRing,
  sidebar: surface.muted,
  'sidebar-foreground': surface.mutedForeground,
  'sidebar-primary': primary.base,
  'sidebar-primary-foreground': primary.foreground,
  'sidebar-accent': surface.subtle,
  'sidebar-accent-foreground': surface.foreground,
  'sidebar-border': interactive.border,
  'sidebar-ring': interactive.focusRing,
  // Tertiary text (timestamps, counts, hints): one readable step below muted,
  // in place of ad-hoc `/60`-`/80` alpha fades that drop under WCAG AA.
  // A short fade keeps it a clear step down from muted without receding on
  // dark surfaces, where timestamps and parent paths still need to scan.
  'subtle-foreground': deriveSubtle(
    surface.mutedForeground,
    [surface.background, surface.muted, surface.elevated],
    surface.background,
    { maxFade: 0.15 },
  ),
});

const appVariables = (theme: Theme): Variables => {
  const { surface, interactive, primary, status, syntax, pr, markdown, chat, tools, charts } = theme.colors;
  const { fonts, transitions } = theme.config ?? {};
  const primaryHover = primary.hover || darken(primary.base, 10);
  const chartSeries = Array.isArray(charts?.series) ? charts.series : [];

  return {
    'primary-base': primary.base,
    'primary-hover': primaryHover,
    'primary-muted': primary.muted || opacity(primary.base, 0.5),

    'surface-background': surface.background,
    'surface-foreground': surface.foreground,
    'surface-muted': surface.muted,
    'surface-muted-foreground': surface.mutedForeground,
    'surface-elevated': surface.elevated,
    'surface-elevated-foreground': surface.elevatedForeground,
    'surface-overlay': surface.overlay,
    'surface-subtle': surface.subtle,

    'interactive-border': interactive.border,
    'interactive-border-hover': interactive.borderHover,
    'interactive-border-focus': interactive.borderFocus,
    'interactive-selection': interactive.selection,
    'interactive-selection-foreground': interactive.selectionForeground,
    'interactive-focus': interactive.focus,
    'interactive-focus-ring': interactive.focusRing,
    'interactive-hover': interactive.hover,
    'interactive-active': interactive.active,

    'status-error': status.error,
    'status-error-background': status.errorBackground,
    'status-error-border': status.errorBorder,
    'status-warning': status.warning,
    'status-warning-background': status.warningBackground,
    'status-warning-border': status.warningBorder,
    'status-success': status.success,
    'status-success-background': status.successBackground,
    'status-success-border': status.successBorder,
    'status-info': status.info,
    'status-info-background': status.infoBackground,
    'status-info-border': status.infoBorder,

    'pr-open': pr?.open || status.success,
    'pr-draft': pr?.draft || surface.mutedForeground,
    'pr-blocked': pr?.blocked || status.warning,
    'pr-merged': pr?.merged || (theme.metadata.variant === 'dark' ? '#8957e5' : '#8250df'),
    'pr-closed': pr?.closed || status.error,

    'syntax-foreground': syntax.base.foreground,
    'syntax-comment': syntax.base.comment,
    'syntax-keyword': syntax.base.keyword,
    'syntax-string': syntax.base.string,
    'syntax-number': syntax.base.number,
    'syntax-function': syntax.base.function,
    'syntax-variable': syntax.base.variable,
    'syntax-type': syntax.base.type,
    'syntax-operator': syntax.base.operator,
    ...Object.fromEntries(['key', 'function', 'number', 'operator', 'string', 'type', 'variable', 'comment', 'keyword']
      .filter((token) => syntax.tokens?.[token] !== undefined)
      .map((token) => [`syntax-${token}`, syntax.tokens?.[token]])),
    'syntax-punctuation': syntax.tokens?.punctuation || opacity(syntax.base.foreground, 0.7),

    'markdown-heading1': markdown?.heading1 || primary.base,
    'markdown-heading2': markdown?.heading2 || opacity(primary.base, 0.9),
    'markdown-heading3': markdown?.heading3 || opacity(primary.base, 0.8),
    'markdown-heading4': markdown?.heading4 || surface.foreground,
    'markdown-link': markdown?.link || primary.base,
    'markdown-link-hover': markdown?.linkHover || primaryHover,
    'markdown-inline-code': markdown?.inlineCode || syntax.base.string,
    'markdown-inline-code-bg': markdown?.inlineCodeBackground || chat?.background || surface.background,
    'markdown-blockquote': markdown?.blockquote || surface.mutedForeground,
    'markdown-blockquote-border': markdown?.blockquoteBorder || interactive.border,
    'markdown-list-marker': markdown?.listMarker || opacity(primary.base, 0.6),
    'markdown-bold': markdown?.bold || surface.foreground,
    'markdown-italic': markdown?.italic || opacity(surface.foreground, 0.9),
    'markdown-strikethrough': markdown?.strikethrough || surface.mutedForeground,
    'markdown-hr': markdown?.hr || interactive.border,

    'chat-user-message-bg': chat?.userMessageBackground || surface.elevated,

    'tools-border': tools?.border || opacity(interactive.border, 0.3),
    'tools-icon': tools?.icon || surface.mutedForeground,
    'tools-title': tools?.title || surface.foreground,
    'tools-description': tools?.description || 'var(--subtle-foreground)',
    'tools-edit-added': tools?.edit?.added || status.success,
    'tools-edit-removed': tools?.edit?.removed || status.error,
    'tools-edit-line-number': tools?.edit?.lineNumber || opacity(surface.mutedForeground, 0.6),

    ...Object.fromEntries(chartSeries.map((color, index) => [`chart-${index + 1}`, color])),

    'font-sans': fonts?.sans,
    'font-family-sans': fonts?.sans,
    'font-mono': fonts?.mono,
    'font-family-mono': fonts?.mono,
    'font-heading': fonts?.heading,
    'transition-fast': transitions?.fast,
  };
};

const TYPOGRAPHY_VARIABLES: Variables = {
  'ui-regular-font-weight': '400',
  'h2-line-height': '1.25rem',
  'h3-line-height': '1.5rem',
  'h2-letter-spacing': '-0.02em',
  'h3-letter-spacing': '-0.015em',
  'markdown-body-line-height': '1.5rem',
  'markdown-body-letter-spacing': '0',
  'markdown-body-font-weight': 'var(--ui-regular-font-weight, 400)',
  'markdown-h1-line-height': '1.25rem',
  'markdown-h2-line-height': '1.25rem',
  'markdown-h3-line-height': '1.5rem',
  'markdown-h4-line-height': '1.5rem',
  'markdown-h5-line-height': '1.5rem',
  'markdown-h6-line-height': '1.5rem',
  'markdown-list-line-height': '1.375rem',
  'markdown-code-block-line-height': '1rem',
  // Tool and Markdown code output can stream. Keep its used line height on
  // the pixel grid so incremental content growth cannot accumulate remainders.
  'code-block-line-height': 'round(1.4rem, 1px)',
  'code-block-letter-spacing': '0',
  'code-block-font-weight': '400',
};

const declare = (variables: Variables, suffix = ''): string[] =>
  Object.entries(variables).flatMap(([name, value]) => (value ? [`  --${name}: ${value}${suffix};`] : []));

/** The theme's CSS variables, one declaration per line. */
export const generateThemeCss = (sourceTheme: Theme): string => {
  const theme = withReadableSecondaryText(withInkStates(sourceTheme));
  const textSizes = Object.entries(SEMANTIC_TYPOGRAPHY)
    .map(([key, size]) => `  ${getTypographyVariable(key as SemanticTypographyKey)}: ${size};`);
  return [
    ...declare(tailwindVariables(theme.colors), ' !important'),
    ...declare(appVariables(theme)),
    ...declare(TYPOGRAPHY_VARIABLES),
    ...textSizes,
  ].join('\n');
};

/** Draws the page in this theme. */
export const applyTheme = (theme: Theme): void => {
  const { variant } = theme.metadata;
  const selectors = variant === 'dark' ? ':root, .dark' : ':root, :root:not(.dark)';
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = `${selectors} {\n${generateThemeCss(theme)}\n}`;
  document.getElementById(STYLE_ELEMENT_ID)?.remove();
  document.head.appendChild(style);

  const root = document.documentElement;
  root.classList.remove('light', 'dark');
  root.classList.add(variant);
  root.setAttribute('data-theme', variant);
};
