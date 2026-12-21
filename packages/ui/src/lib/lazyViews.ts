import { preloadMarkdownRenderer } from '@/components/chat/markdownRendererLoader';
import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import { preloadWhenIdle } from '@/lib/idlePreload';

// The views every layout opens on demand. One lazy component per view, so a
// preload covers each place that shows it (main layout, context panel, mobile
// drawer) and none of them suspends on first open.
export const GitView = lazyWithChunkRecovery(() => import('@/components/views/GitView').then((m) => ({ default: m.GitView })));
export const DiffView = lazyWithChunkRecovery(() => import('@/components/views/DiffView').then((m) => ({ default: m.DiffView })));
export const FilesView = lazyWithChunkRecovery(() => import('@/components/views/FilesView').then((m) => ({ default: m.FilesView })));
export const DiagramView = lazyWithChunkRecovery(() => import('@/components/views/DiagramView').then((m) => ({ default: m.DiagramView })));
export const SettingsView = lazyWithChunkRecovery(() => import('@/components/views/SettingsView').then((m) => ({ default: m.SettingsView })));
export const SettingsWindow = lazyWithChunkRecovery(() => import('@/components/views/SettingsWindow').then((m) => ({ default: m.SettingsWindow })));
export const PullRequestsSurface = lazyWithChunkRecovery(() => import('@/components/views/github/PullRequestsSurface').then((m) => ({ default: m.PullRequestsSurface })));
export const IssuesSurface = lazyWithChunkRecovery(() => import('@/components/views/github/IssuesSurface').then((m) => ({ default: m.IssuesSurface })));

/**
 * Load what the desktop layout opens on demand while the app is idle: the
 * renderer every message needs first, then the views, likeliest first.
 */
export const preloadDesktopViews = (): (() => void) => {
  const cancelMarkdown = preloadWhenIdle([preloadMarkdownRenderer], 0);
  const cancelViews = preloadWhenIdle([
    GitView.preload,
    SettingsView.preload,
    SettingsWindow.preload,
    FilesView.preload,
    DiffView.preload,
  ]);
  return () => {
    cancelMarkdown();
    cancelViews();
  };
};
