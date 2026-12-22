import { describe, expect, test } from 'bun:test';

import {
  MOBILE_KEYBOARD_MODE_STORAGE_KEY,
  PWA_NAME_STORAGE_KEY,
  PWA_ORIENTATION_STORAGE_KEY,
  PWA_RECENT_SESSIONS_STORAGE_KEY,
  PWA_NAME_MAX_LENGTH,
  normalizePwaName,
  normalizePwaOrientation,
} from './pwaKeys';

describe('pwaKeys constants', () => {
  test('key constants match the planned pichamber.* names', () => {
    expect(PWA_NAME_STORAGE_KEY).toBe('pichamber.pwaName');
    expect(PWA_ORIENTATION_STORAGE_KEY).toBe('pichamber.pwaOrientation');
    expect(MOBILE_KEYBOARD_MODE_STORAGE_KEY).toBe('pichamber.mobileKeyboardMode');
    expect(PWA_RECENT_SESSIONS_STORAGE_KEY).toBe('pichamber.pwaRecentSessions');
  });
});

describe('normalizePwaName', () => {
  test('trims and collapses whitespace, then caps length', () => {
    const long = 'x'.repeat(PWA_NAME_MAX_LENGTH + 10);
    const normalized = normalizePwaName(`   ${long}   `, 'fallback');
    expect(normalized.length).toBe(PWA_NAME_MAX_LENGTH);
  });

  test('falls back when value is empty or non-string', () => {
    expect(normalizePwaName('', 'fallback')).toBe('fallback');
    expect(normalizePwaName('   ', 'fallback')).toBe('fallback');
    expect(normalizePwaName(null, 'fallback')).toBe('fallback');
    expect(normalizePwaName(undefined, 'fallback')).toBe('fallback');
  });
});

describe('normalizePwaOrientation', () => {
  test('returns system/portrait/landscape for known values', () => {
    expect(normalizePwaOrientation('system')).toBe('system');
    expect(normalizePwaOrientation('portrait')).toBe('portrait');
    expect(normalizePwaOrientation('landscape')).toBe('landscape');
  });
  test('returns fallback for unknown values', () => {
    expect(normalizePwaOrientation('upside-down')).toBe('system');
    expect(normalizePwaOrientation(null)).toBe('system');
  });
});
