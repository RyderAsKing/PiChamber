import { toast } from '@/components/ui';
import { useTerminalStore } from '@/stores/useTerminalStore';
import { useUIStore } from '@/stores/useUIStore';
import type { CreateTerminalOptions, TerminalAPI } from './api/types';
import { findDevServer } from './detectDevServer';
import { normalizePath } from './pathNormalization';
import type { ProjectAction } from './pichamberConfig';
import { openExternalUrl } from './url';

/**
 * Project actions run in a terminal tab of their own. A run lasts until its
 * command finishes, it is stopped, its shell ends, or its tab goes. It lives
 * here and not in the button that started it, so its address opens once however
 * often the button is drawn.
 */

export const AUTO_DISCOVER: ProjectAction = { id: '__pichamber_auto_discover_preview__', name: 'Auto-discover', command: '', icon: 'scan-2', autoOpenUrl: true };

const PREVIEW_WAIT_MS = 15_000;
const STOP_WAIT_MS = 1_000;
/** A shell shows its prompt for a moment between the lines of a longer command. */
const PROMPT_WAIT_MS = 300;
/** A shell that does not tell of its prompt may take this long to start, and looks idle meanwhile. */
const SHELL_START_MS = 10_000;

const starting = new Set<string>();
/** The tab each action last ran in, for its next run. */
const tabs = new Map<string, string>();
/** Lets go of what a live run holds. */
const cleanups = new Map<string, () => void>();

export const actionRunKey = (directory: string, actionId: string): string => `${normalizePath(directory) ?? ''}::${actionId}`;

const endRun = (key: string): void => {
  const cleanup = cleanups.get(key);
  cleanups.delete(key);
  cleanup?.();
  useTerminalStore.getState().removeProjectActionRun(key);
};

const tabOf = (directory: string, tabId: string | undefined) =>
  useTerminalStore.getState().getDirectoryState(directory)?.tabs.find(({ id }) => id === tabId);

const revealTerminal = (directory: string, tabId: string): void => {
  useTerminalStore.getState().setActiveTab(directory, tabId);
  useUIStore.getState().openContextPanelTab(directory, { mode: 'terminal' });
};

const parseUrl = (value: string): URL | null => {
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`);
    return url.hostname ? url : null;
  } catch {
    return null;
  }
};

const ESC = String.fromCharCode(27);
const ANSI_SEQUENCE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]'];

/** The address a server most likely answers at: one with a port, on this machine, with the shortest path. */
const findPrintedUrl = (output: string): string | null => {
  const printed = (output.replace(ANSI_SEQUENCE, '').match(/https?:\/\/[^\s<>'"`]+/gi) ?? []).map((url) => url.replace(/[),.;]+$/, ''));
  const extraLength = ({ hostname, pathname, search, hash }: URL) =>
    (LOCAL_HOSTS.includes(hostname) ? 0 : 10_000) + pathname.length + search.length + hash.length;
  const [server] = printed.flatMap((url) => parseUrl(url) ?? []).filter(({ port }) => port).sort((a, b) => extraLength(a) - extraLength(b));
  return server?.origin ?? printed[0] ?? null;
};

/** Finds the address in output that arrives in pieces: only lines that are complete are read. */
const createUrlFinder = () => {
  let rest = '';
  return (output: string): string | null => {
    const lines = `${rest}${output}`.split(/[\r\n]+/);
    rest = (lines.pop() ?? '').slice(-4096);
    return findPrintedUrl(lines.join('\n'));
  };
};

/** Bracketed paste going on or off, or the mark the server has some shells print. */
const PROMPT_SIGNAL = new RegExp(`${ESC}\\[\\?2004([hl])|${ESC}\\]7373;prompt`, 'g');
const LONGEST_SIGNAL = 13;

/**
 * Follows a shell through output that arrives in pieces. Bash, zsh and fish
 * turn bracketed paste on at their prompt, and off for each line they run.
 * PowerShell and cmd print a mark with each prompt (`terminal/shells.js`). It is
 * counted, because on Windows it can overtake the text around it. The rest say
 * nothing.
 */
