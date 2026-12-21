import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';

const load = () => import('./MarkdownRendererImpl');

export const LazyMarkdownRenderer = lazyWithChunkRecovery(() => load().then((m) => ({ default: m.MarkdownRenderer })));
export const LazySimpleMarkdownRenderer = lazyWithChunkRecovery(() => load().then((m) => ({ default: m.SimpleMarkdownRenderer })));

export const preloadMarkdownRenderer = async (): Promise<void> => {
  await Promise.all([LazyMarkdownRenderer.preload(), LazySimpleMarkdownRenderer.preload()]);
};
