import type { Theme } from '@/types/theme';

const pickMergedColor = ({ metadata, colors: { syntax } }: Theme): string => (
  [syntax.tokens?.className, syntax.tokens?.enum, syntax.tokens?.variableGlobal, syntax.base.keyword]
    .find((color) => color?.trim()) ?? (metadata.variant === 'dark' ? '#8957e5' : '#8250df')
);

export const withPrColors = (theme: Theme): Theme => {
  if (theme.colors.pr) {
    return theme;
  }

  return {
    ...theme,
    colors: {
      ...theme.colors,
      pr: {
        open: theme.colors.status.success,
        draft: theme.colors.surface.mutedForeground,
        blocked: theme.colors.status.warning,
        merged: pickMergedColor(theme),
        closed: theme.colors.status.error,
      },
    },
  };
};
