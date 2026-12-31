import { createConfiguredWebAPIs } from './runtimeConfig';
import type { RuntimeAPIs } from '@pichamber/ui/lib/api/types';
import { vscodeEditor } from '@pichamber/ui/apps/vscodeHost';
import '@pichamber/ui/index.css';
import '@pichamber/ui/styles/fonts';

declare global {
  interface Window {
    __PICHAMBER_RUNTIME_APIS__?: RuntimeAPIs;
  }
}

// The extension sets this before the page's own scripts run.
const view = window.__PICHAMBER_VSCODE__;
if (!view) throw new Error('This page is for the PiChamber extension of VS Code');

const apis: RuntimeAPIs = { ...createConfiguredWebAPIs(), editor: vscodeEditor };
window.__PICHAMBER_RUNTIME_APIS__ = apis;

void import('@pichamber/ui/apps/renderVSCodeApp').then(({ renderVSCodeApp }) => renderVSCodeApp(apis, view));
