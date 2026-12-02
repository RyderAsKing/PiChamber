/* eslint-disable */
import React from 'react';
import { isTerminalEventTarget } from '@/lib/terminalFocus';
import { useSessionUIStore } from '@/sync/session-ui-store';
import * as sessionActions from '@/sync/session-actions';
import { normalizeContextPanelDirectoryKey, useUIStore } from '@/stores/useUIStore';
import { useThemeSystem } from '@/contexts/useThemeSystem';
import { useCurrentSessionActivity } from '@/hooks/useSessionActivity';
import { useConfigStore } from '@/stores/useConfigStore';
import { canUseElectronDesktopIPC, invokeDesktop } from '@/lib/desktop';
import {
  eventMatchesShortcut,
  eventMatchesShortcutPrefix,
  getEffectiveShortcutCombo,
  getEffectiveShortcutPrefix,
  normalizeCombo,
} from '@/lib/shortcuts';
import { getContextRailItems } from '@/lib/surfaces/registry';
import { selectRailPanels, showingRailPanel } from '@/components/extensions/railPanels';
import { useGitHubScopeStore } from '@/stores/useGitHubScopeStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { toast } from '@/components/ui';
import { cycleComposerThinking } from '@/lib/pi/apply-composer-thinking';
import { addSelectionToChat } from '@/lib/addSelectionToChat';
import { cycleDraftFolder, cycleSessionFolder } from '@/lib/folderCycle';
import { hasOpenDropdown } from './keyboard-shortcut-dom';
import { getPiSessionStore } from '@/apps/pi-session-store';
import { triggerPromptText } from '@/lib/pi/command-triggers';
import { focusChatInput } from '@/components/chat/composer/editor/dom';
import type { CommandTrigger } from '@/lib/pi/command-triggers';
import type { ShortcutCombo } from '@/lib/shortcuts';

export const shouldHandleModelSelectorShortcut = (
  event: KeyboardEvent,
  shortcut: ShortcutCombo,
): boolean => !event.repeat && eventMatchesShortcut(event, shortcut);

/** Run a command trigger through the normal authenticated prompt path. */
const fireCommandTrigger = (trigger: CommandTrigger): void => {
  const sessionId = useSessionUIStore.getState().currentSessionId;
  if (!sessionId) return;
  void getPiSessionStore().prompt(sessionId, triggerPromptText(trigger), 'prompt').catch(() => {});
};

