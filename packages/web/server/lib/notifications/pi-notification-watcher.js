import { projectEventFrame } from '../pi/public-events.js';
import { sendWebhookNotification } from './webhook-delivery.js';

const MAX_WEBHOOK_QUEUE = 64;

const normalizeDaemonEvent = (frame) => {
  if (!frame || typeof frame !== 'object') return null;
  if (typeof frame.name === 'string' && typeof frame.sessionId === 'string') return frame;
  return projectEventFrame(frame);
};

const notificationPayload = (event, kind) => ({
  title: kind === 'error' ? 'Work failed' : 'Work completed',
  body: 'Open PiChamber to review the session.',
  tag: `pichamber:${kind}:${event.sessionId}:${event.sequence}`,
  data: {
    type: kind,
    sessionId: event.sessionId,
    ...(event.directory ? { directory: event.directory } : {}),
    url: `/?session=${encodeURIComponent(event.sessionId)}`,
  },
});

const parsePendingInput = (pending) => {
  if (!pending || typeof pending !== 'object') return null;
  const { count, kind, since } = pending;
  if (!Number.isSafeInteger(count) || count <= 0) return null;
  if (typeof since !== 'number' || !Number.isFinite(since) || since <= 0) return null;
  return { count, kind: kind === 'approval' ? 'approval' : 'input', since };
};

/**
 * `lookUpTitle(runtime, session)` finds the title of a session that was named
 * before the watcher subscribed: events only tell of names given since.
 */
const createPiNotificationTracker = ({ emit, emitInput, onSessionDeleted, lookUpTitle }) => {
  const activeSessions = new Set();
  const titleBySession = new Map();

  /** Read the title only once an alert needs it: looking it up lists the session's folder. */
  const titleReader = ({ sessionId, directory }, runtime) => {
    const known = titleBySession.get(sessionId);
    return async () => known || await lookUpTitle(runtime, { sessionId, directory });
  };

  const settle = (event, kind, runtime) => {
    if (!activeSessions.delete(event.sessionId)) return;
    emit(notificationPayload(event, kind), titleReader(event, runtime));
  };

  const accept = (event, runtime) => {
    if (!event || typeof event.sessionId !== 'string') return;
    // A draft session (warmed for a new-session draft, nothing sent yet)
    // only runs its extensions' control commands; that is not work to report.
    if (event.draft === true) return;
    if (event.name === 'session.snapshot') {
      const snapshot = event.payload?.snapshot;
      if (typeof snapshot?.title === 'string' && snapshot.title.trim()) {
        titleBySession.set(event.sessionId, snapshot.title.trim());
      }
      const active = snapshot?.isStreaming === true
        || snapshot?.lifecycle === 'busy'
        || snapshot?.lifecycle === 'retry';
      if (active) activeSessions.add(event.sessionId);
      else activeSessions.delete(event.sessionId);
      return;
    }
    if (event.name === 'session.updated' && typeof event.payload?.title === 'string') {
      titleBySession.set(event.sessionId, event.payload.title.trim());
      return;
    }
    if (event.name === 'session.deleted') {
      activeSessions.delete(event.sessionId);
      titleBySession.delete(event.sessionId);
      onSessionDeleted?.(event.sessionId);
      return;
    }
    if (event.name === 'session.input') {
      const pending = parsePendingInput(event.payload?.pending);
      if (!pending) return;
      emitInput?.({
        event: 'input_needed',
        inputKind: pending.kind,
        since: pending.since,
        sessionId: event.sessionId,
        directory: event.directory,
        tag: `pichamber:input:${event.sessionId}:${pending.since}`,
      }, titleReader(event, runtime));
      return;
    }
    if (event.name === 'assistant.message.start') {
      activeSessions.add(event.sessionId);
      return;
    }
    if (event.name === 'session.lifecycle') {
      if (event.payload?.state === 'busy' || event.payload?.state === 'retry') {
        activeSessions.add(event.sessionId);
      } else if (event.payload?.state === 'idle') {
        settle(event, 'completion', runtime);
      } else if (event.payload?.state === 'error') {
        settle(event, 'error', runtime);
      }
      return;
    }
    if (event.name === 'session.error') {
      settle(event, 'error', runtime);
      return;
    }
    if (event.name === 'session.interrupted') activeSessions.delete(event.sessionId);
  };

  return {
    accept,
    // Nothing is heard while unsubscribed, so a name may change meanwhile.
    reset: () => {
      activeSessions.clear();
      titleBySession.clear();
    },
  };
};

