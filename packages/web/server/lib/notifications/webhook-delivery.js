const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 3;
const MAX_SESSION_TITLE_CHARS = 200;
const MAX_DIRECTORY_CHARS = 512;

export class WebhookDeliveryError extends Error {
  constructor(message, { status } = {}) {
    super(message);
    this.name = 'WebhookDeliveryError';
    if (typeof status === 'number') this.status = status;
  }
}

const cleanText = (value, max) => (
  typeof value === 'string'
    ? value.replace(/[\r\n\0]+/g, ' ').trim().slice(0, max)
    : ''
);

const buildSessionUrl = (publicUrl, { event, sessionId }) => {
  if (typeof publicUrl !== 'string' || !publicUrl.trim()) return undefined;
  const origin = publicUrl.trim().replace(/\/+$/, '');
  if (event === 'test') return `${origin}/`;
  if (typeof sessionId !== 'string' || !sessionId.trim()) return undefined;
  return `${origin}/?session=${encodeURIComponent(sessionId)}`;
};

const alertCopy = (alert) => {
  switch (alert.event) {
    case 'error':
      return {
        title: 'Work failed',
        defaultMessage: 'Open PiChamber to review the session.',
        ntfyPriority: 'high',
        ntfyTags: 'x',
        gotifyPriority: 7,
      };
    case 'input_needed':
      return {
        title: alert.inputKind === 'approval' ? 'Approval needed' : 'Input needed',
        defaultMessage: 'Open PiChamber to answer.',
        ntfyPriority: 'high',
        ntfyTags: 'bell',
        gotifyPriority: 7,
      };
    case 'test':
      return {
        title: 'Test notification',
        defaultMessage: 'PiChamber webhook notifications are working.',
        ntfyPriority: 'default',
        ntfyTags: 'white_check_mark',
        gotifyPriority: 5,
      };
    case 'completion':
    default:
      return {
        title: 'Work completed',
        defaultMessage: 'Open PiChamber to review the session.',
        ntfyPriority: 'default',
        ntfyTags: 'white_check_mark',
        gotifyPriority: 5,
      };
  }
};

const resolveGotifyUrl = (rawUrl) => {
  const parsed = new URL(rawUrl);
  if (parsed.pathname === '' || parsed.pathname === '/') {
    parsed.pathname = '/message';
  }
  return parsed.toString();
};

/**
 * Formats one outbound webhook HTTP request for `generic`, `ntfy`, or `gotify`.
 * Strictly enforces the zero-leak contract: prompts, assistant output, tool
 * input/output, credentials, and error details are never included; session
 * title and directory are omitted unless `config.includeSessionDetails === true`.
 * The one exception: an unnamed session's title is the start of its first prompt.
 */
export const buildWebhookRequest = ({ config, alert, publicUrl = null, now = Date.now }) => {
  if (!config?.url) throw new WebhookDeliveryError('Webhook URL is not configured.');
  const copy = alertCopy(alert);
  const includeDetails = config.includeSessionDetails === true && alert.event !== 'test';
  const sessionTitle = includeDetails ? cleanText(alert.sessionTitle, MAX_SESSION_TITLE_CHARS) : '';
  const directory = includeDetails ? cleanText(alert.directory, MAX_DIRECTORY_CHARS) : '';
  const message = sessionTitle || copy.defaultMessage;
  const url = buildSessionUrl(publicUrl, alert);
  const token = typeof config.authToken === 'string' ? config.authToken.trim() : '';

  if (config.preset === 'ntfy') {
    const headers = {
      'Content-Type': 'text/plain; charset=utf-8',
      'User-Agent': 'PiChamber',
      Title: copy.title,
      Priority: copy.ntfyPriority,
      Tags: copy.ntfyTags,
      ...(url ? { Click: url } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const body = directory ? `${message}\n${directory}` : message;
    return { url: config.url, method: 'POST', headers, body };
  }

  if (config.preset === 'gotify') {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'PiChamber',
      ...(token ? { 'X-Gotify-Key': token } : {}),
    };
    const body = JSON.stringify({
      title: copy.title,
      message: directory ? `${message}\n${directory}` : message,
      priority: copy.gotifyPriority,
      ...(url ? { extras: { 'client::notification': { click: { url } } } } : {}),
    });
    return { url: resolveGotifyUrl(config.url), method: 'POST', headers, body };
  }

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'PiChamber',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const payload = {
    source: 'pichamber',
    event: alert.event,
    title: copy.title,
    message,
    tag: alert.tag || `pichamber:${alert.event}`,
    timestamp: new Date(now()).toISOString(),
    ...(alert.event !== 'test' && alert.sessionId ? { sessionId: alert.sessionId } : {}),
    ...(alert.event === 'input_needed' ? { inputKind: alert.inputKind === 'approval' ? 'approval' : 'input' } : {}),
    ...(url ? { url } : {}),
    ...(sessionTitle ? { sessionTitle } : {}),
    ...(directory ? { directory } : {}),
  };
  return { url: config.url, method: 'POST', headers, body: JSON.stringify(payload) };
};

const stripAuthHeaders = (headers) => {
  const next = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'x-gotify-key') continue;
    next[key] = value;
  }
  return next;
};

