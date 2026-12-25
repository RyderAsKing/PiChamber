import { isLoopbackBrowserUrl } from '@/components/layout/context-panel/browserRoute';
import type { PiEventPayloads } from './protocol';

/**
 * Open requests (`session.openUrl`): something on the server machine asked
 * PiChamber to show the person a URL. Nothing opens by itself: every device
 * asks first, so a page nobody expected never loads unseen. Pure decisions
 * here; `OpenRequestAlerts` performs them.
 */

/** A request older than this (server clock) is not shown at all; it was missed. */
const OPEN_REQUEST_NOTICE_MS = 10 * 60_000;

export type OpenRequestTarget =
  /** Server-local address: the PiChamber browser, through the server. */
  | 'panel'
  /** Anything else: the device's own browser. */
  | 'external';

export const resolveOpenRequestTarget = (url: string): OpenRequestTarget => (
  isLoopbackBrowserUrl(url) ? 'panel' : 'external'
);

export const decideOpenRequest = (
  { url, createdAt, serverNow }: Pick<PiEventPayloads['session.openUrl'], 'url' | 'createdAt' | 'serverNow'>,
) => ({
  // Both times are the server's, so a wrong device clock does not matter.
  showNotice: serverNow - createdAt <= OPEN_REQUEST_NOTICE_MS,
  target: resolveOpenRequestTarget(url),
});

interface OpenRequestPrompt {
  title: string;
  description: string;
  /** False when this device cannot show it; the notice only informs. */
  canOpen: boolean;
}

/** What the notice asking to open a request says on this device. */
export const describeOpenRequestPrompt = (
  label: string,
  target: OpenRequestTarget,
  { isMobile }: { isMobile: boolean },
): OpenRequestPrompt => {
  if (target === 'external') {
    return { title: 'Open this page?', description: `${label}. Opens in your browser.`, canOpen: true };
  }
  if (isMobile) {
    return {
      title: 'A page is ready to view',
      description: `${label}. Open PiChamber on a larger screen to view it.`,
      canOpen: false,
    };
  }
  return { title: 'Open this page?', description: `${label}. Opens in the PiChamber browser.`, canOpen: true };
};

const parseUrl = (url: string): URL | null => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};

/** A short label for a URL: host and path, without the query. */
export const describeOpenRequestUrl = (url: string): string => {
  const parsed = parseUrl(url);
  if (!parsed) return url.slice(0, 80);
  const label = `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  return label.length > 80 ? `${label.slice(0, 79)}…` : label;
};

// eslint-disable-next-line no-control-regex
const ANSI_SEQUENCE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const HTTP_URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`\u0000-\u001f]+/gi;

/**
 * The http(s) URLs in free text (an extension notice), unique, in order, at
 * most `limit`. Trailing punctuation unlikely to belong to the URL is dropped.
 */
export const extractOpenableUrls = (text: string, limit = 3): string[] => {
  const out: string[] = [];
  // Colored output puts an escape right before the URL; strip it first.
  for (const raw of text.replace(ANSI_SEQUENCE_PATTERN, ' ').match(HTTP_URL_PATTERN) ?? []) {
    const cleaned = raw.replace(/[),.;:!?'"`\]]+$/g, '');
    if (!parseUrl(cleaned)) continue;
    if (!out.includes(cleaned)) out.push(cleaned);
    if (out.length >= limit) break;
  }
  return out;
};
