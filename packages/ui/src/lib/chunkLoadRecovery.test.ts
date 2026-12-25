import { describe, expect, test } from 'bun:test';
import { createElement, Suspense } from 'react';
import { renderToString } from 'react-dom/server';

import { importWithChunkRecovery, lazyWithChunkRecovery } from './chunkLoadRecovery';

describe('importWithChunkRecovery', () => {
  test('schedules recovery reload when stored reload marker is corrupt', async () => {
    const globalWithWindow = globalThis as unknown as { window?: unknown };
    const previousWindow = globalWithWindow.window;
    let storedMarker: string | null = null;
    let reloadCount = 0;

    globalWithWindow.window = {
      sessionStorage: {
        getItem: () => '{not json',
        setItem: (_key: string, value: string) => {
          storedMarker = value;
        },
      },
      setTimeout: (callback: () => void) => {
        callback();
        return 0;
      },
      location: {
        reload: () => {
          reloadCount += 1;
        },
      },
    };

    try {
      let caught: unknown;
      try {
        await importWithChunkRecovery(async () => {
          throw new Error('Failed to fetch dynamically imported module');
        }, { retries: 0 });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(storedMarker).not.toBeNull();
      expect(reloadCount).toBe(1);
    } finally {
      if (previousWindow === undefined) {
        delete globalWithWindow.window;
      } else {
        globalWithWindow.window = previousWindow;
      }
    }
  });
});

describe('lazyWithChunkRecovery', () => {
  const Surface = ({ name }: { name: string }) => createElement('p', null, name);
  const render = (component: typeof Surface) => renderToString(
    createElement(Suspense, { fallback: 'loading' }, createElement(component, { name: 'ready' })),
  );

  test('renders without suspending once preloaded', async () => {
    const LazySurface = lazyWithChunkRecovery(async () => ({ default: Surface }));
    expect(render(LazySurface)).toContain('loading');
    await LazySurface.preload();
    expect(render(LazySurface)).toContain('<p>ready</p>');
  });

  test('a failed preload never reloads the page and can be retried', async () => {
    let attempts = 0;
    let reloads = 0;
    const globalWithWindow = globalThis as unknown as { window?: unknown };
    const previousWindow = globalWithWindow.window;
    globalWithWindow.window = {
      sessionStorage: { getItem: () => null, setItem: () => undefined },
      setTimeout: (callback: () => void) => { callback(); return 0; },
      location: { reload: () => { reloads += 1; } },
    };
    try {
      const LazySurface = lazyWithChunkRecovery(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('Failed to fetch dynamically imported module');
        return { default: Surface };
      });
      await LazySurface.preload();
      expect(reloads).toBe(0);
      await LazySurface.preload();
      expect(render(LazySurface)).toContain('<p>ready</p>');
    } finally {
      if (previousWindow === undefined) delete globalWithWindow.window;
      else globalWithWindow.window = previousWindow;
    }
  });
});
