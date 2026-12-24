import React from "react";
import { useSnippetsStore } from "@/stores/useSnippetsStore";
import { usePromptTemplatesStore } from "@/stores/usePromptTemplatesStore";
import {
  PI_CUSTOM_PROVIDER_SELECTION,
  usePiProviderSelectionStore,
} from "@/lib/pi/provider-selection";
import {
  buildSettingsSearchResults,
  type SettingsSearchResult,
} from "@/lib/settings/search";
import type {
  SettingsPageSlug,
  SettingsRuntimeContext,
} from "@/lib/settings/metadata";
import { isIMECompositionEvent } from "@/lib/ime";
import { useConfigStore } from "@/stores/useConfigStore";
import { useProjectsStore } from "@/stores/useProjectsStore";
import { useUIStore } from "@/stores/useUIStore";
import { nextUniqueName } from "./settingsViewHelpers";

/** How long a setting may take to appear: its page may still be reading what it shows. */
const TARGET_WAIT_MS = 3_000;

/** Where to go when a setting does not show in the current state. */
const STAND_INS: Record<string, string> = {
  "remote-access.tailscale-port": "remote-access.tailscale",
};

/** Settings one project has, on that project's own page. The rest are beside the list of projects. */
const PROJECT_OWN = new Set(["projects.name", "projects.default-model", "projects.sandbox"]);

