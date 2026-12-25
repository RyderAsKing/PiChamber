import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';

export const LazyMarkdownRenderer = lazyWithChunkRecovery(
  () => import('./MarkdownRendererImpl').then((m) => ({ default: m.MarkdownRenderer })),
);

export const preloadMarkdownRenderer = async (): Promise<void> => {
  await LazyMarkdownRenderer.preload();
};
