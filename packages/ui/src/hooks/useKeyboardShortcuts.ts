import React from 'react';

import { getPiSessionStore } from '@/apps/pi-session-store';
import { hasBlockingChatOverlay } from '@/components/chat/chatContainerNavigation';
import { focusChatInput } from '@/components/chat/composer/editor/dom';
import { selectRailPanels, showingRailPanel } from '@/components/extensions/railPanels';
import { openDraftMiniChat } from '@/components/session/openMiniChat';
import { toast } from '@/components/ui';
import { useThemeSystem } from '@/contexts/useThemeSystem';
import { getEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useCurrentSessionActivity } from '@/hooks/useSessionActivity';
import { addSelectionToChat } from '@/lib/addSelectionToChat';
import { canUseElectronDesktopIPC } from '@/lib/desktop';
import { cycleDraftFolder, cycleSessionFolder } from '@/lib/folderCycle';
import {
  commitRecentSessionWalk,
  handleRecentSessionKeyUp,
  recordSessionVisit,
  shouldYieldRecentSessionKey,
  stepRecentSession,
} from '@/lib/sessionMru';
import { triggerPromptText } from '@/lib/pi/command-triggers';
import {
  eventMatchesShortcut,
  eventMatchesShortcutPrefix,
  getEffectiveShortcutCombo,
  getEffectiveShortcutPrefix,
} from '@/lib/shortcuts';
import { getContextRailItems, toGitHubRailScopeState } from '@/lib/surfaces/registry';
import { isTerminalEventTarget } from '@/lib/terminalFocus';
import { useConfigStore } from '@/stores/useConfigStore';
import { useGitHubScopeStore } from '@/stores/useGitHubScopeStore';
import { normalizeContextPanelDirectoryKey, useUIStore } from '@/stores/useUIStore';
import * as sessionActions from '@/sync/session-actions';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { hasOpenDropdown } from './keyboard-shortcut-dom';

const ESCAPE_AGAIN_MS = 3000;
const THEME_MODES = ['light', 'dark', 'system'] as const;

const DROPDOWN_SELECTOR = [
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="select-content"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="option"]',
].join(',');

const isInside = (target: EventTarget | null, selector: string): boolean =>
  target instanceof Element && target.closest(selector) !== null;

const toggleTerminal = (): boolean => {
  const directory = getEffectiveDirectory();
  if (useUIStore.getState().isMobile || !directory) return false;
  useUIStore.getState().openContextSurface(directory, 'terminal');
  return true;
};

/** Opens or closes the panel at a place on the rail, counted as its number badges count. */
const switchRailPanel = (position: number): boolean => {
  const ui = useUIStore.getState();
  const directory = normalizeContextPanelDirectoryKey(getEffectiveDirectory() ?? '');
  if (ui.isMobile || !directory) return false;
  const panel = ui.contextPanelByDirectory[directory];
  const { currentSessionId } = useSessionUIStore.getState();
  const session = currentSessionId ? getPiSessionStore().getState().reducer.bySession.get(currentSessionId) : undefined;
  const { rail, overflow } = selectRailPanels(session, ui.contextRailOrder, ui.contextRailHidden, showingRailPanel(panel));
  const item = getContextRailItems({
    railOrder: ui.contextRailOrder,
    tabs: panel?.tabs ?? [],
    githubScope: toGitHubRailScopeState(useGitHubScopeStore.getState().entriesByDirectory[directory]),
    hasExtensionContent: Boolean(session?.extensionWidgets.size) || overflow.length > 0,
    panels: rail,
  })[position - 1];
  if (item?.kind === 'panel') ui.openContextRailPanel(directory, item.panel.railId, item.panel.label);
  else if (item) ui.openContextSurface(directory, item.surface.mode);
  return item !== undefined;
};

const cycleFavoriteModel = (step: 1 | -1): boolean => {
  const { favoriteModels, addRecentModel } = useUIStore.getState();
  if (hasBlockingChatOverlay() || favoriteModels.length === 0) return false;
  const { currentProviderId, currentModelId, selectModel } = useConfigStore.getState();
  const index = favoriteModels.findIndex((model) => model.providerID === currentProviderId && model.modelID === currentModelId);
  // With another model selected, forward starts at the first favorite and backward at the last.
  const from = index === -1 && step === -1 ? 0 : index;
  const next = favoriteModels[(from + step + favoriteModels.length) % favoriteModels.length];
  selectModel(next.providerID, next.modelID);
  addRecentModel(next.providerID, next.modelID);
  return true;
};