export const useKeyboardShortcuts = () => {
  const openNewSessionDraft = useSessionUIStore((s) => s.openNewSessionDraft);
  const armAbortPrompt = useSessionUIStore((s) => s.armAbortPrompt);
  const clearAbortPrompt = useSessionUIStore((s) => s.clearAbortPrompt);
  const currentSessionId = useSessionUIStore((s) => s.currentSessionId);
  const abortCurrentOperation = sessionActions.abortCurrentOperation;
  const toggleCommandPalette = useUIStore((s) => s.toggleCommandPalette);
  const toggleHelpDialog = useUIStore((s) => s.toggleHelpDialog);
  const toggleSidebar = useUIStore((s) => s.toggleSidebar);
  const currentShortcutDirectory = useDirectoryStore((s) => s.currentDirectory);
  const effectiveDirectory = useEffectiveDirectory();

  // The terminal lives in the context panel; this mirrors the rail behavior.
  const toggleTerminalSurface = React.useCallback(() => {
    if (!currentShortcutDirectory) return;
    useUIStore.getState().openContextSurface(normalizeContextPanelDirectoryKey(currentShortcutDirectory), 'terminal');
  }, [currentShortcutDirectory]);
  const isMobile = useUIStore((s) => s.isMobile);
  const setSessionSwitcherOpen = useUIStore((s) => s.setSessionSwitcherOpen);
  const setActiveMainTab = useUIStore((s) => s.setActiveMainTab);
  const setSettingsDialogOpen = useUIStore((s) => s.setSettingsDialogOpen);
  const setModelSelectorOpen = useUIStore((s) => s.setModelSelectorOpen);
  const setTimelineDialogOpen = useUIStore((s) => s.setTimelineDialogOpen);
  const setPromptNavigatorPanelOpen = useUIStore((s) => s.setPromptNavigatorPanelOpen);
  const shortcutOverrides = useUIStore((s) => s.shortcutOverrides);
  const currentDirectory = useDirectoryStore((s) => s.currentDirectory);
  const activeProject = useProjectsStore((s) => s.getActiveProject());
  const { themeMode, setThemeMode } = useThemeSystem();
  const { phase: sessionPhase } = useCurrentSessionActivity();
  const abortPrimedUntilRef = React.useRef<number | null>(null);
  const abortPrimedTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const themeModeRef = React.useRef(themeMode);
  // Currently held physical keys (lowercased), used to match chord prefixes
  // whose primary key must be held while the activating key is pressed.
  const heldKeysRef = React.useRef<Set<string>>(new Set());

  React.useEffect(() => {
    themeModeRef.current = themeMode;
  }, [themeMode]);

  const resetAbortPriming = React.useCallback(() => {
    if (abortPrimedTimeoutRef.current) {
      clearTimeout(abortPrimedTimeoutRef.current);
      abortPrimedTimeoutRef.current = null;
    }
    abortPrimedUntilRef.current = null;
    clearAbortPrompt();
  }, [clearAbortPrompt]);

  React.useEffect(() => {
    const combo = (actionId: string) => getEffectiveShortcutCombo(actionId, shortcutOverrides);
    const switchSurfacePrefix = getEffectiveShortcutPrefix('switch_context_surface', shortcutOverrides);
    const dropdownTargetSelector = [
      '[data-slot="dropdown-menu-content"]',
      '[data-slot="select-content"]',
      '[role="combobox"]',
      '[role="listbox"]',
      '[role="menu"]',
      '[role="menuitem"]',
      '[role="option"]',
      '[data-radix-popper-content-wrapper]',
    ].join(',');

    const isDropdownEventTarget = (target: EventTarget | null) => {
      return target instanceof Element && Boolean(target.closest(dropdownTargetSelector));
    };

    const handleTerminalShortcutCapture = (e: KeyboardEvent) => {
      if (!isTerminalEventTarget(e.target)) {
        return;
      }

      if (eventMatchesShortcut(e, combo('toggle_terminal'))) {
        const { isMobile } = useUIStore.getState();
        if (isMobile) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        toggleTerminalSurface();
        return;
      }
    };

    const handleEscapeKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;

      const target = e.target as Element | null;
      const isInsideDialog = Boolean(target?.closest('[role="dialog"]'));
      const isSettingsMounted = Boolean(document.querySelector('[data-settings-view="true"]'));
      const isInsideTerminal = isTerminalEventTarget(target);
      const hasDropdownInteraction = isDropdownEventTarget(target) || hasOpenDropdown();

      const {
        isSettingsDialogOpen,
        isCommandPaletteOpen,
        isHelpDialogOpen,
        isSessionSwitcherOpen,
        isImagePreviewOpen,
        activeMainTab,
        isPromptNavigatorPanelOpen,
      } = useUIStore.getState();

      if (isInsideDialog || isInsideTerminal || hasDropdownInteraction) {
        resetAbortPriming();
        return;
      }

      if (isPromptNavigatorPanelOpen) {
        e.preventDefault();
        setPromptNavigatorPanelOpen(false);
        resetAbortPriming();
        return;
      }

      if (isSettingsDialogOpen) {
        e.preventDefault();
        setSettingsDialogOpen(false);
        resetAbortPriming();
        return;
      }

      if (isSettingsMounted) {
        resetAbortPriming();
        return;
      }

      const hasOverlay = isCommandPaletteOpen || isHelpDialogOpen || isSessionSwitcherOpen || isImagePreviewOpen;
      const isChatActive = activeMainTab === 'chat';

      if (hasOverlay || !isChatActive) {
        resetAbortPriming();
        return;
      }

      const sessionId = currentSessionId;
      // A running shell command (`!cmd`) is stopped before the agent turn,
      // as in the Pi CLI; it can run while the session is otherwise idle.
      const bashRunning = Boolean(sessionId && getPiSessionStore().getState().reducer.bySession
        .get(sessionId)?.bashExecutions?.some((execution) => execution.phase === 'running'));
      if ((sessionPhase === 'idle' && !bashRunning) || !sessionId) {
        resetAbortPriming();
        return;
      }

      const now = Date.now();
      const primedUntil = abortPrimedUntilRef.current;

      if (primedUntil && now < primedUntil) {
        e.preventDefault();
        resetAbortPriming();
        if (bashRunning) {
          void sessionActions.abortShellCommand(sessionId).catch(() => {
            toast.error('Failed to stop the shell command');
          });
        } else {
          void abortCurrentOperation(sessionId);
        }
        return;
      }

      e.preventDefault();
      const expiresAt = armAbortPrompt(3000) ?? now + 3000;
      abortPrimedUntilRef.current = expiresAt;

      if (abortPrimedTimeoutRef.current) {
        clearTimeout(abortPrimedTimeoutRef.current);
      }

      const delay = Math.max(expiresAt - now, 0);
      abortPrimedTimeoutRef.current = setTimeout(() => {
        if (abortPrimedUntilRef.current && Date.now() >= abortPrimedUntilRef.current) {
          resetAbortPriming();
        }
      }, delay || 0);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || isTerminalEventTarget(e.target)) {
        return;
      }

      const isChatInputTarget = (target: EventTarget | null) => {
        return target instanceof Element && Boolean(target.closest('[data-chat-input="true"]'));
      };

      if (eventMatchesShortcut(e, combo('open_command_palette'))) {
        e.preventDefault();
        toggleCommandPalette();
        return;
      }

      if (eventMatchesShortcut(e, combo('open_timeline_dialog'))) {
        e.preventDefault();
        setTimelineDialogOpen(true);
        return;
      }

      if (eventMatchesShortcut(e, combo('open_help'))) {
        e.preventDefault();
        toggleHelpDialog();
        return;
      }

      if (canUseElectronDesktopIPC() && eventMatchesShortcut(e, combo('new_mini_chat'))) {
        e.preventDefault();
        void invokeDesktop('desktop_open_draft_mini_chat_window', {
          directory: currentDirectory || activeProject?.path || '',
          projectId: activeProject?.id ?? null,
        }).catch((error) => {
          console.warn('[keyboard-shortcuts] failed to open draft mini chat window', error);
        });
        return;
      }

      const matchedNewSessionShortcut = eventMatchesShortcut(e, combo('new_chat'));

      if (matchedNewSessionShortcut) {
        e.preventDefault();

        setActiveMainTab('chat');
        setSessionSwitcherOpen(false);
        openNewSessionDraft();
        return;
      }

      if (eventMatchesShortcut(e, combo('cycle_theme'))) {
        e.preventDefault();
        const modes: Array<'light' | 'dark' | 'system'> = ['light', 'dark', 'system'];
        const activeElement = document.activeElement as HTMLElement | null;
        const currentIndex = modes.indexOf(themeModeRef.current);
        const nextIndex = (currentIndex + 1) % modes.length;
        setThemeMode(modes[nextIndex]);
        requestAnimationFrame(() => {
          if (typeof document === 'undefined' || typeof window === 'undefined') {
            return;
          }
          if (!document.hasFocus()) {
            window.focus();
          }
          if (activeElement && document.contains(activeElement)) {
            activeElement.focus({ preventScroll: true });
          }
        });
        return;
      }

      if (eventMatchesShortcut(e, combo('open_settings'))) {
        e.preventDefault();
        const { isSettingsDialogOpen } = useUIStore.getState();
        setSettingsDialogOpen(!isSettingsDialogOpen);
        return;
      }

      if (eventMatchesShortcut(e, combo('add_selection_to_chat'))) {
        e.preventDefault();
        addSelectionToChat();
        return;
      }

      if (eventMatchesShortcut(e, combo('toggle_sidebar'))) {
        e.preventDefault();
        const { isMobile, isSessionSwitcherOpen } = useUIStore.getState();
        if (isMobile) {
          setSessionSwitcherOpen(!isSessionSwitcherOpen);
        } else {
          toggleSidebar();
        }
        return;
      }

      if (eventMatchesShortcut(e, combo('focus_input'))) {
        e.preventDefault();
        focusChatInput();
        return;
      }

      if (eventMatchesShortcut(e, combo('cycle_session_folder'))) {
        if (!cycleSessionFolder()) {
          return;
        }
        e.preventDefault();
        return;
      }

      if (eventMatchesShortcut(e, combo('cycle_draft_folder'))) {
        if (!cycleDraftFolder()) {
          return;
        }
        e.preventDefault();
        return;
      }


      // Single right-sidebar shortcut: open the context panel.
      if (eventMatchesShortcut(e, combo('open_right_sidebar'))) {
        const state = useUIStore.getState();
        if (state.isMobile || !currentDirectory) {
          return;
        }
        e.preventDefault();
        const directory = normalizeContextPanelDirectoryKey(currentDirectory);
        const panelState = state.contextPanelByDirectory[directory];
        if (panelState?.isOpen) {
          return;
        }
        if (panelState?.activeTabId) {
          state.setActiveContextPanelTab(directory, panelState.activeTabId);
        } else {
          state.openContextSurface(directory, 'git');
        }
        return;
      }

      if (eventMatchesShortcut(e, combo('toggle_terminal'))) {
        const { isMobile } = useUIStore.getState();
        if (isMobile) {
          return;
        }
        e.preventDefault();
        toggleTerminalSurface();
        return;
      }

      // Configured prefix + digit (default: Cmd/Ctrl + 1..9, with 0 for the
      // 10th surface): open/close the matching context panel rail surface. The
      // digit maps to the currently visible rail order, matching the number
      // badges shown while holding the modifier. `e.repeat` guard keeps
      // holding a digit from toggling.
      const switchSurfaceDigit = e.key.length === 1 && e.key >= '0' && e.key <= '9'
        ? (e.key === '0' ? 10 : Number(e.key))
        : null;
      if (switchSurfaceDigit !== null
        && !e.repeat
        && eventMatchesShortcutPrefix(e, switchSurfacePrefix, heldKeysRef.current)) {
        const state = useUIStore.getState();
        if (state.isMobile || !effectiveDirectory) {
          return;
        }
        const directory = normalizeContextPanelDirectoryKey(effectiveDirectory);
        const panelState = state.contextPanelByDirectory[directory];
        // Mirror the rail's github-repo visibility so shortcut digits map to
        // the same surfaces the rail renders (loading hides, failure shows).
        let githubScope: { isLoading: boolean; hasResult: boolean; hasGitHubRepo: boolean; hasError: boolean } | undefined;
        const scopeEntry = useGitHubScopeStore.getState().entriesByDirectory[directory] ?? null;
        if (scopeEntry) {
          const repos = scopeEntry.scope?.repositories ?? [];
          githubScope = {
            isLoading: scopeEntry.isLoading,
            hasResult: Boolean(scopeEntry.scope || scopeEntry.error),
            hasGitHubRepo: repos.some((candidate) => Boolean(candidate.host && candidate.owner && candidate.repo && !candidate.disabledReason)),
            hasError: Boolean(scopeEntry.error && !scopeEntry.scope),
          };
        }
        // And its session-driven surfaces (extension widgets, sub-agent calls).
        const railSession = currentSessionId
          ? getPiSessionStore().getState().reducer.bySession.get(currentSessionId)
          : undefined;
        const railTabs = panelState?.tabs ?? [];
        const railPanels = selectRailPanels(railSession, state.contextRailOrder, state.contextRailHidden, showingRailPanel(panelState));
        const railItems = getContextRailItems({
          railOrder: state.contextRailOrder,
          screenWidth: window.innerWidth,
          tabs: railTabs,
          githubScope,
          hasExtensionContent: Boolean(railSession?.extensionWidgets.size) || railPanels.overflow.length > 0,
          panels: railPanels.rail,
        });
        const target = railItems[switchSurfaceDigit - 1];
        if (!target) {
          return;
        }
        e.preventDefault();
        if (target.kind === 'panel') {
          state.openContextRailPanel(directory, target.panel.railId, target.panel.label);
        } else {
          state.openContextSurface(directory, target.surface.mode);
        }
        return;
      }

      // Cmd/Ctrl+Shift+M: Open model selector (same conditions as double-ESC: chat tab, no overlays)
      if (shouldHandleModelSelectorShortcut(e, combo('open_model_selector'))) {
        const {
          isSettingsDialogOpen,
          isCommandPaletteOpen,
          isHelpDialogOpen,
          isSessionSwitcherOpen,
          activeMainTab,
          isModelSelectorOpen,
        } = useUIStore.getState();

        // Skip if settings open
        if (isSettingsDialogOpen) {
          return;
        }

        // Skip if any overlay open or not on chat tab
        const hasOverlay = isCommandPaletteOpen || isHelpDialogOpen || isSessionSwitcherOpen;
        const isChatActive = activeMainTab === 'chat';

        if (hasOverlay || !isChatActive) {
          return;
        }

        e.preventDefault();
        setModelSelectorOpen(!isModelSelectorOpen);
        return;
      }

      // Cmd/Ctrl+Shift+T: Cycle thinking (same gating as Shift+M)
      if (eventMatchesShortcut(e, combo('cycle_thinking_variant'))) {
        const {
          isSettingsDialogOpen,
          isCommandPaletteOpen,
          isHelpDialogOpen,
          isSessionSwitcherOpen,
          activeMainTab,
        } = useUIStore.getState();

        if (isSettingsDialogOpen) {
          return;
        }

        const hasOverlay = isCommandPaletteOpen || isHelpDialogOpen || isSessionSwitcherOpen;
        const isChatActive = activeMainTab === 'chat';

        if (hasOverlay || !isChatActive) {
          return;
        }

        const configState = useConfigStore.getState();
        const variants = configState.getCurrentModelVariants();
        if (variants.length === 0) {
          return;
        }

        e.preventDefault();
        void cycleComposerThinking(1).catch(() => {
          toast.error("Couldn't update thinking");
        });

        return;
      }

      // Ctrl+] / Ctrl+[: Cycle through starred models (same gating as Shift+M)
      if (
        eventMatchesShortcut(e, combo('cycle_favorite_model_forward')) ||
        eventMatchesShortcut(e, combo('cycle_favorite_model_backward'))
      ) {
        const {
          isSettingsDialogOpen,
          isCommandPaletteOpen,
          isHelpDialogOpen,
          isSessionSwitcherOpen,
          activeMainTab,
          favoriteModels,
          addRecentModel,
        } = useUIStore.getState();

        if (isSettingsDialogOpen) {
          return;
        }

        const hasOverlay = isCommandPaletteOpen || isHelpDialogOpen || isSessionSwitcherOpen;
        const isChatActive = activeMainTab === 'chat';

        if (hasOverlay || !isChatActive || favoriteModels.length === 0) {
          return;
        }

        e.preventDefault();

        const { currentProviderId, currentModelId, setProvider, setModel } = useConfigStore.getState();
        const len = favoriteModels.length;
        const currentIdx = favoriteModels.findIndex(
          (f) => f.providerID === currentProviderId && f.modelID === currentModelId,
        );
        const delta = eventMatchesShortcut(e, combo('cycle_favorite_model_forward')) ? 1 : -1;
        const next = favoriteModels[(currentIdx + delta + len) % len];

        setProvider(next.providerID);
        setModel(next.modelID);
        addRecentModel(next.providerID, next.modelID);
        return;
      }

      // User-authored command triggers match last so they can never shadow a
      // built-in action bound to the same key.
      const commandTriggers = useUIStore.getState().commandTriggers;
      if (commandTriggers.length > 0 && !isDropdownEventTarget(e.target)) {
        for (const candidate of commandTriggers) {
          if (!candidate.combo || !eventMatchesShortcut(e, candidate.combo)) continue;
          e.preventDefault();
          e.stopPropagation();
          fireCommandTrigger(candidate);
          return;
        }
      }
    };

    // Track held physical keys so chord prefixes (e.g. a configured
    // `mod+p`) can require their primary key to stay held. Capture phase runs
    // before handleKeyDown, so the set is current when chord matching runs.
    const handleKeyHoldDown = (e: KeyboardEvent) => {
      heldKeysRef.current.add(e.key.toLowerCase());
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      heldKeysRef.current.delete(e.key.toLowerCase());
    };
    const handleWindowBlur = () => {
      heldKeysRef.current.clear();
    };

    window.addEventListener('keydown', handleKeyHoldDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('keydown', handleTerminalShortcutCapture, true);
    window.addEventListener('keydown', handleEscapeKeyDownCapture, true);
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('keydown', handleKeyHoldDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('keydown', handleTerminalShortcutCapture, true);
      window.removeEventListener('keydown', handleEscapeKeyDownCapture, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    openNewSessionDraft,
    abortCurrentOperation,
    toggleCommandPalette,
    toggleHelpDialog,
    toggleSidebar,
    toggleTerminalSurface,
    isMobile,
    setSessionSwitcherOpen,
    setActiveMainTab,
    setSettingsDialogOpen,
    setModelSelectorOpen,
    setTimelineDialogOpen,
    setPromptNavigatorPanelOpen,
    setThemeMode,
    sessionPhase,
    armAbortPrompt,
    resetAbortPriming,
    currentSessionId,
    currentDirectory,
    effectiveDirectory,
    activeProject?.id,
    activeProject?.path,
    shortcutOverrides,
  ]);

  React.useEffect(() => {
    return () => {
      resetAbortPriming();
    };
  }, [resetAbortPriming]);
};
