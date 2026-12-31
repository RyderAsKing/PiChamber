import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@/styles/fonts';
import '@/index.css';
import type { RuntimeAPIs } from '@/lib/api/types';
import { loadSharedSettingsDocument } from '@/lib/persistence';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useUIStore } from '@/stores/useUIStore';
import { loadPreferences } from './loadPreferences';
import { VSCodeApp } from './VSCodeApp';
import type { VSCodeView } from './vscodeHost';

export const renderVSCodeApp = async (apis: RuntimeAPIs, view: VSCodeView): Promise<void> => {
  // VS Code gives every webview its own scroll bars, links and code, which would show through PiChamber's.
  document.getElementById('_defaultStyles')?.remove();
  // First, because the settings name the folder used last, and the workspace's comes before it.
  await loadPreferences();
  // Adding saves the whole list of projects, so it needs the server's list first.
  if (await loadSharedSettingsDocument()) useProjectsStore.getState().addProject(view.directory);
  useDirectoryStore.getState().setDirectory(view.directory);
  if (view.settingsPage) useUIStore.getState().setSettingsPage(view.settingsPage);

  createRoot(document.getElementById('root')!).render(<StrictMode><VSCodeApp apis={apis} view={view} /></StrictMode>);
};
