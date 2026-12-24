import React, { useEffect, useSyncExternalStore } from 'react';
import type { SupportedLanguages } from '@pierre/diffs';
import type { WorkerPoolManager } from '@pierre/diffs/worker';

import { useOptionalThemeSystem } from './useThemeSystem';
import { importWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import { getDefaultTheme } from '@/lib/theme/themes';
import type { Theme } from '@/types/theme';
// NOTE: keep provider lightweight; avoid main-thread diff parsing here.
// This module must not statically import `@pierre/diffs` runtime code:
// `@pierre/diffs/worker` pulls the Shiki highlighter (core + oniguruma engine
// + grammar registry) into the eager startup graph and `initialize()` spawns
// workers plus a main-thread shared highlighter before any diff is visible.
// Everything heavy loads when a diff surface opens (`warmDiffWorkers`,
// `useWorkerPool`), never at startup.

// Preload common languages for faster initial diff rendering
const PRELOAD_LANGS: SupportedLanguages[] = [
  // Keep small; workers load others on-demand.
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'json',
  'markdown',
  // Loaded on demand, HTML never highlights (its grammar embeds CSS and
  // JavaScript); a Visuals page's Code view and .html files need it.
  'html',
];

interface DiffWorkerProviderProps {
  children: React.ReactNode;
}

type WorkerPoolStyle = 'unified' | 'split';

const WORKER_POOL_CONFIG: Record<WorkerPoolStyle, { poolSize: number; totalASTLRUCacheSize: number; lineDiffType: 'none' | 'word-alt' }> = {
  unified: {
    poolSize: 1,
    totalASTLRUCacheSize: 24,
    lineDiffType: 'none',
  },
  split: {
    poolSize: 2,
    totalASTLRUCacheSize: 56,
    lineDiffType: 'word-alt',
  },
};

type PoolModules = {
  WorkerPoolManager: typeof WorkerPoolManager;
  workerFactory: () => Worker;
  ensurePierreThemeRegistered: (theme: Theme) => void;
};

let poolModulesPromise: Promise<PoolModules> | null = null;

const loadPoolModules = (): Promise<PoolModules> => {
  poolModulesPromise ??= importWithChunkRecovery(() => Promise.all([
    import('@pierre/diffs/worker'),
    import('@/lib/diff/workerFactory'),
    import('@/lib/shiki/appThemeRegistry'),
  ])).then(([workerModule, factoryModule, themeRegistryModule]) => ({
    WorkerPoolManager: workerModule.WorkerPoolManager,
    workerFactory: factoryModule.workerFactory,
    ensurePierreThemeRegistered: themeRegistryModule.ensurePierreThemeRegistered,
  }), (error: unknown) => {
    // No diff is drawn without a pool, so the next one that opens asks again.
    poolModulesPromise = null;
    poolsRequested.clear();
    throw error;
  });
  return poolModulesPromise;
};

const pools: Partial<Record<WorkerPoolStyle, WorkerPoolManager>> = {};
const poolsRequested = new Set<WorkerPoolStyle>();
const poolListeners = new Set<() => void>();

let renderThemes: { light: Theme; dark: Theme } | null = null;

const reportFailure = (error: unknown) => console.warn('Could not start the diff workers', error);

const notifyPoolListeners = () => {
  for (const listener of poolListeners) listener();
};

const applyRenderOptions = (style: WorkerPoolStyle, pool: WorkerPoolManager, modules: PoolModules) => {
  if (renderThemes) {
    modules.ensurePierreThemeRegistered(renderThemes.light);
    modules.ensurePierreThemeRegistered(renderThemes.dark);
  }
  void pool.setRenderOptions({
    theme: renderThemes
      ? { light: renderThemes.light.metadata.id, dark: renderThemes.dark.metadata.id }
      : { light: 'pierre-light', dark: 'pierre-dark' },
    lineDiffType: WORKER_POOL_CONFIG[style].lineDiffType,
  });
};

const ensurePool = (style: WorkerPoolStyle): void => {
  if (typeof window === 'undefined' || poolsRequested.has(style)) return;
  poolsRequested.add(style);
  void loadPoolModules().then((modules) => {
    if (pools[style]) return;
    const config = WORKER_POOL_CONFIG[style];
    const pool = new modules.WorkerPoolManager(
      {
        workerFactory: modules.workerFactory,
        poolSize: config.poolSize,
        totalASTLRUCacheSize: config.totalASTLRUCacheSize,
      },
      {
        theme: {
          light: 'pierre-light',
          dark: 'pierre-dark',
        },
        langs: PRELOAD_LANGS,
        lineDiffType: config.lineDiffType,
        preferredHighlighter: 'shiki-wasm',
      }
    );
    void pool.initialize();
    pools[style] = pool;
    applyRenderOptions(style, pool, modules);
    notifyPoolListeners();
  }).catch(reportFailure);
};

const subscribeToPools = (listener: () => void): (() => void) => {
  poolListeners.add(listener);
  return () => poolListeners.delete(listener);
};

/**
 * Register the active app themes with @pierre/diffs and forward them to live
 * pools. Without a pool there is nothing to update: `ensurePool` applies the
 * latest themes when it creates one, and each diff surface also registers the
 * themes it renders with.
 */
const setRenderThemes = (light: Theme, dark: Theme) => {
  renderThemes = { light, dark };
  if (poolsRequested.size === 0) return;
  void loadPoolModules().then((modules) => {
    for (const style of Object.keys(pools) as WorkerPoolStyle[]) {
      const pool = pools[style];
      if (pool) applyRenderOptions(style, pool, modules);
    }
  }).catch(reportFailure);
};

/**
 * Start both pools before a diff needs them. Call it when a surface that leads
 * to diffs opens, never at startup: the pools are three workers, each with its
 * own Shiki engine and grammars, which a session without diffs never uses.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const warmDiffWorkers = (): void => {
  ensurePool('unified');
  ensurePool('split');
};

export const DiffWorkerProvider: React.FC<DiffWorkerProviderProps> = ({ children }) => {
  const themeSystem = useOptionalThemeSystem();

  const fallbackLight = getDefaultTheme(false);
  const fallbackDark = getDefaultTheme(true);

  const lightThemeId = themeSystem?.lightThemeId ?? fallbackLight.metadata.id;
  const darkThemeId = themeSystem?.darkThemeId ?? fallbackDark.metadata.id;

  const lightTheme =
    themeSystem?.availableThemes.find((theme) => theme.metadata.id === lightThemeId) ??
    fallbackLight;
  const darkTheme =
    themeSystem?.availableThemes.find((theme) => theme.metadata.id === darkThemeId) ??
    fallbackDark;

  useEffect(() => {
    setRenderThemes(lightTheme, darkTheme);
  }, [darkTheme, lightTheme]);

  return <>{children}</>;
};

// eslint-disable-next-line react-refresh/only-export-components
export const useWorkerPool = (style: WorkerPoolStyle = 'unified'): WorkerPoolManager | undefined => {
  const pool = useSyncExternalStore(
    subscribeToPools,
    () => pools[style],
    () => undefined,
  );
  useEffect(() => {
    ensurePool(style);
  }, [style]);
  return pool;
};
