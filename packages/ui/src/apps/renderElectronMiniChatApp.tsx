import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/styles/fonts';
import '@/index.css';
import '@/lib/debug';
import { SessionAuthGate } from '@/components/auth/SessionAuthGate';
import { ThemeSystemProvider } from '@/contexts/ThemeSystemContext';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import type { RuntimeAPIs } from '@/lib/api/types';
import { ElectronMiniChatApp } from './ElectronMiniChatApp';
import { loadPreferences } from './loadPreferences';

export function renderElectronMiniChatApp(apis?: RuntimeAPIs) {
  const resolved = apis ?? getRegisteredRuntimeAPIs();
  if (!resolved) {
    throw new Error('Runtime APIs not registered');
  }
  void loadPreferences();

  const rootElement = document.getElementById('root');
  if (!rootElement) {
    throw new Error('Root element not found');
  }

  createRoot(rootElement).render(
    <StrictMode>
      <ThemeSystemProvider>
        <SessionAuthGate>
          <ElectronMiniChatApp apis={resolved} />
        </SessionAuthGate>
      </ThemeSystemProvider>
    </StrictMode>,
  );
}
