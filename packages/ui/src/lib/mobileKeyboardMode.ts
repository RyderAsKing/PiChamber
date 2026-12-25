import { getSafeStorage } from '@/stores/utils/safeStorage';
import { MOBILE_KEYBOARD_MODE_STORAGE_KEY } from './pwaKeys';

export type MobileKeyboardMode = 'native' | 'resize-content';

const normalizeMobileKeyboardMode = (value: unknown): MobileKeyboardMode => (
  value === 'native' ? 'native' : 'resize-content'
);

export const getStoredMobileKeyboardMode = (): MobileKeyboardMode => (
  normalizeMobileKeyboardMode(getSafeStorage().getItem(MOBILE_KEYBOARD_MODE_STORAGE_KEY))
);

/** `index.html` reads the stored mode before the bundle loads; the default is stored as no key. */
export const setStoredMobileKeyboardMode = (value: unknown): void => {
  const mode = normalizeMobileKeyboardMode(value);
  if (mode === 'resize-content') {
    getSafeStorage().removeItem(MOBILE_KEYBOARD_MODE_STORAGE_KEY);
  } else {
    getSafeStorage().setItem(MOBILE_KEYBOARD_MODE_STORAGE_KEY, mode);
  }
};
