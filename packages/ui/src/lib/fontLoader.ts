import { CODE_FONT_OPTION_MAP, UI_FONT_OPTION_MAP, type FontFaceSource, type MonoFontOption, type UiFontOption } from '@/lib/fontOptions';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { fetchSystemInfo, getKnownOfflineMode } from '@/lib/system-info';

const loadedFaces = new Set<string>();
const pendingFaces = new Map<string, Promise<void>>();

const TERMINAL_NERD_FONT_RANGE = 'U+E000-F8FF, U+F0000-FFFFF';
const TERMINAL_NERD_FONT_SOURCES = [
  {
    family: 'JetBrainsMono Nerd Font',
    url: 'https://cdn.jsdelivr.net/gh/mshaugh/nerdfont-webfonts@v3.3.0/build/fonts/JetBrainsMonoNerdFont-Regular.woff2',
  },
  {
    family: 'FiraCode Nerd Font',
    url: 'https://cdn.jsdelivr.net/gh/mshaugh/nerdfont-webfonts@v3.3.0/build/fonts/FiraCodeNerdFont-Regular.woff2',
  },
] as const;

let nerdFontsLoaded = false;
let nerdFontsPending: Promise<void> | null = null;

const buildFontUrl = (source: FontFaceSource, weight: number) => {
  const packageName = encodeURIComponent(source.packageName).replace('%40', '@').replace('%2F', '/');
  return `https://cdn.jsdelivr.net/npm/${packageName}/files/${source.filePrefix}-latin-${weight}-normal.woff2`;
};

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

  const face = new FontFace(source.family, `url(${buildFontUrl(source, weight)}) format('woff2')`, {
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

const isOfflineForFonts = async (): Promise<boolean> => {
  const known = getKnownOfflineMode();
  if (known !== null) return known;
  try {
    return (await fetchSystemInfo()).offlineMode === true;
  } catch {
    // Fail closed so offline/air-gapped hosts never hit jsDelivr or stall startup.
    return true;
  }
};

const loadSource = async (source: FontFaceSource | undefined) => {
  if (!source || typeof document === 'undefined' || typeof FontFace === 'undefined' || !document.fonts) {
    return;
  }
  if (await isOfflineForFonts()) {
    return;
  }

  await Promise.all(source.weights.map((weight) => loadFace(source, weight)));
};

export const loadUiFont = (font: UiFontOption) => loadSource(UI_FONT_OPTION_MAP[font]?.source);

export const loadMonoFont = (font: MonoFontOption) => loadSource(CODE_FONT_OPTION_MAP[font]?.source);

/**
 * Loads the optional terminal Nerd Fonts from jsDelivr once on first terminal
 * mount when the active runtime is confirmed online. Skipped when offline or
 * while offline state cannot be resolved so terminals stay fast and quiet.
 */
export const loadTerminalNerdFonts = async (): Promise<void> => {
  if (nerdFontsLoaded || typeof document === 'undefined' || typeof FontFace === 'undefined' || !document.fonts) {
    return;
  }
  if (nerdFontsPending) {
    return nerdFontsPending;
  }
  const runtimeKey = getRuntimeKey();
  if (await isOfflineForFonts()) {
    return;
  }
  if (getRuntimeKey() !== runtimeKey) {
    return;
  }
  if (nerdFontsLoaded) {
    return;
  }
  if (nerdFontsPending) {
    return nerdFontsPending;
  }

  let anyLoaded = false;
  const loadPromise = Promise.allSettled(
    TERMINAL_NERD_FONT_SOURCES.map((source) => {
      const face = new FontFace(source.family, `url(${source.url}) format('woff2')`, {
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

/** Test-only: clear loaded/in-flight face tracking between cases. */
export const resetFontLoaderForTests = (): void => {
  loadedFaces.clear();
  pendingFaces.clear();
  nerdFontsLoaded = false;
  nerdFontsPending = null;
  if (typeof document !== 'undefined') {
    document.documentElement?.classList?.remove('fonts-loaded');
  }
};
