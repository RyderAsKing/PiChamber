import { describe, expect, test } from 'bun:test';

import { isPreviewElementMetadata } from './previewTypes';
import {
  getPreviewTargetErrorCode,
  getPreviewTargetRecoveryAction,
  PREVIEW_TARGET_ERROR_HEADER,
} from './proxy-response';

test('a picked element is refused unless every part that is read later is there', () => {
  const element = {
    tag: 'a', text: '', selector: 'a', path: 'a', bounds: { x: 0, y: 0, width: 1, height: 1 }, center: { x: 0, y: 0 },
    attributes: {}, computedStyle: {}, ancestry: [{ tag: 'a', selectorPart: 'a' }],
  };
  expect(isPreviewElementMetadata(element)).toBe(true);
  for (const wrong of [{ text: 1 }, { bounds: { x: 0 } }, { center: null }, { attributes: { href: 1 } }, { computedStyle: null }, { ancestry: [null] }]) {
    expect(isPreviewElementMetadata({ ...element, ...wrong })).toBe(false);
  }
});

describe('preview proxy response classification', () => {
  test('recognizes proxy-owned target failures', () => {
    for (const code of ['missing', 'expired', 'invalid-token'] as const) {
      const headers = new Headers({ [PREVIEW_TARGET_ERROR_HEADER]: code });
      expect(getPreviewTargetErrorCode(headers)).toBe(code);
    }
  });

  test('does not classify ordinary upstream responses as target failures', () => {
    expect(getPreviewTargetErrorCode(new Headers())).toBeNull();
    expect(getPreviewTargetErrorCode(new Headers({ [PREVIEW_TARGET_ERROR_HEADER]: 'unknown' }))).toBeNull();
    expect(getPreviewTargetRecoveryAction(new Headers(), false)).toBe('none');
  });

  test('bounds automatic target recovery to one registration retry', () => {
    const headers = new Headers({ [PREVIEW_TARGET_ERROR_HEADER]: 'expired' });
    expect(getPreviewTargetRecoveryAction(headers, false)).toBe('retry-registration');
    expect(getPreviewTargetRecoveryAction(headers, true)).toBe('stop-retrying');
  });
});
