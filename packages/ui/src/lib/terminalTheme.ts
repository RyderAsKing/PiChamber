import type { Theme } from '@/types/theme';

export interface TerminalTheme {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  selectionForeground?: string;
  selectionInactiveBackground?: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

/** The selection at a third of its strength, for an unfocused terminal. */
function inactiveSelection(color: string): string {
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
  if (!hex) return color;
  const alpha = hex[2] ? Number.parseInt(hex[2], 16) : 255;
  return `#${hex[1]}${Math.round(alpha * 0.31).toString(16).padStart(2, '0')}`;
}

export function convertThemeToXterm(theme: Theme): TerminalTheme {
  const { colors } = theme;
  const syntax = colors.syntax.base;

  return {

    background: colors.surface.background,
    foreground: syntax.foreground,
    cursor: colors.interactive.cursor,
    cursorAccent: colors.surface.background,

    selectionBackground: colors.interactive.selection,
    selectionForeground: colors.interactive.selectionForeground,
    selectionInactiveBackground: inactiveSelection(colors.interactive.selection),

    black: colors.surface.muted,
    red: colors.status.error,
    green: colors.status.success,
    yellow: colors.status.warning,
    blue: syntax.function,
    magenta: syntax.keyword,
    cyan: syntax.type,
    white: syntax.foreground,

    brightBlack: syntax.comment,
    brightRed: colors.status.error,
    brightGreen: colors.status.success,
    brightYellow: colors.status.warning,
    brightBlue: syntax.function,
    brightMagenta: syntax.keyword,
    brightCyan: syntax.type,
    brightWhite: colors.surface.elevatedForeground,
  };
}

/**
 * Get terminal options for the xterm.js renderer.
 */
export function getXtermTerminalOptions(
  fontFamily: string,
  fontSize: number,
  theme: TerminalTheme,
) {
  const powerlineFallbacks =
    '"JetBrainsMonoNL Nerd Font", "JetBrainsMono Nerd Font", "FiraCode Nerd Font", "Symbols Nerd Font Mono", "Cascadia Code PL", "Fira Code", "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", "Courier New", monospace';
  const augmentedFontFamily = `${fontFamily}, ${powerlineFallbacks}`;

  return {
    // Only while it has focus.
    cursorBlink: true,
    cursorStyle: 'bar' as const,
    cursorInactiveStyle: 'none' as const,
    fontSize,
    fontFamily: augmentedFontFamily,
    allowTransparency: false,
    convertEol: true,
    scrollback: 10_000,
    theme,
  };
}

/** What a shell is told about the page's colours, so that programs in it can match them. */
export const terminalAppearance = ({ colors, metadata }: Theme) => ({
  themeMode: metadata.variant === 'light' ? 'light' as const : 'dark' as const,
  terminalBackground: colors.surface.background,
  terminalForeground: colors.syntax.base.foreground,
});
