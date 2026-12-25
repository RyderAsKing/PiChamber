// Quitting: confirmation while something is shared with other devices, one
// bounded stop of the in-process server, then exit.

import { app, BrowserWindow, dialog } from 'electron';
import log from 'electron-log/main.js';

import { isMac, state } from './desktop-context.mjs';
import { stopBackgroundActivity } from './desktop-preferences.mjs';
import { stopServerForQuit } from './local-server.mjs';
import { persistWindowState, showWindow } from './window-utils.mjs';

const stopBackgroundServices = () => {
  if (state.backgroundShutdownComplete) return;
  state.backgroundShutdownComplete = true;
  stopBackgroundActivity();
  if (!state.installingUpdate) void stopServerForQuit();
};

const prepareForQuit = () => {
  state.quitRequested = true;
  state.quitConfirmed = true;
  state.installingUpdate = false;
  state.tray?.destroy();
  state.tray = null;
  persistWindowState(state.mainWindow, { immediate: true });
  stopBackgroundServices();
};

/** Relaunch this version. Updates restart through desktop-updates.mjs. */
export const relaunch = () => {
  prepareForQuit();
  app.relaunch();
  app.exit(0);
};

const performConfirmedQuit = () => {
  if (state.quitInProgress) return;
  state.quitInProgress = true;
  prepareForQuit();
  // Quit stays responsive: the stop is bounded and never rejects.
  void stopServerForQuit().finally(() => app.exit(0));
};

/** What quitting would interrupt for other devices. */
const quitRisks = async () => {
  try {
    const status = await state.serverHandle?.getQuitRiskStatus();
    return [
      status?.tunnel?.active && 'an active tunnel',
      status?.tailscale?.available && 'an active Tailscale mapping',
    ].filter(Boolean);
  } catch (error) {
    log.warn('[electron] failed to read what quitting would interrupt:', error);
    return [];
  }
};

export const requestQuitWithConfirmation = async () => {
  const risks = await quitRisks();
  if (risks.length === 0) {
    performConfirmedQuit();
    return;
  }
  if (state.quitConfirmationPending) return;
  state.quitConfirmationPending = true;

  const windows = BrowserWindow.getAllWindows();
  if (!windows.some((window) => window.isVisible())) showWindow(windows[0]);
  try {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'Quit PiChamber?',
      message: 'Quit PiChamber?',
      detail: `PiChamber detected ${risks.join(', ')}. Quitting now will stop the PiChamber server and may interrupt pending work.`,
      buttons: ['Quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (response === 0) performConfirmedQuit();
    // Staying: closing the window hides it again, as before.
    else state.quitRequested = false;
  } catch (error) {
    state.quitRequested = false;
    log.warn('[electron] quit confirmation dialog failed:', error);
  } finally {
    state.quitConfirmationPending = false;
  }
};

app.on('window-all-closed', () => {
  if (isMac || state.linuxUpdateInProgress) return;
  if (state.installingUpdate) app.quit();
  else performConfirmedQuit();
});

app.on('before-quit', (event) => {
  state.quitRequested = true;
  if (state.linuxUpdateInProgress) {
    event.preventDefault();
  } else if (state.installingUpdate) {
    // The update installer owns the shutdown.
  } else if (isMac && !state.quitConfirmed) {
    event.preventDefault();
    void requestQuitWithConfirmation();
  } else if (!state.backgroundShutdownComplete) {
    event.preventDefault();
    performConfirmedQuit();
  }
});

// Hard-stop signals (`Ctrl+C` on `electron:dev`, an external kill, terminal
// close) bypass the app-quit flow, which would skip the server cleanup.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    // A second signal while quitting exits immediately instead of stacking
    // another bounded wait.
    if (state.quitInProgress) {
      app.exit(0);
      return;
    }
    state.quitInProgress = true;
    stopBackgroundServices();
    void stopServerForQuit().finally(() => app.exit(0));
  });
}
