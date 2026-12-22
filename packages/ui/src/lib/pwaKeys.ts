/**
 * Canonical localStorage keys for PWA persistence.
 *
 * Both the React-side writers (this package) and the pre-React readers in
 * `packages/web/index.html` must use these constants. The TypeScript constants
 * are exported here and the matching `<script>` literals in `index.html` are
 * locked to the same strings by `packages/web/server/lib/pwa-keys-contract.test.ts`.
 */

export const PWA_NAME_STORAGE_KEY = 'pichamber.pwaName';
export const PWA_ORIENTATION_STORAGE_KEY = 'pichamber.pwaOrientation';
export const MOBILE_KEYBOARD_MODE_STORAGE_KEY = 'pichamber.mobileKeyboardMode';
export const PWA_RECENT_SESSIONS_STORAGE_KEY = 'pichamber.pwaRecentSessions';

export type PwaOrientation = 'system' | 'portrait' | 'landscape';

export function normalizePwaOrientation(value: unknown): PwaOrientation {
  return value === 'portrait' || value === 'landscape' ? value : 'system';
}

export const PWA_NAME_MAX_LENGTH = 64;

export function normalizePwaName(value: unknown, fallback: string): string {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  return name.slice(0, PWA_NAME_MAX_LENGTH) || fallback;
}