// One daemon's subscription: its own replay cursor (sequence and stream
// epoch are per daemon), retry timer, and close. A subscription that
// resolves after `close()` is closed at once.
const createDaemonConnection = ({ runtime, retryMs, onEvent, recoverPendingInput = false }) => {
  let closed = false;
  let closeSubscription = null;
  let retryTimer = null;
  let fromSequence;
  let streamEpoch;
  /** Recoveries under way, each the sessions a live event has told of since it asked. */
  const recoveries = new Set();

  const scheduleReconnect = () => {
    if (closed || retryTimer) return;
    closeSubscription?.();
    closeSubscription = null;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, retryMs);
  };

  const syncPendingInput = async () => {
    if (closed || !recoverPendingInput || typeof runtime.request !== 'function') return;
    const newer = new Set();
    recoveries.add(newer);
    try {
      const response = await runtime.request('sessions.pendingInput');
      if (closed || !Array.isArray(response?.sessions)) return;
      for (const entry of response.sessions) {
        if (closed || !entry || typeof entry.sessionId !== 'string' || newer.has(entry.sessionId)) continue;
        onEvent({
          name: 'session.input',
          sessionId: entry.sessionId,
          directory: entry.directory,
          payload: { pending: entry.pending },
        });
      }
    } catch {
      // Best-effort recovery: older daemons or test doubles may not expose sessions.pendingInput.
    } finally {
      recoveries.delete(newer);
    }
  };

  const connect = async () => {
    if (closed) return;
    try {
      closeSubscription?.();
      closeSubscription = null;
      const close = await runtime.subscribe({
        ...(Number.isSafeInteger(fromSequence) && streamEpoch ? { fromSequence, streamEpoch } : {}),
        onEvent: (frame) => {
          if (typeof frame?.streamEpoch === 'string') streamEpoch = frame.streamEpoch;
          if (Number.isSafeInteger(frame?.sequence)) fromSequence = frame.sequence;
          const event = normalizeDaemonEvent(frame);
          if (!event) return;
          if (event.name === 'session.input' || event.name === 'session.deleted') {
            for (const newer of recoveries) newer.add(event.sessionId);
          }
          onEvent(event);
        },
        onError: scheduleReconnect,
      });
      if (closed) close?.();
      else {
        closeSubscription = close;
        // Not awaited: a daemon that does not answer must not hold up saving
        // the settings or stopping the server.
        void syncPendingInput();
      }
    } catch {
      scheduleReconnect();
    }
  };

  return {
    runtime,
    connect,
    syncPendingInput,
    close: () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      closeSubscription?.();
      closeSubscription = null;
    },
  };
};

const isWebhookEventEnabled = (config, event) => {
  if (event === 'completion') return config.events?.completion !== false;
  if (event === 'error') return config.events?.error !== false;
  if (event === 'input_needed') return config.events?.inputNeeded !== false;
  return false;
};

/**
 * Watches every live session daemon in `daemonPool` and follows daemons as
 * they are registered and removed. Desktop and webhook deliveries run on
 * independent queues with independent toggles so neither can block or disable
 * the other. Input-needed alerts are sent to the webhook sink only because
 * open desktop/web clients already show those alerts locally.
 */
