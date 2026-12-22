import { getRememberedSessionDirectory } from '@/sync/session-ui-draft-helpers';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { getPiSessionStore } from '@/apps/pi-session-store';
import { piClient } from '@/lib/pi/client';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { isDesktopShell } from '@/lib/desktop';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { gitApiHttp } from '@/lib/gitApiHttp';
import { streamDebugEnabled } from '@/stores/utils/streamDebug';
import { getSafeStorage } from '@/stores/utils/safeStorage';
import { getSyncSessions, getAllSyncSessions, getSyncSessionDirectory } from '@/sync/sync-refs';
import { getRecentSendFailures } from '@/sync/send-failure-log';
import { selectStreamingAssistantMessageId } from '@/sync/suspend-live-tail-records';
import { runtimeFetch } from '@/lib/runtime-fetch';

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const readJson = async (url: string): Promise<unknown> => {
  try {
    const response = await runtimeFetch(url);
    return response.ok ? await response.json().catch(() => null) : { status: response.status };
  } catch (error) {
    return { error: errorText(error) };
  }
};

export const debugUtils = {

  async getAppStatus() {
    const directoryState = useDirectoryStore.getState();
    const sessionState = useSessionUIStore.getState();
    const projectsState = useProjectsStore.getState();
    const currentDirectory = directoryState.currentDirectory || null;
    const piSessionState = getPiSessionStore().getState();
    const piDirectory = piSessionState.directory ?? null;

    const sessions = getSyncSessions();
    const sessionDirectoryCounts: Record<string, number> = {};
    for (const session of sessions) {
      const directory = (session as { directory?: string | null }).directory?.trim() || '(none)';
      sessionDirectoryCounts[directory] = (sessionDirectoryCounts[directory] ?? 0) + 1;
    }
    const sessionDirectories = Object.keys(sessionDirectoryCounts).filter((directory) => directory !== '(none)');

    const settingsInfo = await readJson('/api/pi/ui-settings');
    const piHealth: unknown = await piClient.health({ runtimeKey: getRuntimeKey() })
      .catch((error) => ({ error: errorText(error) }));
    const git = currentDirectory
      ? await gitApiHttp.checkIsGitRepository(currentDirectory).then(
        (isGitRepo) => ({ isGitRepo }),
        (error) => ({ isGitRepo: null, error: errorText(error) }),
      )
      : { isGitRepo: null };

    const projectSamples = projectsState.projects.map((project) => ({
      id: project.id,
      path: project.path,
      label: project.label,
    }));

    const report = {
      runtime: {
        isDesktop: isDesktopShell(),
        hasRuntimeApis: Boolean(getRegisteredRuntimeAPIs()),
      },
      location: { href: window.location.href, origin: window.location.origin },
      directories: {
        currentDirectory,
        piDirectory,
        homeDirectory: directoryState.homeDirectory || null,
        isHomeReady: directoryState.isHomeReady,
      },
      projects: {
        total: projectsState.projects.length,
        activeProjectId: projectsState.activeProjectId,
        samples: projectSamples,
      },
      sessions: {
        total: sessions.length,
        currentSessionId: sessionState.currentSessionId,
        uniqueDirectories: sessionDirectories.length,
        directorySamples: sessionDirectories.slice(0, 5),
        directoryCounts: sessionDirectoryCounts,
      },
      git,
      localStorage: {
        lastDirectory: getSafeStorage().getItem('lastDirectory'),
        homeDirectory: getSafeStorage().getItem('homeDirectory'),
      },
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
      conflict: conflict ? { source: conflict[0], directory: conflict[1] } : null,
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
  (window as Window & { __piDebug?: typeof debugUtils }).__piDebug = debugUtils;
  if (streamDebugEnabled()) {
    console.log('[DEBUG] Pi debug utilities loaded. Use window.__piDebug in the console.');
    console.log('Available commands:');
    console.log('  __piDebug.getAppStatus() - Show app status snapshot');
    console.log('  __piDebug.diagnoseSessionDirectory(sessionId?) - Show how the session directory is resolved');
    console.log('  __piDebug.getRecentSendFailures() - List prompt sends that were rejected and rolled back');
    console.log('  __piDebug.getStreamingState() - Get streaming state info');
  }

  // xterm reads its renderer once more after a terminal closes; nothing is wrong then.
  window.addEventListener('error', (event) => {
    if (event.message.includes('this._renderer.value.dimensions') && /xterm/i.test(event.filename)) {
      event.preventDefault();
    }
  });
}