/**
 * What each shortcut does, in the order they are matched. One that returns
 * false did nothing, and the key keeps its normal meaning.
 */
const ACTIONS: ReadonlyArray<readonly [actionId: string, run: (event: KeyboardEvent) => boolean | void]> = [
  ['open_command_palette', () => useUIStore.getState().toggleCommandPalette()],
  ['open_timeline_dialog', () => useUIStore.getState().setTimelineDialogOpen(true)],
  ['open_help', () => useUIStore.getState().toggleHelpDialog()],
  ['new_mini_chat', () => openDraftMiniChat()],
  ['new_chat', () => useSessionUIStore.getState().openNewSessionDraft()],
  ['open_settings', () => {
    const ui = useUIStore.getState();
    ui.setSettingsDialogOpen(!ui.isSettingsDialogOpen);
  }],
  ['add_selection_to_chat', () => void addSelectionToChat()],
  ['toggle_sidebar', () => useUIStore.getState().toggleSidebar()],
  ['focus_input', () => void focusChatInput()],
  ['recent_session_next', (event) => (
    shouldYieldRecentSessionKey(event)
      ? false
      : stepRecentSession(1, getEffectiveShortcutCombo('recent_session_next', useUIStore.getState().shortcutOverrides))
  )],
  ['recent_session_previous', (event) => (
    shouldYieldRecentSessionKey(event)
      ? false
      : stepRecentSession(-1, getEffectiveShortcutCombo('recent_session_previous', useUIStore.getState().shortcutOverrides))
  )],
  ['cycle_session_folder', () => cycleSessionFolder()],
  ['cycle_draft_folder', () => cycleDraftFolder()],
  ['open_right_sidebar', () => {
    const directory = getEffectiveDirectory();
    return !useUIStore.getState().isMobile && directory !== undefined && useUIStore.getState().showContextPanel(directory);
  }],
  ['toggle_terminal', toggleTerminal],
  ['open_model_selector', (event) => {
    if (event.repeat || hasBlockingChatOverlay()) return false;
    const ui = useUIStore.getState();
    ui.setModelSelectorOpen(!ui.isModelSelectorOpen);
  }],
  ['cycle_thinking_variant', () => {
    const config = useConfigStore.getState();
    if (hasBlockingChatOverlay() || config.getCurrentModelVariants().length === 0) return false;
    config.cycleCurrentVariant();
  }],
  ['cycle_favorite_model_forward', () => cycleFavoriteModel(1)],
  ['cycle_favorite_model_backward', () => cycleFavoriteModel(-1)],
];

const isAction = (event: KeyboardEvent, actionId: string): boolean =>
  eventMatchesShortcut(event, getEffectiveShortcutCombo(actionId, useUIStore.getState().shortcutOverrides));

/** The user's own command shortcuts come last, so none can shadow a built-in one. */
const runCommandTrigger = (event: KeyboardEvent): void => {
  if (isInside(event.target, DROPDOWN_SELECTOR)) return;
  const trigger = useUIStore.getState().commandTriggers.find(({ combo }) => combo && eventMatchesShortcut(event, combo));
  if (!trigger) return;
  event.preventDefault();
  event.stopPropagation();
  const { currentSessionId } = useSessionUIStore.getState();
  if (currentSessionId) void getPiSessionStore().prompt(currentSessionId, triggerPromptText(trigger), 'prompt').catch(() => {});
};

const hasRunningShellCommand = (sessionId: string): boolean => Boolean(getPiSessionStore().getState().reducer.bySession
  .get(sessionId)?.bashExecutions?.some((execution) => execution.phase === 'running'));

