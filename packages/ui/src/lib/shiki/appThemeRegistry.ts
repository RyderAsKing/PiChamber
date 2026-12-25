import { registerCustomTheme } from '@pierre/diffs';

import type { Theme } from '@/types/theme';
import type { VSCodeTextMateTheme, VSCodeTokenColorRule } from './vscodeTextMateTheme';
import { buildTextMateThemeFromAppTheme } from './textMateThemeFromAppTheme';
import { RecentMap } from '@/lib/recentMap';

export type ShikiThemeRegistrationResolvedLike = VSCodeTextMateTheme & {
  settings: VSCodeTokenColorRule[];
  fg: string;
  bg: string;
};

const isHex8 = (value: string): boolean => /^#[0-9a-fA-F]{8}$/.test(value);

const stripAlpha = (value: string): string => {
  if (isHex8(value)) {
    return value.slice(0, 7);
  }
  return value;
};

function withStableStringId<T extends object>(value: T, id: string): T {
  Object.defineProperty(value, 'toString', {
    value: () => id,
    enumerable: false,
    configurable: true,
  });

  Object.defineProperty(value, Symbol.toPrimitive, {
    value: () => id,
    enumerable: false,
    configurable: true,
  });

  return value;
}

const resolvedThemes = new RecentMap<ShikiThemeRegistrationResolvedLike>(40);
const registeredPierreThemeSignatures = new Map<string, string>();

export const getThemeContentSignature = (theme: Theme): string => JSON.stringify(theme);

const toResolvedTheme = (raw: VSCodeTextMateTheme, id: string): ShikiThemeRegistrationResolvedLike => {
  const bgRaw = raw.colors?.['editor.background'];
  const fgRaw = raw.colors?.['editor.foreground'];

  const bg = bgRaw ? stripAlpha(bgRaw) : undefined;
  const fg = fgRaw ? stripAlpha(fgRaw) : undefined;

  if (!bg || !fg) {
    throw new Error(`Theme "${id}" is missing editor.background/editor.foreground`);
  }

  const settings = raw.tokenColors ?? [];

  return withStableStringId(
    {
      ...raw,
      name: id,
      fg,
      bg,
      settings,
    },
    id,
  );
};

export const getResolvedShikiTheme = (theme: Theme): ShikiThemeRegistrationResolvedLike => (
  resolvedThemes.getOrMake(getThemeContentSignature(theme), () => toResolvedTheme(buildTextMateThemeFromAppTheme(theme), theme.metadata.id))
);

export const ensurePierreThemeRegistered = (theme: Theme): void => {
  const id = theme.metadata.id;
  const signature = getThemeContentSignature(theme);
  if (registeredPierreThemeSignatures.get(id) === signature) {
    return;
  }

  const resolved = getResolvedShikiTheme(theme);
  registerCustomTheme(id, async () => resolved);
  registeredPierreThemeSignatures.set(id, signature);
};
