import React from 'react';
import { useThemeSystem } from '@/contexts/useThemeSystem';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import type { TerminalStreamEvent } from '@/lib/api/types';
import { errorMessage } from '@/lib/errorMessage';
import { getTerminalTransportGeneration, subscribeTerminalTransportGeneration } from '@/lib/terminalApi';
import { terminalAppearance } from '@/lib/terminalTheme';
import { useTerminalStore, type TerminalTab } from '@/stores/useTerminalStore';
import { useUIStore } from '@/stores/useUIStore';
import { createPreviewScanner } from './terminalPreviewScanner';

/** What is wrong with a tab's shell. Nothing typed is sent while it reconnects. */
type Trouble = { message?: string; isLost?: boolean; isReconnecting?: boolean };

const NO_TABS: TerminalTab[] = [];

const tabOf = (directory: string, tabId: string) =>
  useTerminalStore.getState().getDirectoryState(directory)?.tabs.find(({ id }) => id === tabId);

/** A project action's tab: its shell belongs to the action, and is not started again by itself. */
const isActionTab = (tab: TerminalTab | undefined): boolean => Boolean(tab?.label.startsWith('Action:'));

/**
 * The shells of a folder's terminal tabs. The shown tab gets one when it has
 * none. Every tab stays connected while another is shown, so that its screen
 * keeps up. `isOpen` is false until the terminal is first looked at.
 */