const createPromptFinder = (isReused: boolean, lineCount: number) => {
  let rest = '';
  let hasRun = false;
  let marks = 0;
  /** The mark of the prompt after the last line. A new shell first shows one before any. */
  let lastMark = isReused ? lineCount : lineCount + 1;
  let isFirst = true;
  const finder = {
    hasSignals: false,
    /** `isWhole` when the output is all there is so far, and not what came after the last. Null when it says nothing. */
    read: (output: string, isWhole: boolean): 'running' | 'prompt' | 'marked prompt' | null => {
      if (isWhole) marks = 0;
      const text = isWhole ? output : `${rest}${output}`;
      let end = 0;
      let isMark = false;
      let isOn = false;
      for (const signal of text.matchAll(PROMPT_SIGNAL)) {
        end = signal.index + signal[0].length;
        isMark = !signal[1];
        isOn = signal[1] === 'h';
        if (isMark) marks += 1;
        else if (!isOn) hasRun = true;
      }
      rest = text.slice(Math.max(end, text.length - LONGEST_SIGNAL));
      finder.hasSignals ||= end > 0;
      const isFromBefore = isFirst && isReused && isWhole;
      isFirst = false;
      if (isFromBefore) {
        // The shell's output up to this command, which follows it.
        lastMark = marks + lineCount;
        hasRun = false;
        return null;
      }
      if (!end) return null;
      if (isMark) return marks >= lastMark ? 'marked prompt' : 'running';
      return isOn && hasRun ? 'prompt' : 'running';
    },
  };
  return finder;
};

type StartOptions = {
  /** The project's actions, of which Auto-discover picks a development server. */
  actions: ProjectAction[];
  directory: string;
  terminal: TerminalAPI;
  shell: Omit<CreateTerminalOptions, 'cwd' | 'sessionId'>;
};

const start = async (key: string, chosen: ProjectAction, { actions, directory, terminal, shell }: StartOptions): Promise<void> => {
  const store = useTerminalStore.getState();
  const ui = useUIStore.getState();
  const isDiscovered = chosen.id === AUTO_DISCOVER.id;
  const found = isDiscovered ? await findDevServer(directory, actions) : null;
  if (isDiscovered && !found) {
    throw new Error('No dev server command found. Configure a project action or add a "dev" script to package.json.');
  }
  const { command, openUrl } = found ?? chosen;
  const customUrl = chosen.autoOpenUrl ? openUrl?.trim() : '';
  const previewUrl = customUrl ? parseUrl(customUrl)?.href ?? null : null;

  store.ensureDirectory(directory);
  const tabId = tabOf(directory, tabs.get(key))?.id ?? store.createTab(directory);
  tabs.set(key, tabId);
  store.setTabLabel(directory, tabId, `Action: ${chosen.name}`);
  store.setTabIconKey(directory, tabId, chosen.icon ?? 'play');
  store.setActiveTab(directory, tabId);
  if (!customUrl && !isDiscovered) revealTerminal(directory, tabId);

  store.setConnecting(directory, tabId, true);
  const tab = tabOf(directory, tabId);
  let sessionId = tab?.lifecycle === 'running' ? tab.terminalSessionId : null;
  const isReused = Boolean(sessionId);
  if (!sessionId) {
    try {
      ({ sessionId } = await terminal.createSession({ cwd: directory, sessionId: tabId, ...shell }));
    } catch (error) {
      store.setConnecting(directory, tabId, false);
      throw error;
    }
    store.setTabSessionId(directory, tabId, sessionId);
  }

  let findUrl: ((output: string) => string | null) | null = null;
  const openFoundUrl = (url: string) => {
    findUrl = null;
    if (isDiscovered) {
      clearTimeout(previewTimer);
      store.setTabPreviewUrl(directory, tabId, url, { locked: false });
      store.updateProjectActionRunStatus(key, 'running');
      ui.openContextPreview(directory, url);
    } else {
      void openExternalUrl(url);
      toast.success('Opened URL from action output');
    }
  };

  const isWaiting = isDiscovered && !customUrl;
  const previewTimer = isWaiting ? setTimeout(() => {
    store.updateProjectActionRunStatus(key, 'running');
    revealTerminal(directory, tabId);
  }, PREVIEW_WAIT_MS) : undefined;

  const typed = command.trim().replace(/\r\n?/g, '\n').replace(/(?![\t\n])\p{Cc}/gu, '');
  const prompt = createPromptFinder(isReused, typed.split('\n').length);
  let sentAt = 0;
  let hasBeenBusy = false;
  let lastLine = '';
  let promptTimer: ReturnType<typeof setTimeout> | undefined;
  /** Asks the server whether the shell is done, unless it prints more first. */
  const checkPrompt = (wait: number, isDone: (atPrompt: boolean | null) => boolean) => {
    const timer = setTimeout(async () => {
      const atPrompt = await terminal.isAtPrompt(sessionId).catch(() => undefined);
      if (atPrompt === undefined || promptTimer !== timer || !isDone(atPrompt)) return;
      const hasNoAddress = useTerminalStore.getState().projectActionRuns[key]?.status === 'waiting-for-preview';
      endRun(key);
      if (hasNoAddress) revealTerminal(directory, tabId);
    }, wait);
    promptTimer = timer;
  };
  /** For a shell that does not tell of its prompt: it is done when it is in front again after a command was. */
  const isQuietShellDone = (atPrompt: boolean | null): boolean => {
    if (prompt.hasSignals || atPrompt === null) return false;
    hasBeenBusy ||= !atPrompt;
    if (!atPrompt || hasBeenBusy || isReused) return atPrompt;
    // The command was too short to be seen, or the shell has not begun.
    const startLeft = sentAt + SHELL_START_MS - Date.now();
    if (startLeft > 0) checkPrompt(startLeft, isQuietShellDone);
    return startLeft <= 0;
  };
  /** Ends the run once the shell is back at its prompt. */
  const followPrompt = (output: string, isWhole = false) => {
    const found = prompt.read(output, isWhole);
    if (!sentAt || (!found && prompt.hasSignals)) return;
    clearTimeout(promptTimer);
    promptTimer = undefined;
    if (found) {
      // Other programs turn bracketed paste on too, so there the server must agree. A mark is the shell's own.
      if (found !== 'running') checkPrompt(PROMPT_WAIT_MS, (atPrompt) => atPrompt ?? found === 'marked prompt');
      return;
    }
    lastLine = `${lastLine}${output}`.split(/[\r\n]+/).pop()!.slice(-4096);
    // A prompt leaves the line it is on unfinished, unlike most output.
    if (!hasBeenBusy || lastLine.replace(ANSI_SEQUENCE, '').trim()) checkPrompt(PROMPT_WAIT_MS, isQuietShellDone);
  };

  const connection = terminal.connect(sessionId, {
    onEvent: ({ type, data, sequence, replayData }) => {
      if (type === 'snapshot') {
        store.replaceBuffer(directory, tabId, data ?? '', sequence ?? 0);
        store.setConnecting(directory, tabId, false);
        followPrompt(data ?? '', true);
      } else if (type === 'data' && data) {
        store.appendToBuffer(directory, tabId, data, sequence, replayData);
        const url = findUrl?.(data);
        if (url) openFoundUrl(url);
        followPrompt(data);
      } else if (type === 'exit') {
        store.setTabLifecycle(directory, tabId, 'exited');
        endRun(key);
      }
    },
    onError: (_error, fatal) => {
      store.setConnecting(directory, tabId, false);
      if (fatal) store.setTabSessionId(directory, tabId, null);
    },
  });
  store.setProjectActionRun({ key, directory, actionId: chosen.id, tabId, sessionId, status: isWaiting ? 'waiting-for-preview' : 'running' });
  const stopWatching = useTerminalStore.subscribe(({ projectActionRuns }) => {
    if (!projectActionRuns[key] || tabOf(directory, tabId)?.terminalSessionId !== sessionId) endRun(key);
  });
  cleanups.set(key, () => {
    clearTimeout(previewTimer);
    clearTimeout(promptTimer);
    promptTimer = undefined;
    stopWatching();
    connection.close();
  });

  store.setTabPreviewUrl(directory, tabId, previewUrl, { locked: Boolean(customUrl) });
  // Read from here on, so an address from the tab's last run is not opened again.
  if (chosen.autoOpenUrl && !customUrl) findUrl = createUrlFinder();
  sentAt = Date.now();
  await terminal.sendInput(sessionId, `${typed}\r`);

  if (previewUrl) {
    ui.openContextPreview(directory, previewUrl);
    toast.success('Opened action URL');
  } else if (customUrl) {
    toast.error('Invalid custom URL format');
  }
};

