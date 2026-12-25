/* eslint-disable @typescript-eslint/no-explicit-any */
import { useSessionUIStore, getRememberedSessionDirectory } from '@/sync/session-ui-store';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { getPiSessionStore } from '@/apps/pi-session-store';
import { piClient } from '@/lib/pi/client';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { checkIsGitRepository as checkIsGitRepositoryHttp } from '@/lib/gitApiHttp';
import { streamDebugEnabled } from '@/stores/utils/streamDebug';
import { copyTextToClipboard as copyPlainTextToClipboard } from '@/lib/clipboard';
import { getSyncSessions, getAllSyncSessions, getSyncSessionDirectory } from '@/sync/sync-refs';
import {
  describeSessionDirectorySources,
  resolveSessionDirectoryFromSources,
} from '@/sync/session-directory-resolution';
import { getRecentSendFailures } from '@/sync/send-failure-log';
import { selectStreamingAssistantMessageId } from '@/sync/suspend-live-tail-records';
import { runtimeFetch } from '@/lib/runtime-fetch';

export const debugUtils = {

  async getAppStatus() {
    const directoryState = useDirectoryStore.getState();
    const sessionState = useSessionUIStore.getState();
    const projectsState = useProjectsStore.getState();
    const currentDirectory = directoryState.currentDirectory || null;
    const piSessionState = getPiSessionStore().getState();
    const piDirectory = piSessionState.directory ?? null;

    const sessions = getSyncSessions();
    const sessionDirectories = new Set<string>();
    const sessionDirectoryCounts: Record<string, number> = {};

    sessions.forEach((session) => {
      const directory = (session as { directory?: string | null }).directory;
      if (typeof directory === 'string' && directory.trim().length > 0) {
        sessionDirectories.add(directory);
        sessionDirectoryCounts[directory] = (sessionDirectoryCounts[directory] ?? 0) + 1;
      } else {
        sessionDirectoryCounts['(none)'] = (sessionDirectoryCounts['(none)'] ?? 0) + 1;
      }
    });

    const localStorageSnapshot = (() => {
      if (typeof window === 'undefined') {
        return { available: false };
      }
      try {
        return {
          available: true,
          lastDirectory: window.localStorage.getItem('lastDirectory'),
          homeDirectory: window.localStorage.getItem('homeDirectory'),
        };
      } catch (error) {
        return {
          available: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })();

    const runtimeApis = getRegisteredRuntimeAPIs();
    const isDesktopRuntime = typeof window !== 'undefined' && Boolean((window as { __PICHAMBER_ELECTRON__?: unknown }).__PICHAMBER_ELECTRON__);

    const safeJson = async (resp: Response) => {
      try {
        return await resp.json();
      } catch {
        return null;
      }
    };

    const safeFetchJson = async (url: string): Promise<unknown> => {
      try {
        const resp = await runtimeFetch(url);
        return resp.ok ? await safeJson(resp) : { status: resp.status };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    };

    const settingsInfo = await safeFetchJson('/api/pi/ui-settings');
    let piHealth: unknown = null;
    try {
      piHealth = await piClient.health({ runtimeKey: getRuntimeKey() });
    } catch (error) {
      piHealth = { error: error instanceof Error ? error.message : String(error) };
    }

    let gitCheck: { isGitRepo: boolean | null; error?: string } = { isGitRepo: null };
    if (currentDirectory) {
      try {
        const checkIsGitRepository = getRegisteredRuntimeAPIs()?.git.checkIsGitRepository ?? checkIsGitRepositoryHttp;
        gitCheck.isGitRepo = await checkIsGitRepository(currentDirectory);
      } catch (error) {
        gitCheck = {
          isGitRepo: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const projectSamples = projectsState.projects.map((project) => ({
      id: project.id,
      path: project.path,
      label: project.label,
    }));

    const report = {
      runtime: {
        platform: runtimeApis?.runtime?.platform ?? null,
        isDesktop: isDesktopRuntime,
        hasRuntimeApis: Boolean(runtimeApis),
        desktopServerOrigin: null,
      },
      location: typeof window !== 'undefined'
        ? {
            href: window.location?.href ?? null,
            origin: window.location?.origin ?? null,
          }
        : null,
      directories: {
        currentDirectory,
        piDirectory,
        homeDirectory: directoryState.homeDirectory || null,
        isHomeReady: directoryState.isHomeReady,
        hasPersistedDirectory: directoryState.hasPersistedDirectory,
        isSwitchingDirectory: directoryState.isSwitchingDirectory,
      },
      projects: {
        total: projectsState.projects.length,
        activeProjectId: projectsState.activeProjectId,
        samples: projectSamples,
      },
      sessions: {
        total: sessions.length,
        currentSessionId: sessionState.currentSessionId,
        uniqueDirectories: sessionDirectories.size,
        directorySamples: Array.from(sessionDirectories).slice(0, 5),
        directoryCounts: sessionDirectoryCounts,
      },
      git: gitCheck,
      localStorage: localStorageSnapshot,
      pi: {
        health: piHealth,
        connection: piSessionState.connection,
      },
      pichamber: {
        settingsInfo,
      },
      // Empty is a meaningful answer here: it means no prompt was rejected in
      // this session, so a "my message disappeared" report is not a rejected
      // send and needs a different explanation.
      recentSendFailures: getRecentSendFailures(),
      currentSessionDirectoryResolution: sessionState.currentSessionId
        ? this.diagnoseSessionDirectory(sessionState.currentSessionId)
        : null,
    };

    console.log('[DEBUG] App status snapshot:', report);
    return report;
  },

  /**
   * Prompt sends that were rejected and rolled back in this app session.
   * Newest first; empty means no send was rejected.
   */
  getRecentSendFailures() {
    const failures = getRecentSendFailures();
    if (failures.length === 0) {
      console.log('[OK] No prompt sends were rejected in this session.');
    } else {
      console.warn(`[ALERT] ${failures.length} rejected prompt send(s):`);
      console.table(failures);
    }
    return failures;
  },

  /**
   * Report how a session's directory is resolved, from every source, in
   * precedence order. A send is routed by the winning value, so a disagreement
   * here explains a prompt that vanishes without an error: it was posted
   * against a directory that does not own the session.
   */
  diagnoseSessionDirectory(sessionId?: string) {
    const sessionState = useSessionUIStore.getState();
    const targetSessionId = sessionId ?? sessionState.currentSessionId;

    if (!targetSessionId) {
      console.log('[ERROR] No session selected and no session id passed');
      return null;
    }

    const owningStoreDirectory = getSyncSessionDirectory(targetSessionId);
    const sessionRecord = getAllSyncSessions().find((session) => session.id === targetSessionId);
    const recordDirectory = (sessionRecord as { directory?: string | null } | undefined)?.directory ?? null;
    const selected = targetSessionId === sessionState.currentSessionId
      ? sessionState.currentSessionDirectory
      : null;

    const sources = {
      session: sessionRecord ?? null,
      currentDirectory: selected,
    };

    const resolution = resolveSessionDirectoryFromSources(sources);
    const routedDirectory = sessionState.getDirectoryForSession(targetSessionId);
    const remembered = getRememberedSessionDirectory(targetSessionId);
    const conflictCandidates = [
      ['owning child store', owningStoreDirectory],
      ['session record', recordDirectory],
      ['current selection', selected],
      ['runtime memory', remembered.runtime],
      ['persisted memory', remembered.persisted],
    ] as const;
    const conflict = routedDirectory
      ? conflictCandidates.find(([, value]) => value && value !== routedDirectory)
      : undefined;

    const report = {
      sessionId: targetSessionId,
      isCurrentSession: targetSessionId === sessionState.currentSessionId,
      routedDirectory,
      resolvedFrom: resolution.source,
      conflict: conflict ? { source: conflict[0], directory: conflict[1] } : null,
      sources: describeSessionDirectorySources(sources),
      details: {
        owningChildStore: owningStoreDirectory,
        sessionRecordDirectory: recordDirectory,
        sessionIndexed: Boolean(sessionRecord),
        currentSessionDirectory: sessionState.currentSessionDirectory,
        rememberedForRuntime: remembered.runtime,
        persistedAcrossRestarts: remembered.persisted,
        activeDirectory: useDirectoryStore.getState().currentDirectory ?? null,
        piSessionDirectory: getPiSessionStore().getState().directory ?? null,
      },
    };

    console.log('[DEBUG] Session directory resolution:', report);
    if (conflict) {
      console.warn(
        `[ALERT] Directory sources disagree: routing to "${routedDirectory}" `
        + `while "${conflict[1]}" came from ${conflict[0]}.`,
      );
    } else if (!routedDirectory) {
      console.warn('[ALERT] No directory resolved for this session — sends fall back to the active directory.');
    } else {
      console.log('[OK] All known sources agree on the session directory.');
    }

    return report;
  },

  async buildDiagnosticsReport() {
    const report = await this.getAppStatus();
    return JSON.stringify(report, null, 2);
  },

  async copyTextToClipboard(text: string) {
    return copyPlainTextToClipboard(text);
  },

  async copyDiagnosticsReport() {
    const report = await this.buildDiagnosticsReport();
    const result = await this.copyTextToClipboard(report);
    return { ...result, report } as const;
  },

  getStreamingState() {
    const sessionState = useSessionUIStore.getState();
    const bySession = getPiSessionStore().getState().reducer.bySession;
    const streamingMessageIds = new Map<string, string | null>();
    for (const [sessionId, session] of bySession) {
      streamingMessageIds.set(sessionId, selectStreamingAssistantMessageId(session));
    }
    const currentStreamingId = sessionState.currentSessionId
      ? streamingMessageIds.get(sessionState.currentSessionId) ?? null
      : null;
    console.log('[STREAM] Streaming State:', {
      streamingMessageId: currentStreamingId,
      streamingMessageIds: Array.from(streamingMessageIds.entries()),
    });
    return {
      streamingMessageId: currentStreamingId,
      streamingMessageIds,
    };
  },

};

if (typeof window !== 'undefined') {
  (window as any).__piDebug = debugUtils;
  if (streamDebugEnabled()) {
    console.log('[DEBUG] Pi debug utilities loaded. Use window.__piDebug in the console.');
    console.log('Available commands:');
    console.log('  __piDebug.getAppStatus() - Show app status snapshot');
    console.log('  __piDebug.diagnoseSessionDirectory(sessionId?) - Show how the session directory is resolved');
    console.log('  __piDebug.getRecentSendFailures() - List prompt sends that were rejected and rolled back');
    console.log('  __piDebug.getStreamingState() - Get streaming state info');
  }

  window.addEventListener('error', (event) => {
    try {
      const message = event.message || '';
      const source = event.filename || '';
      if (
        typeof message === 'string' &&
        message.includes("this._renderer.value.dimensions") &&
        /xterm/i.test(String(source))
      ) {
        event.preventDefault();
      }
    } catch { /* ignored */ }
  });
}