export const createPiNotificationWatcher = ({
  daemonPool,
  uiSettingsStore,
  notify,
  webhookConfigStore,
  webhookStateStore,
  deliverWebhook,
  publicUrl = null,
  retryMs = 1_000,
  notifyTimeoutMs = 15_000,
  webhookTimeoutMs = 5_000,
  titleTimeoutMs = 2_000,
}) => {
  let stopped = false;
  let started = false;
  let active = false;
  let stateLoadPromise = null;
  let unsubscribePool = null;
  const stopController = new AbortController();
  let resolveStopSignal;
  const stopSignalPromise = new Promise((resolve) => { resolveStopSignal = resolve; });
  const connections = new Map();
  const notifiedInputSince = new Map();
  let desktopChain = Promise.resolve();
  let webhookChain = Promise.resolve();
  let webhookQueuedCount = 0;
  let reconcileChain = Promise.resolve();

  const ensureStateLoaded = () => {
    if (!webhookStateStore) return Promise.resolve();
    if (!stateLoadPromise) {
      stateLoadPromise = webhookStateStore.read().then((persisted) => {
        for (const [sessionId, since] of persisted) {
          if (!notifiedInputSince.has(sessionId)) {
            notifiedInputSince.set(sessionId, since);
          }
        }
      }).catch((error) => {
        stateLoadPromise = null;
        console.warn(`[Notifications] failed to load webhook dedupe state: ${error?.message ?? 'unknown error'}`);
      });
    }
    return stateLoadPromise;
  };

  /** Best effort: an alert goes out without a title rather than late or not at all. */
  const lookUpTitle = async (runtime, { sessionId, directory }) => {
    if (stopped) return undefined;
    let timeoutId;
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(resolve, titleTimeoutMs);
      timeoutId.unref?.();
    });
    // Only the title may enter the race: `stopSignalPromise` keeps what a race
    // settles with for as long as the server runs, and a list can be large.
    const readTitle = async () => {
      const listed = await runtime.request('sessions.list', { directory });
      const title = listed?.sessions?.find(({ session }) => session?.id === sessionId)?.session.title;
      return typeof title === 'string' ? title.trim() : undefined;
    };
    try {
      return await Promise.race([readTitle(), timeout, stopSignalPromise]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const enqueueDesktop = (payload, readTitle) => {
    if (typeof notify !== 'function') return;
    const prepare = async () => {
      const settings = await uiSettingsStore.read();
      if (settings.nativeNotificationsEnabled !== true) return null;
      if (payload.data.type === 'completion' && settings.notifyOnCompletion === false) return null;
      if (payload.data.type === 'error' && settings.notifyOnError === false) return null;
      return { settings, body: await readTitle() || payload.body };
    };
    // Prepared outside the queue, so slow title lookups overlap: Electron
    // matches this alert with a window's for only a few seconds.
    const prepared = prepare();
    prepared.catch(() => {});
    desktopChain = desktopChain.then(async () => {
      const ready = await prepared;
      if (!ready) return;
      const { settings, body } = ready;
      let timeoutId;
      const timeout = new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Notification delivery timed out')), notifyTimeoutMs);
        timeoutId.unref?.();
      });
      try {
        await Promise.race([
          notify({
            ...payload,
            body,
            kind: payload.data.type,
            sessionId: payload.data.sessionId,
            directory: payload.data.directory,
            requireHidden: settings.notificationMode !== 'always',
          }),
          timeout,
        ]);
      } finally {
        clearTimeout(timeoutId);
      }
    }).catch((error) => {
      console.warn(`[Notifications] delivery failed: ${error?.message ?? 'unknown error'}`);
    });
  };

  const enqueueWebhook = (alert, readTitle) => {
    if (stopped || !webhookConfigStore) return;
    if (webhookQueuedCount >= MAX_WEBHOOK_QUEUE) {
      console.warn('[Notifications] webhook queue is full; dropping alert');
      return;
    }
    webhookQueuedCount += 1;
    webhookChain = webhookChain.then(async () => {
      if (stopped) return;
      await ensureStateLoaded();
      if (stopped) return;
      const config = await webhookConfigStore.read();
      if (stopped || config.enabled !== true || !config.url) return;
      if (!isWebhookEventEnabled(config, alert.event)) return;

      if (alert.event === 'input_needed') {
        if (notifiedInputSince.get(alert.sessionId) === alert.since) return;
        notifiedInputSince.set(alert.sessionId, alert.since);
        if (webhookStateStore) {
          await webhookStateStore.recordInputNotified(alert.sessionId, alert.since).catch((error) => {
            console.warn(`[Notifications] failed to persist webhook dedupe state: ${error?.message ?? 'unknown error'}`);
          });
        }
        if (stopped) return;
      }

      const sessionTitle = config.includeSessionDetails === true ? await readTitle() : undefined;
      if (stopped) return;

      const send = typeof deliverWebhook === 'function' ? deliverWebhook : sendWebhookNotification;
      let timeoutId;
      const timeout = new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Webhook request timed out.')), webhookTimeoutMs);
        timeoutId.unref?.();
      });
      const attempt = Promise.resolve().then(() => send({
        config,
        alert: { ...alert, sessionTitle },
        publicUrl,
        timeoutMs: webhookTimeoutMs,
        signal: stopController.signal,
      }));
      // Prevent unhandled rejections if shutdown stops waiting before a custom sender settles.
      attempt.catch(() => {});
      try {
        await Promise.race([
          attempt,
          timeout,
          stopSignalPromise,
        ]);
      } finally {
        clearTimeout(timeoutId);
      }
    }).catch((error) => {
      if (stopped) return;
      console.warn(`[Notifications] webhook delivery failed: ${error?.message ?? 'unknown error'}`);
    }).finally(() => {
      webhookQueuedCount = Math.max(0, webhookQueuedCount - 1);
    });
  };

  const enqueueSessionForget = (sessionId) => {
    webhookChain = webhookChain.then(async () => {
      notifiedInputSince.delete(sessionId);
      if (webhookStateStore) {
        await webhookStateStore.forgetSession(sessionId).catch(() => {});
      }
    });
  };

  const tracker = createPiNotificationTracker({
    lookUpTitle,
    emit: (payload, readTitle) => {
      enqueueDesktop(payload, readTitle);
      enqueueWebhook({
        event: payload.data.type,
        sessionId: payload.data.sessionId,
        directory: payload.data.directory,
        tag: payload.tag,
      }, readTitle);
    },
    emitInput: (alert, readTitle) => {
      // Open desktop/browser clients already show input-needed alerts locally.
      enqueueWebhook(alert, readTitle);
    },
    onSessionDeleted: (sessionId) => {
      enqueueSessionForget(sessionId);
    },
  });

  // Bring subscriptions in line with the pool: connect new daemons, close
  // removed ones, and start over (fresh cursor) for a replaced runtime.
  const sync = async () => {
    if (stopped || !active) return;
    const live = new Map(daemonPool.live().map(({ key, runtime }) => [key, runtime]));
    for (const [key, connection] of connections) {
      if (live.get(key) === connection.runtime) continue;
      connection.close();
      connections.delete(key);
    }
    const opening = [];
    for (const [key, runtime] of live) {
      if (connections.has(key)) continue;
      const connection = createDaemonConnection({
        runtime,
        retryMs,
        onEvent: (event) => tracker.accept(event, runtime),
        recoverPendingInput: Boolean(webhookConfigStore),
      });
      connections.set(key, connection);
      opening.push(connection.connect());
    }
    await Promise.all(opening);
  };

  const hasActiveSink = async () => {
    if (typeof notify === 'function') return true;
    if (!webhookConfigStore) return false;
    try {
      const config = await webhookConfigStore.read();
      return config.enabled === true && Boolean(config.url);
    } catch (error) {
      console.warn(`[Notifications] failed to read webhook configuration: ${error?.message ?? 'unknown error'}`);
      return false;
    }
  };

  const reconcile = () => {
    reconcileChain = reconcileChain.then(async () => {
      if (stopped || !started) return;
      const shouldRun = await hasActiveSink();
      if (stopped || !started) return;
      if (shouldRun && !active) {
        await ensureStateLoaded();
        if (stopped || !started) return;
        active = true;
        unsubscribePool = daemonPool.onChange(() => { void sync(); });
        await sync();
      } else if (shouldRun) {
        // Desktop alerts keep the watcher running, so webhooks may just have
        // been turned on. Waits already alerted stay deduplicated.
        for (const connection of connections.values()) void connection.syncPendingInput();
      } else if (active) {
        active = false;
        unsubscribePool?.();
        unsubscribePool = null;
        for (const connection of connections.values()) connection.close();
        connections.clear();
        tracker.reset();
      }
    }).catch((error) => {
      console.warn(`[Notifications] watcher reconcile failed: ${error?.message ?? 'unknown error'}`);
    });
    return reconcileChain;
  };

  return {
    start: async () => {
      if (stopped || started) return;
      started = true;
      await reconcile();
    },
    reconcile,
    stop: async () => {
      stopped = true;
      active = false;
      stopController.abort();
      resolveStopSignal();
      unsubscribePool?.();
      unsubscribePool = null;
      for (const connection of connections.values()) connection.close();
      connections.clear();
      await Promise.allSettled([reconcileChain, desktopChain, webhookChain]);
    },
  };
};