/** Throws when the action could not be started. One that already runs is left alone. */
export const startProjectAction = async (action: ProjectAction, options: StartOptions): Promise<void> => {
  const key = actionRunKey(options.directory, action.id);
  if (starting.has(key) || useTerminalStore.getState().projectActionRuns[key]) return;
  starting.add(key);
  try {
    await start(key, action, options);
  } catch (error) {
    endRun(key);
    throw error;
  } finally {
    starting.delete(key);
  }
};

/** Interrupts the run, and ends its shell when that does not. */
export const stopProjectAction = async (key: string, terminal: TerminalAPI): Promise<void> => {
  const store = useTerminalStore.getState();
  const run = store.projectActionRuns[key];
  if (!run || run.status === 'stopping') return;
  store.updateProjectActionRunStatus(key, 'stopping');

  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      stopWatching();
      resolve();
    };
    const timer = setTimeout(finish, STOP_WAIT_MS);
    const stopWatching = useTerminalStore.subscribe(({ projectActionRuns }) => {
      if (projectActionRuns[key]?.sessionId !== run.sessionId) finish();
    });
    terminal.sendInput(run.sessionId, '\x03').catch(() => undefined);
  });

  if (useTerminalStore.getState().projectActionRuns[key]?.sessionId !== run.sessionId) return;
  await terminal.forceKill({ sessionId: run.sessionId }).catch(() => undefined);
  if (tabOf(run.directory, run.tabId)?.terminalSessionId === run.sessionId) store.setTabSessionId(run.directory, run.tabId, null);
  endRun(key);
};
