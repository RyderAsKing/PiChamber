import { createConfiguredWebAPIs, getDesktopHostRestoreReady } from './runtimeConfig';
import { registerSW } from 'virtual:pwa-register';

import type { RuntimeAPIs } from '@pichamber/ui/lib/api/types';
import { resolveHostedSurface, type HostedSurface } from '@pichamber/ui/lib/runtimeSurface';
import { installStandaloneViewportInsets } from '@pichamber/ui/lib/standaloneViewportInsets';
import { claimTabStorage } from '@pichamber/ui/lib/tabStorage';
import '@pichamber/ui/index.css';
import '@pichamber/ui/styles/fonts';

declare global {
  interface Window {
    __PICHAMBER_RUNTIME_APIS__?: RuntimeAPIs;
    __PICHAMBER_SURFACE__?: HostedSurface;
  }
}

const hostedSurface: HostedSurface = resolveHostedSurface();
installStandaloneViewportInsets();

type PrerenderingDocument = Document & {
  prerendering?: boolean;
};

const canUseServiceWorker = (): boolean => {
  if (!('serviceWorker' in navigator)) return false;
  if (!window.isSecureContext) return false;
  if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return false;

  const documentState = document as PrerenderingDocument;
  if (documentState.prerendering || String(document.visibilityState) === 'prerender') {
    return false;
  }

  return true;
};

const runWhenDocumentCanRegisterServiceWorker = (task: () => void): void => {
  let completed = false;
  const run = () => {
    if (completed) return;
    if (canUseServiceWorker()) {
      completed = true;
      task();
    }
  };

  const afterLoad = () => {
    setTimeout(run, 0);
  };

  if (document.readyState === 'complete') {
    afterLoad();
  } else {
    window.addEventListener('load', afterLoad, { once: true });
  }

  const documentState = document as PrerenderingDocument;
  if (documentState.prerendering || String(document.visibilityState) === 'prerender') {
    document.addEventListener('visibilitychange', run, { once: true });
  }
};

const registerPwaServiceWorker = (): void => {
  runWhenDocumentCanRegisterServiceWorker(() => {
    try {
      registerSW({
        onRegisterError(error: unknown) {
          console.warn('[PWA] service worker registration skipped:', error);
        },
      });
    } catch (error) {
      console.warn('[PWA] service worker registration skipped:', error);
    }
  });
};

const unregisterDevelopmentServiceWorkers = (): void => {
  runWhenDocumentCanRegisterServiceWorker(() => {
    void navigator.serviceWorker.getRegistrations()
      .then((registrations) => Promise.all(registrations.map((registration) => registration.unregister())))
      .catch(() => {});
  });
};

const start = async (): Promise<void> => {
  window.__PICHAMBER_RUNTIME_APIS__ = createConfiguredWebAPIs();
  await claimTabStorage();

  if (hostedSurface === 'mobile') {
    const { renderMobileApp } = await import('@pichamber/ui/apps/renderMobileApp');
    renderMobileApp();
    return;
  }

  // Hold the render until the desktop app has picked its server.
  await getDesktopHostRestoreReady();
  await import('@pichamber/ui/main');
};

void start();

if (import.meta.hot) {
  import.meta.hot.on('pichamber:theme-updated', (theme: unknown) => {
    window.dispatchEvent(new CustomEvent('pichamber:theme-hmr', { detail: theme }));
  });
}

if (import.meta.env.PROD) {
  registerPwaServiceWorker();
} else {
  unregisterDevelopmentServiceWorkers();
}
