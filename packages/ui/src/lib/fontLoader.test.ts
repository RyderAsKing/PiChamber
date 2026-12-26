import { beforeEach, describe, expect, test } from 'bun:test';
import { setGlobal } from '@/test-kit/page';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { resetSystemInfoCache } from '@/lib/system-info';
import { loadMonoFont, loadUiFont, resetFontLoaderForTests } from './fontLoader';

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
  test('skips jsDelivr web font fetches when offline or when system info fails', async () => {
    systemInfoState = 'offline';
    await loadUiFont('inter');
    await loadMonoFont('jetbrains-mono');
    expect(loadedUrls).toEqual([]);

    systemInfoState = 'down';
    resetSystemInfoCache();
    await loadUiFont('inter');
    expect(loadedUrls).toEqual([]);
  });

  test('loads jsDelivr fonts on an online runtime and never fetches for system fonts', async () => {
    await loadUiFont('system');
    await loadMonoFont('system-mono');
    expect(loadedUrls).toEqual([]);

    await loadUiFont('inter');
    expect(loadedUrls.length).toBeGreaterThan(0);
    expect(loadedUrls.every((url) => url.includes('cdn.jsdelivr.net'))).toBe(true);
  });
});
