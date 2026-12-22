export const SEMANTIC_TYPOGRAPHY = {
  markdown: '0.875rem',
  code: '0.8125rem',
  uiHeader: '0.9375rem',
  uiLabel: '0.8750rem',
  /** Secondary lines: session details, helper text, status */
  meta: '0.8125rem',
  /** Tertiary: timestamps, counts, badges, shortcuts */
  micro: '0.75rem',
  /** Settings page / detail-pane title — larger than section headers */
  settingsPageTitle: '1.125rem',
} as const;

export type SemanticTypographyKey = keyof typeof SEMANTIC_TYPOGRAPHY;

export function getTypographyVariable(key: SemanticTypographyKey): string {
  return `--text-${key.replace(/([A-Z])/g, '-$1').toLowerCase()}`;
}

/** Every tool output reads as one code block, inline or in the dialog. */
const toolOutput = {
  fontSize: 'var(--text-code)',
  lineHeight: 'var(--code-block-line-height)',
  letterSpacing: 'var(--code-block-letter-spacing)',
  fontWeight: 'var(--code-block-font-weight)',
};

export const typography = { tool: { popup: toolOutput } };

const plainToolOutput = { ...toolOutput, background: 'transparent', backgroundColor: 'transparent', margin: 0 };

export const toolDisplayStyles = {
  getCollapsedStyles: () => ({ ...plainToolOutput, padding: '0.375rem', borderRadius: 0 }),
  getPopupStyles: () => ({ ...plainToolOutput, padding: '0.75rem', borderRadius: '0.75rem' }),
  getPopupContainerStyles: () => ({
    ...plainToolOutput,
    padding: '1rem',
    borderRadius: '0.5rem',
    overflowX: 'auto' as const,
  }),
};
