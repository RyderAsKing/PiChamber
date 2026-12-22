import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { getSafeStorage } from '@/stores/utils/safeStorage';

/**
 * Reopens the last folder. The home folder is intentionally NOT restored here:
 * its stored value is only a boot-time cache that the directory store already
 * started from. Replaying it would save a possibly stale home back into the
 * settings, over the answer initializeHomeDirectory gets on every startup.
 */
export const applyPersistedDirectoryPreferences = (): void => {
  const savedDirectory = getSafeStorage().getItem('lastDirectory');
  if (savedDirectory) {
    useDirectoryStore.getState().setDirectory(savedDirectory);
  }
};
