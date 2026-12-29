import { beforeEach, describe, expect, test } from 'bun:test';
import { setGlobal } from '@/test-kit/page';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { resetSystemInfoCache } from '@/lib/system-info';
import { loadMonoFont, loadTerminalNerdFonts, loadUiFont, resetFontLoaderForTests } from './fontLoader';

let systemInfoState: 'online' | 'offline' | 'down' = 'online';
let loadedUrls: string[] = [];
let runtimeCounter = 0;

class FakeFontFace {
  family: string;
  source: string;
  constructor(family: string, source: string) {
    this.family = family;
    this.source = source;
  }
  async load() {
    loadedUrls.push(this.source);
    return this;
  }
}

setGlobal('FontFace', FakeFontFace as unknown as typeof FontFace);
setGlobal('fetch', async (input: string | URL) => {
  const url = new URL(String(input), 'https://pi.test');
  if (url.pathname === '/api/system/info') {
    if (systemInfoState === 'down') return new Response(null, { status: 503 });
    return Response.json({ pichamberVersion: '1.1.4', offlineMode: systemInfoState === 'offline' });
  }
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

beforeEach(() => {
  systemInfoState = 'online';
  loadedUrls = [];
  fakeFonts.clear();
  resetFontLoaderForTests();
  resetSystemInfoCache();
  switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.test', runtimeKey: `fonts-${(runtimeCounter += 1)}` });
});

describe('fontLoader offline behavior', () => {
  test('skips jsDelivr web font and terminal Nerd Font fetches when offline or when system info fails', async () => {
    systemInfoState = 'offline';
    await loadUiFont('geist-sans');
    await loadMonoFont('jetbrains-mono');
    await loadTerminalNerdFonts();
    expect(loadedUrls).toEqual([]);
    expect(document.documentElement.classList.contains('fonts-loaded')).toBe(false);

    systemInfoState = 'down';
    resetSystemInfoCache();
    await loadUiFont('geist-sans');
    await loadTerminalNerdFonts();
    expect(loadedUrls).toEqual([]);
    expect(document.documentElement.classList.contains('fonts-loaded')).toBe(false);
  });

  test('loads jsDelivr fonts and terminal Nerd Fonts on an online runtime and never fetches for bundled or system fonts', async () => {
    await loadUiFont('inter');
    await loadUiFont('system');
    await loadMonoFont('system-mono');
    expect(loadedUrls).toEqual([]);

    await loadUiFont('geist-sans');
    expect(loadedUrls.length).toBeGreaterThan(0);
    expect(loadedUrls.every((url) => url.includes('cdn.jsdelivr.net'))).toBe(true);

    loadedUrls = [];
    await loadTerminalNerdFonts();
    expect(loadedUrls).toHaveLength(2);
    expect(loadedUrls.every((url) => url.includes('nerdfont-webfonts'))).toBe(true);
    expect(document.documentElement.classList.contains('fonts-loaded')).toBe(true);

    // Subsequent calls are idempotent once loaded.
    loadedUrls = [];
    await loadTerminalNerdFonts();
    expect(loadedUrls).toEqual([]);
  });

  test('loads terminal Nerd Fonts after switching from an offline runtime to an online runtime', async () => {
    systemInfoState = 'offline';
    await loadTerminalNerdFonts();
    expect(loadedUrls).toEqual([]);

    systemInfoState = 'online';
    switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.test', runtimeKey: `fonts-online-${(runtimeCounter += 1)}` });
    await loadTerminalNerdFonts();
    expect(loadedUrls).toHaveLength(2);
    expect(document.documentElement.classList.contains('fonts-loaded')).toBe(true);
  });
});
