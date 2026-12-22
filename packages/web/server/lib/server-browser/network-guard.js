import dns from 'node:dns';
import net from 'node:net';

import { isServerNetworkHost, isServerNetworkSource } from '../security/server-network-host.js';
import { within } from './within.js';

// A page's load waits this long for the server-network check of its name.
const NAME_CHECK_TIMEOUT_MS = 5_000;
// A request from a frame not yet linked to its page waits this long for the
// link (Chrome reports an out-of-process frame just after its first request).
const OWNER_WAIT_MS = 1_000;
const MAX_TRACKED = 4_096;

const hostOf = (value) => {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.hostname;
  } catch {
    return null;
  }
};

/** Whether a page at `url` is a public page (not about:blank, data:, or the server's network). */
const isPublicPage = (url) => {
  const host = hostOf(url);
  return Boolean(host) && !isServerNetworkSource(host);
};

const lookupAll = async (host) => dns.promises.lookup(host, { all: true });

const remember = (map, key, value) => {
  map.set(key, value);
  if (map.size > MAX_TRACKED) map.delete(map.keys().next().value);
};

/**
 * The server-network rule for every page in the browser, on one
 * browser-level DevTools session: each document request (main frames,
 * subframes, popups, redirects) pauses until it is checked. Playwright's
 * request routing would turn off the HTTP cache and never shows redirects,
 * so this uses Chrome's Fetch domain directly.
 *
 * Pages register an owner:
 * - `sourceUrl()`: the address loads in the page come from;
 * - `consumeUserLoad(url)`: whether a main-frame load is one the person asked for;
 * - `blocked(url, { mainFrame })`: a load was refused.
 *
 * A request is linked to its page through its frame: the page's own target,
 * or a chain of parent frames reported by the page (`frameAttached`) or by
 * Chrome (out-of-process frames). A request whose page cannot be found is
 * judged as coming from a public page.
 */
export const createNetworkGuard = ({ lookup = lookupAll, onPopupTarget, log }) => {
  let session = null;
  const owners = new Map();
  const parents = new Map();
  const requestUrls = new Map();
  const waiters = new Set();

  const notify = () => {
    for (const waiter of [...waiters]) waiter();
  };

  const ownerOf = (frameId) => {
    let id = frameId;
    for (let depth = 0; depth < 32 && id; depth += 1) {
      const owner = owners.get(id);
      if (owner) return { owner, mainFrame: id === frameId };
      id = parents.get(id);
    }
    return null;
  };

  const waitForOwner = (frameId) => new Promise((resolve) => {
    const check = () => {
      const found = ownerOf(frameId);
      if (!found) return;
      finish(found);
    };
    const finish = (found) => {
      waiters.delete(check);
      clearTimeout(timer);
      resolve(found);
    };
    const timer = setTimeout(() => finish(null), OWNER_WAIT_MS);
    timer.unref?.();
    waiters.add(check);
  });

  const send = (method, params) => session?.send(method, params).catch(() => {});

  /**
   * Whether a load of `url` may go on: 'allow', 'block', or the reason it
   * fails. `from` is the address of the page it comes from, or undefined when
   * that page is unknown.
   */
  const decide = async (url, from) => {
    if (from !== undefined && !isPublicPage(from)) return 'allow';
    const host = hostOf(url);
    if (!host) return 'allow';
    if (isServerNetworkHost(host)) return 'block';
    if (net.isIP(host.replace(/^\[|\]$/g, ''))) return 'allow';
    // A public name can resolve to the server's network (127.0.0.1.nip.io).
    // Chrome resolves the name again itself, so a name that changes its
    // answer in between (DNS rebinding) is not caught. A name that cannot be
    // checked does not load: Chrome shows its own error page for it.
    const addresses = await within(lookup(host).catch(() => []), NAME_CHECK_TIMEOUT_MS, null);
    if (!addresses) return 'TimedOut';
    if (addresses.length === 0) return 'NameNotResolved';
    return addresses.some((entry) => isServerNetworkHost(entry.address)) ? 'block' : 'allow';
  };

  const onRequestPaused = async ({ requestId, request: { url }, frameId, redirectedRequestId }) => {
    remember(requestUrls, requestId, url);
    const found = ownerOf(frameId) ?? await waitForOwner(frameId);
    const mainFrame = found?.mainFrame === true;
    const redirectedFrom = requestUrls.get(redirectedRequestId);
    const asked = !redirectedFrom && mainFrame && found.owner.consumeUserLoad(url);
    const outcome = asked ? 'allow' : await decide(url, redirectedFrom ?? found?.owner.sourceUrl());
    if (outcome === 'allow') {
      await send('Fetch.continueRequest', { requestId });
    } else if (outcome === 'block') {
      // Cancel rather than fail: the current page stays, with no error page
      // standing in for the blocked address that Reload would then load.
      await send('Fetch.failRequest', { requestId, errorReason: 'Aborted' });
      if (found) found.owner.blocked(url, { mainFrame });
      else log(`[server-browser] blocked a frame of an unknown page from loading ${hostOf(url)}`);
    } else {
      await send('Fetch.failRequest', { requestId, errorReason: outcome });
    }
  };

  return {
    /** Starts checking requests in `context`'s browser. */
    async attach(context) {
      const browser = context.browser();
      if (!browser) throw new Error('The browser connection is not available');
      session = await browser.newBrowserCDPSession();
      session.on('Fetch.requestPaused', (params) => {
        void onRequestPaused(params).catch((error) => {
          log(`[server-browser] request check failed: ${error?.message || error}`);
          void send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Failed' });
        });
      });
      session.on('Target.targetCreated', ({ targetInfo }) => {
        if (targetInfo.type === 'iframe' && targetInfo.parentFrameId) {
          remember(parents, targetInfo.targetId, targetInfo.parentFrameId);
          notify();
          return;
        }
        // A popup: its first request pauses after this.
        if (targetInfo.type === 'page' && targetInfo.openerId && owners.has(targetInfo.openerId) && !owners.has(targetInfo.targetId)) {
          owners.set(targetInfo.targetId, onPopupTarget({ targetId: targetInfo.targetId, opener: owners.get(targetInfo.openerId) }));
          notify();
        }
      });
      session.on('Target.targetDestroyed', ({ targetId }) => {
        parents.delete(targetId);
        // A popup that closed before a tab claimed it.
        owners.delete(targetId);
      });
      await session.send('Target.setDiscoverTargets', { discover: true });
      await session.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] });
      // Chrome's Local Network Access also keeps public pages' scripts and
      // subresources off the server's network. Its permission name changed
      // over versions; unknown names fail.
      for (const name of ['local-network-access', 'local-network', 'loopback-network']) {
        await session.send('Browser.setPermission', { permission: { name }, setting: 'denied' }).catch(() => {});
      }
    },

    addPage(targetId, owner) {
      owners.set(targetId, owner);
      notify();
    },

    removePage(targetId, owner) {
      if (owners.get(targetId) === owner) owners.delete(targetId);
    },

    /** A page reported a frame in its own process. */
    frameAttached(frameId, parentFrameId) {
      if (!parentFrameId) return;
      remember(parents, frameId, parentFrameId);
      notify();
    },

    closeTarget(targetId) {
      return send('Target.closeTarget', { targetId });
    },

    detach() {
      waiters.clear();
      owners.clear();
      parents.clear();
      requestUrls.clear();
      const current = session;
      session = null;
      return current?.detach().catch(() => {});
    },
  };
};