const drainBody = async (response) => {
  try {
    await response?.body?.cancel?.();
  } catch {
    // Ignore transport close errors while draining an unused body.
  }
};

/**
 * Sends one webhook notification with a bounded overall timeout and strict
 * redirect handling: only `307`/`308` POST-preserving redirects are followed
 * (up to 3 hops), HTTPS-to-HTTP downgrades and non-HTTP schemes are refused,
 * and auth headers are stripped across cross-origin redirects.
 */
export const sendWebhookNotification = async ({
  config,
  alert,
  publicUrl = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal = null,
  fetchImpl = fetch,
  now = Date.now,
}) => {
  if (signal?.aborted) {
    throw new WebhookDeliveryError('Webhook request cancelled.');
  }
  const initialRequest = buildWebhookRequest({ config, alert, publicUrl, now });
  const initialUrl = new URL(initialRequest.url);
  let currentUrl = initialUrl;
  let headers = { ...initialRequest.headers };

  const controller = new AbortController();
  let onTimeout;
  const timedOut = new Promise((_, reject) => {
    onTimeout = () => {
      controller.abort();
      reject(new WebhookDeliveryError('Webhook request timed out.'));
    };
  });
  // Attach a no-op rejection handler so a late timeout after normal completion
  // can never surface as an unhandled rejection.
  timedOut.catch(() => {});

  let onExternalAbort;
  const cancelled = new Promise((_, reject) => {
    onExternalAbort = () => {
      controller.abort();
      reject(new WebhookDeliveryError('Webhook request cancelled.'));
    };
  });
  cancelled.catch(() => {});
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(onTimeout, timeoutMs);
  timer.unref?.();

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let response;
      try {
        response = await Promise.race([
          fetchImpl(currentUrl.toString(), {
            method: initialRequest.method,
            headers,
            body: initialRequest.body,
            redirect: 'manual',
            signal: controller.signal,
          }),
          timedOut,
          cancelled,
        ]);
      } catch (error) {
        if (error instanceof WebhookDeliveryError) throw error;
        if (signal?.aborted) {
          throw new WebhookDeliveryError('Webhook request cancelled.');
        }
        if (controller.signal.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
          throw new WebhookDeliveryError('Webhook request timed out.');
        }
        throw new WebhookDeliveryError('Could not reach webhook endpoint.');
      }

      const status = response.status;
      if (status >= 200 && status < 300) {
        await drainBody(response);
        return { ok: true, status };
      }

      if (status === 307 || status === 308) {
        const location = response.headers?.get?.('location');
        await drainBody(response);
        if (!location) {
          throw new WebhookDeliveryError(`Webhook endpoint redirected without a Location header (HTTP ${status}).`, { status });
        }
        if (hop === MAX_REDIRECTS) {
          throw new WebhookDeliveryError('Webhook endpoint redirected too many times.', { status });
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new WebhookDeliveryError('Webhook endpoint returned an invalid redirect URL.', { status });
        }
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          throw new WebhookDeliveryError('Webhook redirect must use http:// or https://.', { status });
        }
        if (nextUrl.username || nextUrl.password) {
          throw new WebhookDeliveryError('Webhook redirect cannot contain embedded credentials.', { status });
        }
        if (currentUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
          throw new WebhookDeliveryError('Webhook redirect cannot downgrade from HTTPS to HTTP.', { status });
        }
        if (nextUrl.origin !== initialUrl.origin || nextUrl.origin !== currentUrl.origin) {
          headers = stripAuthHeaders(headers);
        }
        currentUrl = nextUrl;
        continue;
      }

      if (status === 301 || status === 302 || status === 303) {
        await drainBody(response);
        throw new WebhookDeliveryError(
          `Webhook endpoint redirected (HTTP ${status}); update the webhook URL to the final endpoint.`,
          { status },
        );
      }

      await drainBody(response);
      throw new WebhookDeliveryError(`Webhook endpoint responded with HTTP ${status}.`, { status });
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
};
