import React from 'react';

import { Icon } from '@/components/icon/Icon';
import {
  SettingsFieldRow,
  SettingsSection,
} from '@/components/sections/shared/SettingsSection';
import { expandHomePath, isFullPath } from '@/components/session/directoryExplorerPaths';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useFileSystemAccess } from '@/hooks/useFileSystemAccess';
import { canRequestNativeDirectoryAccess, requestDirectoryAccess } from '@/lib/desktop';
import { getFilesystemHome, pickLocalDirectory } from '@/lib/fsApi';
import { updateDesktopSettings } from '@/lib/persistence';
import { getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { useUIStore } from '@/stores/useUIStore';

/**
 * The folder Add folder starts in. It is a path on the server, so it is saved
 * there and every device connected to it starts in the same place.
 */
export const DefaultProjectsFolderSection: React.FC = () => {
  const savedDir = useUIStore((state) => state.defaultProjectsDir);
  const { startAccessing } = useFileSystemAccess();
  const [draft, setDraft] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<'picking' | 'saving' | null>(null);

  const [homeDirectory, setHomeDirectory] = React.useState('');

  // A path typed for one server means nothing on the next, and the home folder
  // is that server's.
  React.useEffect(() => {
    let cancelled = false;
    const loadHome = async () => {
      const generation = getRuntimeEndpointGeneration();
      const home = await getFilesystemHome();
      if (!cancelled && getRuntimeEndpointGeneration() === generation) setHomeDirectory(home ?? '');
    };
    void loadHome();
    const unsubscribe = subscribeRuntimeEndpointChanged(() => {
      setDraft(null);
      setHomeDirectory('');
      void loadHome();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const displayedValue = draft ?? savedDir ?? '';
  const trimmedValue = displayedValue.trim();
  const targetPath = expandHomePath(trimmedValue, homeDirectory);
  const isDirty = draft !== null && (targetPath || null) !== savedDir;

  const save = React.useCallback(async (path: string | null) => {
    const value = path?.trim() || null;
    // `code` would mean a folder inside wherever the server was started.
    if (value !== null && !isFullPath(value)) {
      toast.error('Enter a full path, such as ~/code');
      return;
    }
    const generation = getRuntimeEndpointGeneration();
    setBusy('saving');
    // Not `immediate`: that skips the wait for the startup settings load, whose
    // older answer could then replace this one.
    await updateDesktopSettings({ defaultProjectsDir: value });
    setBusy(null);
    if (getRuntimeEndpointGeneration() !== generation) return;
    // The server's answer updates the store. If it did not take the value (the
    // request failed, or an older server ignored the field), keep the draft.
    if (useUIStore.getState().defaultProjectsDir !== value) {
      setDraft(value ?? '');
      toast.error("Couldn't save the default projects folder");
      return;
    }
    setDraft(null);
  }, []);

  const handleBrowse = React.useCallback(async () => {
    const generation = getRuntimeEndpointGeneration();
    setBusy('picking');
    try {
      let pickedPath: string;
      if (canRequestNativeDirectoryAccess()) {
        const result = await requestDirectoryAccess(targetPath);
        if (!result.success || !result.path) {
          if (result.error && result.error !== 'Directory selection cancelled') {
            toast.error('Failed to select directory', { description: result.error });
          }
          return;
        }
        pickedPath = result.path;
      } else {
        const picked = await pickLocalDirectory(targetPath);
        if (picked.status === 'cancelled') return;
        if (picked.status !== 'picked') {
          toast.error("Couldn't open a folder picker", { description: picked.error });
          return;
        }
        pickedPath = picked.path;
      }

      const access = await startAccessing(pickedPath);
      // The picked path belongs to the server the picker opened for.
      if (getRuntimeEndpointGeneration() !== generation) return;
      if (!access.success) {
        toast.error('Failed to open directory', {
          description: access.error || 'Desktop could not grant file access.',
        });
        return;
      }
      await save(pickedPath);
    } catch (error) {
      toast.error('Failed to select directory', {
        description: error instanceof Error ? error.message : 'Unknown error occurred.',
      });
    } finally {
      setBusy(null);
    }
  }, [save, startAccessing, targetPath]);

  return (
    <SettingsSection
      title="Default projects folder"
      info={'Add folder starts here instead of your home folder. Saved on the server, so every device connected to it uses the same folder.'}
      settingsItem="projects.default-folder"
    >
      <SettingsFieldRow label="Directory">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={displayedValue}
            readOnly={busy !== null}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isDirty && busy === null) {
                event.preventDefault();
                void save(targetPath);
              }
            }}
            placeholder={homeDirectory || '~/'}
            aria-label="Default projects folder"
            className="h-8 w-[20rem] max-w-full rounded-md px-3 font-mono"
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleBrowse()}
            disabled={busy !== null}
          >
            <Icon name="folder-6" className="size-4" aria-hidden />
            {'Browse'}
          </Button>
          {isDirty ? (
            <Button variant="solid" size="sm" onClick={() => void save(targetPath)} disabled={busy !== null}>
              {'Save'}
            </Button>
          ) : savedDir ? (
            <Button variant="ghost" size="sm" onClick={() => void save(null)} disabled={busy !== null}>
              {'Clear'}
            </Button>
          ) : null}
        </div>
      </SettingsFieldRow>
    </SettingsSection>
  );
};
