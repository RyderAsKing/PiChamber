import { applyPersistedDirectoryPreferences } from '@/lib/directoryPersistence';
import { syncDesktopSettings } from '@/lib/persistence';
import { startSettingsSync } from '@/lib/settingsSync';
import { startTypographyWatcher } from '@/lib/typographyWatcher';

/** Loads and applies the saved settings, then keeps them in step. Never rejects. */
export const loadPreferences = async (prepare?: () => Promise<unknown>): Promise<void> => {
  try {
    await prepare?.();
    await Promise.all([syncDesktopSettings(), applyPersistedDirectoryPreferences()]);
  } catch (error) {
    console.error('Loading the settings failed:', error);
  }
  startSettingsSync();
  startTypographyWatcher();
};