export const useShells = ({ directory, isOpen, onReady }: { directory: string | null; isOpen: boolean; onReady: () => void }) => {
  const { terminal } = useRuntimeAPIs();
  const { currentTheme } = useThemeSystem();
  const appearance = React.useMemo(() => terminalAppearance(currentTheme), [currentTheme]);
  const state = useTerminalStore((store) => (directory ? store.sessions.get(directory) : undefined));
  const tabs = state?.tabs ?? NO_TABS;
  const activeTab = tabs.find(({ id }) => id === state?.activeTabId);
  const generation = React.useSyncExternalStore(subscribeTerminalTransportGeneration, getTerminalTransportGeneration);

  const [troubles, setTroubles] = React.useState<Record<string, Trouble | undefined>>({});
  const [isRestarting, setIsRestarting] = React.useState(false);
  const report = React.useCallback((tabId: string, trouble?: Trouble) => {
    setTroubles((all) => (all[tabId] === trouble ? all : { ...all, [tabId]: trouble }));
  }, []);

  const size = React.useRef({ cols: 80, rows: 24 });
  const starting = React.useRef(new Set<string>());
  /** Tabs whose shell could not start: they wait for a Restart, or for the terminal to be opened again. */
  const failed = React.useRef(new Set<string>());
  const connections = React.useRef(new Map<string, { generation: number; close: () => void }>());
  const latest = React.useRef({ activeTabId: state?.activeTabId, appearance, onReady });
  latest.current = { activeTabId: state?.activeTabId, appearance, onReady };

  const shellOptions = React.useCallback((cwd: string) => {
    const { terminalLoginShells, terminalShell } = useUIStore.getState();
    return { cwd, shell: terminalShell, loginShell: terminalLoginShells.includes(terminalShell), ...size.current, ...latest.current.appearance };
  }, []);

  const start = React.useCallback(async (cwd: string, tabId: string) => {
    if (starting.current.has(tabId)) return;
    starting.current.add(tabId);
    failed.current.delete(tabId);
    const store = useTerminalStore.getState();
    report(tabId);
    store.setConnecting(cwd, tabId, true);
    try {
      const options = shellOptions(cwd);
      const { sessionId } = await terminal.createSession({ ...options, sessionId: tabId });
      if (!tabOf(cwd, tabId)) {
        // Closed while its shell was starting.
        await terminal.close(sessionId).catch(() => undefined);
        return;
      }
      store.setTabSessionId(cwd, tabId, sessionId);
      const { cols, rows } = size.current;
      if (cols !== options.cols || rows !== options.rows) void terminal.resize({ sessionId, cols, rows }).catch(() => undefined);
    } catch (error) {
      if (tabOf(cwd, tabId)?.terminalSessionId) return;
      failed.current.add(tabId);
      store.setConnecting(cwd, tabId, false);
      report(tabId, { message: errorMessage(error, 'Failed to start terminal session'), isLost: true });
    } finally {
      starting.current.delete(tabId);
    }
  }, [report, shellOptions, terminal]);

  React.useEffect(() => {
    if (!isOpen || !directory) return;
    if (!state) {
      useTerminalStore.getState().ensureDirectory(directory);
      return;
    }
    if (!activeTab || activeTab.terminalSessionId || activeTab.lifecycle === 'exited' || failed.current.has(activeTab.id)) return;
    const hasOutput = useTerminalStore.getState().getBuffer(directory, activeTab.id).byteLength > 0;
    if (!isActionTab(activeTab) || !hasOutput) void start(directory, activeTab.id);
  }, [activeTab, directory, isOpen, start, state]);

  const connect = React.useCallback((cwd: string, tabId: string, sessionId: string) => {
    const store = useTerminalStore.getState();
    let isClosed = false;
    const isCurrent = () => !isClosed && tabOf(cwd, tabId)?.terminalSessionId === sessionId;
    const findPreview = createPreviewScanner((url) => {
      const tab = tabOf(cwd, tabId);
      if (isCurrent() && !tab?.previewUrlLocked) store.setTabPreviewUrl(cwd, tabId, url, { locked: false });
    });
    const receive = (event: TerminalStreamEvent) => {
      if (event.type === 'reconnecting') {
        report(tabId, { isReconnecting: true });
      } else if (event.type === 'snapshot') {
        report(tabId);
        store.setConnecting(cwd, tabId, false);
        store.replaceBuffer(cwd, tabId, event.data ?? '', event.sequence ?? 0);
        findPreview(event.data ?? '');
        if (event.status === 'exited') store.setTabLifecycle(cwd, tabId, 'exited');
        if (latest.current.activeTabId === tabId) latest.current.onReady();
      } else if (event.type === 'data' && event.data) {
        store.appendToBuffer(cwd, tabId, event.data, event.sequence, event.replayData);
        findPreview(event.data);
      } else if (event.type === 'exit') {
        const code = typeof event.exitCode === 'number' ? ` with code ${event.exitCode}` : '';
        const signal = typeof event.signal === 'number' ? ` (signal ${event.signal})` : '';
        store.appendToBuffer(cwd, tabId, `\r\n[Process exited${code}${signal}]\r\n`);
        store.setTabLifecycle(cwd, tabId, 'exited');
        report(tabId, isActionTab(tabOf(cwd, tabId)) ? undefined : { message: 'Terminal session ended' });
      }
    };
    const connection = terminal.connect(sessionId, {
      onEvent: (event) => { if (isCurrent()) receive(event); },
      onError: (error, isFatal) => {
        if (!isFatal || !isCurrent()) return;
        const isForgotten = error.code === 'SESSION_NOT_FOUND' && !isActionTab(tabOf(cwd, tabId));
        report(tabId, isForgotten ? undefined : { message: `Connection failed: ${error.message}`, isLost: true });
        store.setTabSessionId(cwd, tabId, null);
        // A server that restarted no longer knows the shell: an idle tab gets a new one.
        if (isForgotten) store.setTabLifecycle(cwd, tabId, 'idle');
      },
    });
    return () => {
      isClosed = true;
      connection.close();
    };
  }, [report, terminal]);

  // Every tab's shell is listened to, over the transport in use now.
  React.useEffect(() => {
    if (!isOpen || !directory) return;
    const open = connections.current;
    const wanted = new Set(tabs.map(({ terminalSessionId }) => terminalSessionId));
    for (const [sessionId, connection] of open) {
      if (wanted.has(sessionId) && connection.generation === generation) continue;
      connection.close();
      open.delete(sessionId);
      const tab = tabs.find(({ terminalSessionId }) => terminalSessionId === sessionId);
      if (!tab) continue;
      // Set first: connecting may answer at once.
      report(tab.id, { isReconnecting: true });
      void terminal.resize({ sessionId, ...size.current }).catch(() => undefined);
    }
    for (const { id, terminalSessionId } of tabs) {
      if (terminalSessionId && !open.has(terminalSessionId)) {
        open.set(terminalSessionId, { generation, close: connect(directory, id, terminalSessionId) });
      }
    }
  }, [connect, directory, generation, isOpen, report, tabs, terminal]);
  React.useEffect(() => {
    const open = connections.current;
    return () => {
      for (const { close } of open.values()) close();
      open.clear();
    };
  }, []);

  const sessionId = activeTab?.terminalSessionId ?? null;
  React.useEffect(() => {
    if (sessionId) void terminal.updateAppearance(sessionId, appearance).catch(() => undefined);
  }, [appearance, sessionId, terminal]);

  const restart = async () => {
    if (!directory || !activeTab || isRestarting) return;
    const { id: tabId } = activeTab;
    if (!sessionId) {
      await start(directory, tabId);
      return;
    }
    setIsRestarting(true);
    try {
      const restarted = await terminal.restartSession(sessionId, shellOptions(directory));
      report(tabId);
      if (tabOf(directory, tabId)?.terminalSessionId === sessionId) {
        useTerminalStore.getState().setTabSessionId(directory, tabId, restarted.sessionId);
      }
    } catch (error) {
      report(tabId, { message: errorMessage(error, 'Failed to restart terminal') });
    } finally {
      setIsRestarting(false);
    }
  };

  const trouble = activeTab ? troubles[activeTab.id] : undefined;
  return {
    tabs,
    activeTab,
    trouble,
    isRestarting,
    canType: Boolean(sessionId) && !activeTab?.isConnecting && !isRestarting && !trouble?.isReconnecting,
    restart,
    addTab: () => {
      if (!directory) return;
      const store = useTerminalStore.getState();
      store.setActiveTab(directory, store.createTab(directory));
    },
    selectTab: (tabId: string) => { if (directory) useTerminalStore.getState().setActiveTab(directory, tabId); },
    closeTab: async (tab: TerminalTab) => {
      if (!directory) return;
      try {
        if (tab.terminalSessionId) await terminal.close(tab.terminalSessionId);
        useTerminalStore.getState().closeTab(directory, tab.id);
      } catch (error) {
        report(tab.id, { message: errorMessage(error, 'Failed to close the terminal') });
      }
    },
    send: (data: string) => {
      if (!data || !sessionId || !activeTab || trouble?.isReconnecting) return;
      terminal.sendInput(sessionId, data)
        .catch((error) => report(activeTab.id, { message: errorMessage(error, 'Failed to send input') }));
    },
    resize: React.useCallback((resized: string | null, cols: number, rows: number) => {
      size.current = { cols, rows };
      if (resized) void terminal.resize({ sessionId: resized, cols, rows }).catch(() => undefined);
    }, [terminal]),
  };
};
