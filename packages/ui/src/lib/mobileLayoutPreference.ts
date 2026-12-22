import { getSafeStorage } from '@/stores/utils/safeStorage';

export type MobileLayoutPreference = 'default' | 'new';

const MOBILE_LAYOUT_PREFERENCE_KEY = 'pichamber-mobile-layout';

/** 'new' unless the user explicitly chose 'default', the "Old" layout. */
export const getStoredMobileLayoutPreference = (): MobileLayoutPreference => (
  getSafeStorage().getItem(MOBILE_LAYOUT_PREFERENCE_KEY) === 'default' ? 'default' : 'new'
);

export const setStoredMobileLayoutPreference = (value: MobileLayoutPreference): void => {
  getSafeStorage().setItem(MOBILE_LAYOUT_PREFERENCE_KEY, value);
};
