import { CODE_FONT_OPTION_MAP, UI_FONT_OPTION_MAP, type FontFaceSource, type MonoFontOption, type UiFontOption } from '@/lib/fontOptions';

const loadedFaces = new Set<string>();
const pendingFaces = new Map<string, Promise<void>>();

const TERMINAL_NERD_FONT_RANGE = 'U+23FB-23FE, U+2B58, U+E000-F8FF, U+F0000-FFFFF';

export const TERMINAL_NERD_FONT_SOURCES = [
  {
    family: 'Symbols Nerd Font Mono',
    assetKey: 'nerd-fonts-symbols/SymbolsNerdFontMono-Regular.woff2',
  },
] as const;

let nerdFontsLoaded = false;
let nerdFontsPending: Promise<void> | null = null;

// Vite emits each bundled `.woff2` as a standalone hashed static asset and maps
// its path to a URL string here; the browser downloads a font file only when
// `FontFace.load()` is invoked for that chosen family or when a terminal mounts.
// `inter` is excluded because `styles/inter.css` owns the default interface font.
const loadBundledFontModules = (): Record<string, string> => {
  try {
    return import.meta.glob<string>(['../assets/fonts/*/*.woff2', '!../assets/fonts/inter/*.woff2'], {
      eager: true,
      import: 'default',
      query: '?url',
    });
  } catch {
    // Running outside Vite (for example Bun unit tests without the glob transform).
    return {};
  }
};

const BUNDLED_FONT_ASSET_MAP = new Map<string, string>();
for (const [assetPath, url] of Object.entries(loadBundledFontModules())) {
  const match = assetPath.match(/assets\/fonts\/([^/]+\/[^/]+\.woff2)$/i);
  if (match?.[1] && url) {
    BUNDLED_FONT_ASSET_MAP.set(match[1], url);
  }
}

let testAssetOverrides: Map<string, string> | null = null;

const resolveBundledFontUrl = (assetKey: string): string | null =>
  testAssetOverrides?.get(assetKey) ?? BUNDLED_FONT_ASSET_MAP.get(assetKey) ?? null;

export const fontFaceAssetKey = (source: FontFaceSource, weight: number): string =>
  `${source.assetDir}/${source.filePrefix}-latin-${weight}-normal.woff2`;

const loadFace = (source: FontFaceSource, weight: number) => {
  const key = `${source.family}:${weight}`;
  if (loadedFaces.has(key)) {
    return Promise.resolve();
  }

  const pending = pendingFaces.get(key);
  if (pending) {
    return pending;
  }

  if (typeof document === 'undefined' || typeof FontFace === 'undefined' || !document.fonts) {
    return Promise.resolve();
  }

  const url = resolveBundledFontUrl(fontFaceAssetKey(source, weight));
  if (!url) {
    return Promise.resolve();
  }

  const face = new FontFace(source.family, `url(${url}) format('woff2')`, {
    style: 'normal',
    weight: String(weight),
    display: 'swap',
  });

  document.fonts.add(face);
  const promise = face.load()
    .then(() => {
      loadedFaces.add(key);
    })
    .catch((error) => {
      document.fonts.delete(face);
      console.warn(`Failed to load font: ${source.family} ${weight}`, error);
    })
    .finally(() => {
      pendingFaces.delete(key);
    });

  pendingFaces.set(key, promise);
  return promise;
};

const loadSource = async (source: FontFaceSource | undefined) => {
  if (!source || typeof document === 'undefined' || typeof FontFace === 'undefined' || !document.fonts) {
    return;
  }

  await Promise.all(source.weights.map((weight) => loadFace(source, weight)));
};

export const loadUiFont = (font: UiFontOption) => loadSource(UI_FONT_OPTION_MAP[font]?.source);

export const loadMonoFont = (font: MonoFontOption) => loadSource(CODE_FONT_OPTION_MAP[font]?.source);

/**
 * Loads the bundled terminal Nerd Font symbols once on first terminal mount so
 * Powerline/Nerd Font glyphs work offline without fetching from a CDN.
 */
export const loadTerminalNerdFonts = async (): Promise<void> => {
  if (nerdFontsLoaded || typeof document === 'undefined' || typeof FontFace === 'undefined' || !document.fonts) {
    return;
  }
  if (nerdFontsPending) {
    return nerdFontsPending;
  }

  let anyLoaded = false;
  const loadPromise = Promise.allSettled(
    TERMINAL_NERD_FONT_SOURCES.map((source) => {
      const url = resolveBundledFontUrl(source.assetKey);
      if (!url) {
        return Promise.resolve();
      }
      const face = new FontFace(source.family, `url(${url}) format('woff2')`, {
        style: 'normal',
        weight: '400',
        display: 'swap',
        unicodeRange: TERMINAL_NERD_FONT_RANGE,
      });
      document.fonts.add(face);
      return face.load()
        .then(() => {
          anyLoaded = true;
        })
        .catch((error) => {
          document.fonts.delete(face);
          console.warn(`Failed to load font: ${source.family}`, error);
        });
    }),
  ).then(() => {
    if (anyLoaded) {
      nerdFontsLoaded = true;
      document.documentElement.classList.add('fonts-loaded');
    }
  }).finally(() => {
    if (nerdFontsPending === loadPromise) {
      nerdFontsPending = null;
    }
  });

  nerdFontsPending = loadPromise;
  return loadPromise;
};

/** Test-only: provide bundled font asset URLs when running outside Vite's glob transform. */
export const setBundledFontAssetsForTests = (assets: Record<string, string> | null): void => {
  testAssetOverrides = assets ? new Map(Object.entries(assets)) : null;
};

/** Test-only: clear loaded/in-flight face tracking between cases. */
export const resetFontLoaderForTests = (): void => {
  loadedFaces.clear();
  pendingFaces.clear();
  nerdFontsLoaded = false;
  nerdFontsPending = null;
  testAssetOverrides = null;
  if (typeof document !== 'undefined') {
    document.documentElement?.classList?.remove('fonts-loaded');
  }
};