export const useKeyboardShortcuts = () => {
  const { themeMode, setThemeMode } = useThemeSystem();
  const { phase } = useCurrentSessionActivity();
  const latest = React.useRef({ themeMode, setThemeMode, phase });
  latest.current = { themeMode, setThemeMode, phase };

  React.useEffect(() => {
    /** Keys that are down: a rail prefix can include a plain key. */
    const heldKeys = new Set<string>();
    let escapeTimer: ReturnType<typeof setTimeout> | undefined;

    recordSessionVisit(useSessionUIStore.getState().currentSessionId);
    let lastTrackedSessionId = useSessionUIStore.getState().currentSessionId;
    const unsubscribeMru = useSessionUIStore.subscribe((state) => {
      if (state.currentSessionId === lastTrackedSessionId) return;
      lastTrackedSessionId = state.currentSessionId;
      recordSessionVisit(state.currentSessionId);
    });

    const forgetEscape = () => {
      clearTimeout(escapeTimer);
      escapeTimer = undefined;
      useSessionUIStore.getState().clearAbortPrompt();
    };

    /** Escape closes Settings, or stops the open session's work when pressed twice. */
    const handleEscape = (event: KeyboardEvent) => {
      const ui = useUIStore.getState();
      const wasPressed = escapeTimer !== undefined;
      if (isInside(event.target, '[role="dialog"]') || isTerminalEventTarget(event.target)
        || isInside(event.target, DROPDOWN_SELECTOR) || hasOpenDropdown()) return forgetEscape();
      if (ui.isSettingsDialogOpen) {
        event.preventDefault();
        ui.setSettingsDialogOpen(false);
        return forgetEscape();
      }
      // In the side panel Escape cancels what has the focus, then closes the panel.
      if (isInside(event.target, '[data-context-panel]')) return forgetEscape();
      const { currentSessionId, armAbortPrompt } = useSessionUIStore.getState();
      // A running shell command (`!cmd`) is stopped before the agent turn, as
      // in the Pi CLI; it can run while the session is otherwise idle.
      const inShell = currentSessionId !== null && hasRunningShellCommand(currentSessionId);
      if (!currentSessionId || hasBlockingChatOverlay() || document.querySelector('[data-settings-view="true"]')
        || (latest.current.phase === 'idle' && !inShell)) return forgetEscape();

      event.preventDefault();
      if (!wasPressed) {
        armAbortPrompt();
        escapeTimer = setTimeout(forgetEscape, ESCAPE_AGAIN_MS);
        return;
      }
      forgetEscape();
      if (inShell) {
        void sessionActions.abortShellCommand(currentSessionId).catch(() => toast.error('Failed to stop the shell command'));
      } else {
        sessionActions.abortCurrentOperation(currentSessionId);
      }
    };

    const cycleTheme = () => {
      const { themeMode: mode, setThemeMode: setMode } = latest.current;
      const focused = document.activeElement;
      setMode(THEME_MODES[(THEME_MODES.indexOf(mode) + 1) % THEME_MODES.length]);
      requestAnimationFrame(() => {
        if (focused instanceof HTMLElement && focused.isConnected) focused.focus({ preventScroll: true });
      });
    };

    const handleCapture = (event: KeyboardEvent) => {
      heldKeys.add(event.key.toLowerCase());
      if (event.key === 'Escape') handleEscape(event);
      else if (isTerminalEventTarget(event.target) && isAction(event, 'toggle_terminal') && toggleTerminal()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || isTerminalEventTarget(event.target)) return;
      const action = ACTIONS.find(([id]) => isAction(event, id) && (id !== 'new_mini_chat' || canUseElectronDesktopIPC()));
      if (action) {
        if (action[1](event) !== false) event.preventDefault();
      } else if (isAction(event, 'cycle_theme')) {
        event.preventDefault();
        cycleTheme();
      } else if (/^\d$/.test(event.key) && !event.repeat && eventMatchesShortcutPrefix(
        event, getEffectiveShortcutPrefix('switch_context_surface', useUIStore.getState().shortcutOverrides), heldKeys,
      )) {
        if (switchRailPanel(Number(event.key) || 10)) event.preventDefault();
      } else {
        runCommandTrigger(event);
      }
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      heldKeys.delete(event.key.toLowerCase());
      handleRecentSessionKeyUp(event);
    };
    const handleBlur = () => {
      heldKeys.clear();
      commitRecentSessionWalk();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') commitRecentSessionWalk();
    };

    window.addEventListener('keydown', handleCapture, true);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('blur', handleBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      forgetEscape();
      commitRecentSessionWalk();
      unsubscribeMru();
      window.removeEventListener('keydown', handleCapture, true);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('blur', handleBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);
};

const MINI_CHAT_ACTIONS = ACTIONS.filter(([id]) => [
  'focus_input', 'new_mini_chat', 'new_chat', 'open_model_selector',
  'cycle_thinking_variant', 'cycle_favorite_model_forward', 'cycle_favorite_model_backward',
].includes(id));

/** The shortcuts of a Mini Chat window, which has only a conversation. */
export const useMiniChatKeyboardShortcuts = () => {
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const action = MINI_CHAT_ACTIONS.find(([id]) => isAction(event, id));
      if (action && action[1](event) !== false) event.preventDefault();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);
};