export function useSettingsSearch({
  runtimeCtx,
  visiblePageSlugs,
  openPage,
  isMobile,
  setMobileStage,
  containerRef,
  settingsSlug,
}: {
  runtimeCtx: SettingsRuntimeContext & {
    isDesktopLocalOrigin: boolean;
    isMac: boolean;
    isWindows: boolean;
    isLinux: boolean;
    isWindowsArm64: boolean;
  };
  visiblePageSlugs?: SettingsPageSlug[];
  openPage: (slug: SettingsPageSlug) => void;
  isMobile: boolean;
  setMobileStage: (stage: "nav" | "page-sidebar" | "page-content") => void;
  containerRef: React.RefObject<HTMLDivElement | null>;
  settingsSlug: SettingsPageSlug;
}) {
  const [settingsSearchQuery, setSettingsSearchQuery] = React.useState("");
  const [isMobileSettingsSearchOpen, setIsMobileSettingsSearchOpen] =
    React.useState(false);
  const mobileSettingsSearchInputRef = React.useRef<HTMLInputElement>(null);
  const [pendingSearchItemId, setPendingSearchItemId] = React.useState<
    string | null
  >(null);
  const [activeSearchResultIndex, setActiveSearchResultIndex] =
    React.useState(0);
  const searchResultRefs = React.useRef<(HTMLButtonElement | null)[]>([]);
  const activeSearchResultIndexRef = React.useRef(0);
  const keyboardSearchNavigationRef = React.useRef(false);

  const settingsSearchResults = React.useMemo(() => {
    return buildSettingsSearchResults({
      query: settingsSearchQuery,
      runtimeCtx,
      visiblePageSlugs,
    });
  }, [runtimeCtx, settingsSearchQuery, visiblePageSlugs]);

  const prepareSettingsSearchTarget = React.useCallback(
    (result: SettingsSearchResult): string => {
      if (result.id.startsWith("snippets.")) {
        const store = useSnippetsStore.getState();
        const name = nextUniqueName(
          "new-snippet",
          store.snippets.map((snippet) => snippet.name),
        );
        store.setSnippetDraft({ name, scope: "global" });
        store.setSelectedSnippet(null);
        return result.id === "snippets.create" ? "snippets.content" : result.id;
      }

      if (result.id.startsWith("prompt-templates.")) {
        const store = usePromptTemplatesStore.getState();
        const name = nextUniqueName(
          "new-prompt",
          store.prompts.map((prompt) => prompt.name),
        );
        store.setPromptDraft({ name, location: "global" });
        store.setSelectedPrompt(null);
        return result.id === "prompt-templates.create"
          ? "prompt-templates.content"
          : result.id;
      }

      if (result.page === "projects") {
        const { settingsProjectsSelectedId, setSettingsProjectsSelectedId } = useUIStore.getState();
        setSettingsProjectsSelectedId(PROJECT_OWN.has(result.id)
          ? settingsProjectsSelectedId ?? useProjectsStore.getState().activeProjectId
          : null);
      }

      if (result.page === "providers") {
        const { selectedProviderId, setSelectedProviderId } = usePiProviderSelectionStore.getState();
        const shown = selectedProviderId === PI_CUSTOM_PROVIDER_SELECTION ? null : selectedProviderId;
        setSelectedProviderId(
          result.id === "providers.connect" ? null
            : result.id === "providers.custom" ? PI_CUSTOM_PROVIDER_SELECTION
              : shown ?? useConfigStore.getState().providers[0]?.id ?? null,
        );
      }

      return result.id;
    },
    [],
  );

  const groupedSettingsSearchResults = React.useMemo(() => {
    const groups: Array<{
      page: SettingsPageSlug;
      pageTitle: string;
      results: SettingsSearchResult[];
    }> = [];
    const groupByPage = new Map<
      SettingsPageSlug,
      {
        page: SettingsPageSlug;
        pageTitle: string;
        results: SettingsSearchResult[];
      }
    >();
    for (const result of settingsSearchResults) {
      let group = groupByPage.get(result.page);
      if (!group) {
        group = { page: result.page, pageTitle: result.pageTitle, results: [] };
        groupByPage.set(result.page, group);
        groups.push(group);
      }
      group.results.push(result);
    }
    return groups;
  }, [settingsSearchResults]);

  React.useEffect(() => {
    setActiveSearchResultIndex(0);
    activeSearchResultIndexRef.current = 0;
    keyboardSearchNavigationRef.current = false;
  }, [settingsSearchQuery]);

  React.useEffect(() => {
    activeSearchResultIndexRef.current = activeSearchResultIndex;
  }, [activeSearchResultIndex]);

  React.useEffect(() => {
    searchResultRefs.current[activeSearchResultIndex]?.scrollIntoView({
      block: "nearest",
    });
  }, [activeSearchResultIndex]);

  React.useEffect(() => {
    if (activeSearchResultIndex >= settingsSearchResults.length) {
      setActiveSearchResultIndex(Math.max(0, settingsSearchResults.length - 1));
    }
    searchResultRefs.current.length = settingsSearchResults.length;
  }, [activeSearchResultIndex, settingsSearchResults.length]);

  const openSearchResult = React.useCallback(
    (result: SettingsSearchResult) => {
      const targetId = prepareSettingsSearchTarget(result);
      setPendingSearchItemId(targetId);
      openPage(result.page);
      if (isMobile) {
        setMobileStage("page-content");
      }
    },
    [isMobile, openPage, prepareSettingsSearchTarget, setMobileStage],
  );

  const handleSettingsSearchKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (isIMECompositionEvent(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (settingsSearchQuery.trim()) {
          setSettingsSearchQuery("");
          return;
        }
        if (isMobile && isMobileSettingsSearchOpen) {
          setIsMobileSettingsSearchOpen(false);
        }
        return;
      }

      if (!settingsSearchQuery.trim()) {
        return;
      }

      if (settingsSearchResults.length === 0) {
        return;
      }

      if (event.key === "ArrowDown") {
        event.preventDefault();
        keyboardSearchNavigationRef.current = true;
        setActiveSearchResultIndex(
          (current) => (current + 1) % settingsSearchResults.length,
        );
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        keyboardSearchNavigationRef.current = true;
        setActiveSearchResultIndex(
          (current) =>
            (current - 1 + settingsSearchResults.length) %
            settingsSearchResults.length,
        );
        return;
      }

      if (event.key === "Enter") {
        event.preventDefault();
        const safeIndex =
          ((activeSearchResultIndexRef.current % settingsSearchResults.length) +
            settingsSearchResults.length) %
          settingsSearchResults.length;
        const result =
          settingsSearchResults[safeIndex] ?? settingsSearchResults[0];
        if (result) {
          openSearchResult(result);
        }
      }
    },
    [
      isMobile,
      isMobileSettingsSearchOpen,
      openSearchResult,
      settingsSearchQuery,
      settingsSearchResults,
    ],
  );

  React.useEffect(() => {
    const container = containerRef.current;
    if (!pendingSearchItemId || !container) return;

    const find = (id: string | undefined) =>
      container.querySelector<HTMLElement>(`[data-settings-item="${id}"]`);
    const finish = (target: HTMLElement | null) => {
      setPendingSearchItemId(null);
      if (!target) return;
      // A target inside a collapsed SettingsDisclosure has no box until it opens.
      for (let details = target.closest('details'); details; details = details.parentElement?.closest('details') ?? null) {
        details.open = true;
      }
      target.scrollIntoView({ block: "center", behavior: "smooth" });
      target.setAttribute("data-settings-search-highlight", "true");
      window.setTimeout(() => {
        target.removeAttribute("data-settings-search-highlight");
      }, 1600);
    };
    const look = () => {
      const target = find(pendingSearchItemId);
      if (target) finish(target);
    };

    const frame = window.requestAnimationFrame(look);
    const observer = new MutationObserver(look);
    observer.observe(container, { childList: true, subtree: true });
    const giveUp = window.setTimeout(() => finish(find(STAND_INS[pendingSearchItemId])), TARGET_WAIT_MS);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      window.clearTimeout(giveUp);
    };
  }, [containerRef, pendingSearchItemId, settingsSlug]);

  return {
    settingsSearchQuery,
    setSettingsSearchQuery,
    isMobileSettingsSearchOpen,
    setIsMobileSettingsSearchOpen,
    mobileSettingsSearchInputRef,
    activeSearchResultIndex,
    setActiveSearchResultIndex,
    searchResultRefs,
    keyboardSearchNavigationRef,
    settingsSearchResults,
    groupedSettingsSearchResults,
    openSearchResult,
    handleSettingsSearchKeyDown,
  };
}
