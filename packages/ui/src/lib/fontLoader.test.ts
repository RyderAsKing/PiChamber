import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, test } from 'bun:test';
import { setGlobal } from '@/test-kit/page';
import { CODE_FONT_OPTIONS, UI_FONT_OPTIONS } from './fontOptions';
import {
  TERMINAL_NERD_FONT_SOURCES,
  fontFaceAssetKey,
  loadMonoFont,
  loadTerminalNerdFonts,
  loadUiFont,
  resetFontLoaderForTests,
  setBundledFontAssetsForTests,
} from './fontLoader';

let loadedFaces: Array<{ family: string; source: string; descriptors?: FontFaceDescriptors }> = [];
let shouldFailLoad = false;
let fetchCalls = 0;

class FakeFontFace {
  family: string;
  source: string;
  descriptors?: FontFaceDescriptors;
  constructor(family: string, source: string, descriptors?: FontFaceDescriptors) {
    this.family = family;
    this.source = source;
    this.descriptors = descriptors;
  }
  async load() {
    if (shouldFailLoad) throw new Error('load failed');
    loadedFaces.push({ family: this.family, source: this.source, descriptors: this.descriptors });
    return this;
  }
}

setGlobal('FontFace', FakeFontFace as unknown as typeof FontFace);
setGlobal('fetch', async () => {
  fetchCalls += 1;
  return Response.json({});
});

const fakeFonts = new Set<unknown>();
Object.defineProperty(document, 'fonts', {
  configurable: true,
  value: {
    add: (face: unknown) => fakeFonts.add(face),
    delete: (face: unknown) => fakeFonts.delete(face),
  },
});

const ASSETS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets/fonts');

const buildTestAssetMap = (): Record<string, string> => {
  const map: Record<string, string> = {};
  for (const option of [...UI_FONT_OPTIONS, ...CODE_FONT_OPTIONS]) {
    if (!option.source) continue;
    for (const weight of option.source.weights) {
      const key = fontFaceAssetKey(option.source, weight);
      map[key] = `/assets/${key.replace('/', '-')}`;
    }
  }
  for (const source of TERMINAL_NERD_FONT_SOURCES) {
    map[source.assetKey] = `/assets/${source.assetKey.replace('/', '-')}`;
  }
  return map;
};

beforeEach(() => {
  loadedFaces = [];
  shouldFailLoad = false;
  fetchCalls = 0;
  fakeFonts.clear();
  resetFontLoaderForTests();
  setBundledFontAssetsForTests(buildTestAssetMap());
});

describe('fontLoader bundled assets', () => {
  test('ships every configured font weight and its license file on disk', () => {
    const seenDirs = new Set<string>();
    for (const option of [...UI_FONT_OPTIONS, ...CODE_FONT_OPTIONS]) {
      if (!option.source) continue;
      seenDirs.add(option.source.assetDir);
      for (const weight of option.source.weights) {
        const assetPath = path.join(ASSETS_ROOT, fontFaceAssetKey(option.source, weight));
        expect(existsSync(assetPath)).toBe(true);
        const header = readFileSync(assetPath).subarray(0, 4).toString('ascii');
        expect(header).toBe('wOF2');
      }
    }
    for (const source of TERMINAL_NERD_FONT_SOURCES) {
      const assetPath = path.join(ASSETS_ROOT, source.assetKey);
      expect(existsSync(assetPath)).toBe(true);
      const header = readFileSync(assetPath).subarray(0, 4).toString('ascii');
      expect(header).toBe('wOF2');
      seenDirs.add(source.assetKey.split('/')[0]!);
    }
    for (const dir of seenDirs) {
      const licensePath = path.join(ASSETS_ROOT, dir, 'LICENSE.txt');
      expect(existsSync(licensePath)).toBe(true);
      expect(readFileSync(licensePath, 'utf8').trim().length).toBeGreaterThan(100);
    }
  });

  test('loads only the requested bundled UI/mono font or terminal Nerd Font on demand without network calls', async () => {
    await loadUiFont('inter');
    await loadUiFont('system');
    await loadMonoFont('system-mono');
    expect(loadedFaces).toEqual([]);
    expect(fetchCalls).toBe(0);

    await loadUiFont('geist-sans');
    expect(loadedFaces.map((f) => f.family)).toEqual(['Geist Sans', 'Geist Sans', 'Geist Sans']);
    expect(loadedFaces.every((f) => f.source.includes('/assets/geist-sans-') && !f.source.includes('jsdelivr'))).toBe(true);
    expect(fetchCalls).toBe(0);

    // Repeating the same font is a no-op once loaded.
    loadedFaces = [];
    await loadUiFont('geist-sans');
    expect(loadedFaces).toEqual([]);

    await loadMonoFont('commit-mono');
    expect(loadedFaces.map((f) => f.family)).toEqual(['Commit Mono', 'Commit Mono', 'Commit Mono']);
    expect(loadedFaces.every((f) => f.source.includes('/assets/commit-mono-'))).toBe(true);

    loadedFaces = [];
    await loadTerminalNerdFonts();
    expect(loadedFaces).toHaveLength(1);
    expect(loadedFaces[0]?.family).toBe('Symbols Nerd Font Mono');
    expect(loadedFaces[0]?.source).toContain('SymbolsNerdFontMono-Regular.woff2');
    expect(document.documentElement.classList.contains('fonts-loaded')).toBe(true);

    // Terminal Nerd Fonts load once and stay cached.
    loadedFaces = [];
    await loadTerminalNerdFonts();
    expect(loadedFaces).toEqual([]);
    expect(fetchCalls).toBe(0);
  });

  test('removes failed FontFace entries and allows retry on subsequent loads', async () => {
    shouldFailLoad = true;
    await loadUiFont('roboto');
    await loadTerminalNerdFonts();
    expect(fakeFonts.size).toBe(0);
    expect(document.documentElement.classList.contains('fonts-loaded')).toBe(false);

    shouldFailLoad = false;
    await loadUiFont('roboto');
    await loadTerminalNerdFonts();
    expect(loadedFaces.filter((f) => f.family === 'Roboto')).toHaveLength(3);
    expect(document.documentElement.classList.contains('fonts-loaded')).toBe(true);
  });
});
