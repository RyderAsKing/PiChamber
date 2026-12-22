import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/styles/fonts';
import '@/index.css';
import '@/lib/debug';
import { DiffWorkerProvider } from '@/contexts/DiffWorkerProvider';
import { ThemeSystemProvider } from '@/contexts/ThemeSystemContext';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import type { RuntimeAPIs } from '@/lib/api/types';
import { getDeviceInfo } from '@/lib/device';
import { isCapacitorApp } from '@/lib/platform';
import { markAppBootReady } from './appBootReady';
import { installMobileWidgetSnapshotBridge } from './mobileWidgetSnapshot';
import { preloadMarkdownRenderer } from '@/components/chat/markdownRendererLoader';
import { SessionAuthGate } from '@/components/auth/SessionAuthGate';
import { loadPreferences } from './loadPreferences';
import { MobileApp } from './MobileApp';
import { restoreColdLaunchCredential } from './mobileConnections';

export function renderMobileApp(apis?: RuntimeAPIs) {
  // First of all: performance tuning, sync paging and device info ask whether
  // this is the mobile app, and an iPad in landscape does not look like it.
  window.__PICHAMBER_SURFACE__ = 'mobile';
  const isNative = isCapacitorApp();
  void preloadMarkdownRenderer();
  // The native app reads its token from secure storage. Settings asked for
  // before that would go out without it. The splash waits for the settings, so
  // that the first thing shown has its final size.
  void loadPreferences(isNative ? restoreColdLaunchCredential : undefined).finally(markAppBootReady);
  installMobileWidgetSnapshotBridge();
  // Puts the device classes on <html>, which decide text sizes, before the
  // first paint; later they would shift the layout.
  getDeviceInfo();

  const rootElement = document.getElementById('root');
  if (!rootElement) throw new Error('Root element not found');
  const registered = apis ?? getRegisteredRuntimeAPIs();
  if (!registered) throw new Error('Runtime APIs not registered');

  // Web notifications do not show in the native app, which has only its own alerts.
  const app = (
    <MobileApp apis={isNative ? { ...registered, notifications: { notify: async () => false } } : registered} />
  );
  createRoot(rootElement).render(
    <StrictMode>
      <ThemeSystemProvider>
        <DiffWorkerProvider>
          {/* The native app asks for a server's password when it connects. */}
          {isNative ? app : <SessionAuthGate>{app}</SessionAuthGate>}
        </DiffWorkerProvider>
      </ThemeSystemProvider>
    </StrictMode>,
  );
}
