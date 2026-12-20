// Session liveness: how an extension keeps its session's runtime loaded while
// it has background work that will come back to the session.
//
// The daemon disposes a runtime that has been idle for five minutes
// (`scheduleIdleDisposal` in session-daemon.js), and it judges "idle" by what
// the session itself is doing: a turn, a compaction, a shell command, an open
// dialog. A subagent run that an extension started in the background, and
// that will wake the session with its result, is none of those. Disposing the
// runtime then stops the run, or leaves its result with no session to wake.
//
// An extension reports such work through the registry below. It is the
// registry pi-web defines, under the same global Symbol and with the same
// shape, so an extension that already supports it (pi-subagents) needs no
// PiChamber-specific code:
//
//   const registry = globalThis[Symbol.for('@agegr/pi-web/session-liveness/v1')];
//   if (registry?.version === 1 && typeof registry.register === 'function') {
//     const release = registry.register({
//       name: 'my-extension',
//       sessionId: ctx.sessionManager.getSessionId(),
//       sessionFile: ctx.sessionManager.getSessionFile(), // optional
//       isActive: () => runningJobs.size > 0,             // synchronous, cheap
//     });
//     pi.on('session_shutdown', () => release());
//   }
//
// The idle timer asks, and so do the safety checks before an in-place
// resource reload or a runtime recreation after a settings change: while a
// provider reports work, that reload or recreation waits for the next
// lifecycle edge. Whatever ends a runtime on purpose still does: deleting
// the session, an extension's `ctx.shutdown()`, releasing a folder to
// another daemon, and stopping the daemon.

// The one protocol version. Extensions check it before they register.
const SESSION_LIVENESS_VERSION = 1;

const SESSION_LIVENESS_REGISTRY = Symbol.for('@agegr/pi-web/session-liveness/v1');

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

const invalidProvider = (detail) => new TypeError(`Session liveness provider ${detail}.`);

/**
 * `{ version, register, hasActiveProvider }`.
 *
 * `register({ name, sessionId, sessionFile?, isActive })` is the extension
 * side. It throws a `TypeError` for a malformed provider and returns a
 * release function that is safe to call more than once.
 *
 * `hasActiveProvider({ sessionId, sessionFile }, onFailure?)` is the host
 * side: whether a provider registered for that session id or session file
 * reports work. A provider that throws, or answers with anything but a
 * boolean, counts as active: the daemon cannot tell, and ending work that may
 * be running is worse than keeping one runtime. `onFailure(name, error)` is
 * called once per registration for such a provider.
 */
export const createSessionLivenessRegistry = () => {
  const entries = new Set();
  return Object.freeze({
    version: SESSION_LIVENESS_VERSION,
    register(provider) {
      if (!provider || typeof provider !== 'object') throw invalidProvider('must be an object');
      if (!isNonEmptyString(provider.name)) throw invalidProvider('name must be a non-empty string');
      if (!isNonEmptyString(provider.sessionId)) throw invalidProvider('sessionId must be a non-empty string');
      if (provider.sessionFile !== undefined && !isNonEmptyString(provider.sessionFile)) {
        throw invalidProvider('sessionFile must be a non-empty string when given');
      }
      if (typeof provider.isActive !== 'function') throw invalidProvider('isActive must be a function');
      const entry = {
        name: provider.name,
        sessionId: provider.sessionId,
        sessionFile: provider.sessionFile,
        provider,
        failureReported: false,
      };
      entries.add(entry);
      return () => {
        entries.delete(entry);
      };
    },
    hasActiveProvider(session, onFailure) {
      const identities = new Set([session?.sessionId, session?.sessionFile].filter(isNonEmptyString));
      for (const entry of entries) {
        if (!identities.has(entry.sessionId) && !identities.has(entry.sessionFile)) continue;
        let failure;
        try {
          const active = entry.provider.isActive();
          if (active === true) return true;
          if (active === false) continue;
          // An async `isActive` is not an answer. Its promise is marked
          // handled: the daemon has no process-wide rejection handler, and
          // Node ends a process on an unhandled rejection.
          if (typeof active?.then === 'function') Promise.resolve(active).catch(() => {});
          failure = new TypeError('isActive() must return a boolean.');
        } catch (error) {
          failure = error;
        }
        if (!entry.failureReported) {
          entry.failureReported = true;
          try { onFailure?.(entry.name, failure); } catch {}
        }
        return true;
      }
      return false;
    },
  });
};

const isCompatibleRegistry = (value) => Boolean(value)
  && typeof value === 'object'
  && value.version === SESSION_LIVENESS_VERSION
  && typeof value.register === 'function'
  && typeof value.hasActiveProvider === 'function';

/**
 * The process-wide registry, installed on `globalThis` on first use. A
 * compatible registry already there is kept, with its providers.
 */
export const getSessionLivenessRegistry = () => {
  const existing = globalThis[SESSION_LIVENESS_REGISTRY];
  if (isCompatibleRegistry(existing)) return existing;
  const registry = createSessionLivenessRegistry();
  globalThis[SESSION_LIVENESS_REGISTRY] = registry;
  return registry;
};
