// Open requests: a URL something on the server machine asked PiChamber to
// show. The daemon decides which session it belongs to, since it knows which
// are busy; the server takes the request in and hands it to devices
// (lib/open-url).
import { randomUUID } from 'node:crypto';

import { invalidArgument } from './ipc-protocol.js';

const MAX_URL_LENGTH = 4096;

/** Returns the normalized http(s) URL, or null when the value is not one. */
export const normalizeOpenRequestUrl = (value) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > MAX_URL_LENGTH || !URL.canParse(text)) return null;
  const url = new URL(text);
  return ['http:', 'https:'].includes(url.protocol) && url.href.length <= MAX_URL_LENGTH ? url.href : null;
};

/**
 * The session a request belongs to, of `residents` (`{ sessionId, directory,
 * busy }`), or null without any. That is the one it names (a bash command
 * carries `PI_SESSION_ID`), else the only busy one, where an extension opened
 * the page. When nobody can tell, the request still needs a session to travel
 * on: the `recent` one carries it, not `attributed`.
 */
export const resolveOpenRequestSession = ({ requestedSessionId, residents = [], recent }) => {
  const byId = (id) => residents.find(({ sessionId }) => sessionId === id);
  const busy = residents.filter((resident) => resident.busy);
  const owner = byId(requestedSessionId) ?? (busy.length === 1 ? busy[0] : undefined);
  const target = owner ?? byId(recent?.sessionId) ?? residents[0];
  return target ? { sessionId: target.sessionId, directory: target.directory, attributed: Boolean(owner) } : null;
};

/**
 * Publish a request as `session.openUrl`. It is not saved; a replay may send
 * it again, and devices ignore an old one. No client shows a draft, so a
 * draft is never the target.
 */
export const createOpenRequests = ({ residency, stream }) => ({
  publish({ url: requestedUrl, sessionId: requestedSessionId }) {
    const url = normalizeOpenRequestUrl(requestedUrl);
    if (!url) throw invalidArgument('An http(s) URL is required.');
    const target = resolveOpenRequestSession({
      requestedSessionId,
      residents: residency.list()
        .filter(({ session }) => !residency.drafts.has(session.sessionId))
        .map((runtime) => ({ sessionId: runtime.session.sessionId, directory: runtime.cwd, busy: residency.isWorking(runtime) })),
      recent: stream.lastPublishedSession,
    });
    if (!target) return { published: false };
    const { sessionId, directory, attributed } = target;
    stream.publish('session.openUrl', { id: `open-${randomUUID()}`, url, attributed, createdAt: Date.now() }, sessionId, directory);
    return { published: true, sessionId, attributed };
  },
});
