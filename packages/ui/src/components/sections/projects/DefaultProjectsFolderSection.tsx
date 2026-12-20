import React from 'react';

import { Icon } from '@/components/icon/Icon';
import {
  SettingsFieldRow,
  SettingsSection,
} from '@/components/sections/shared/SettingsSection';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useFileSystemAccess } from '@/hooks/useFileSystemAccess';
import { canRequestNativeDirectoryAccess, requestDirectoryAccess } from '@/lib/desktop';
import { pickLocalDirectory } from '@/lib/fsApi';
import { useUIStore } from '@/stores/useUIStore';

const SECTION_INFO = 'Starts the Add folder dialog in this directory and lets Command Palette (Ctrl+P) fuzzy-search its subfolders. Folders are not added or trusted until you open one.';

export const DefaultProjectsFolderSection: React.FC = () => {
  const savedDir = useUIStore((state) => state.defaultProjectsDir);
  const setDefaultProjectsDir = useUIStore((state) => state.setDefaultProjectsDir);
  const { startAccessing } = useFileSystemAccess();
  const [draft, setDraft] = React.useState<string | null>(null);
  const [isPicking, setIsPicking] = React.useState(false);

  const displayedValue = draft ?? savedDir ?? '';
  const trimmedDraft = displayedValue.trim();
  const isDirty = draft !== null && (trimmedDraft || null) !== (savedDir ?? null);

  const handleSave = React.useCallback(() => {
    setDefaultProjectsDir(trimmedDraft || null);
    setDraft(null);
  }, [setDefaultProjectsDir, trimmedDraft]);

  const handleClear = React.useCallback(() => {
    setDefaultProjectsDir(null);
    setDraft(null);
  }, [setDefaultProjectsDir]);

  const handleBrowse = React.useCallback(async () => {
    if (isPicking) return;
    setIsPicking(true);
    try {
      let pickedPath: string | null = null;
      if (canRequestNativeDirectoryAccess()) {
        const result = await requestDirectoryAccess(trimmedDraft);
        if (!result.success || !result.path) {
          if (result.error && result.error !== 'Directory selection cancelled') {
            toast.error('Failed to select directory', { description: result.error });
          }
          return;
        }
        pickedPath = result.path;
      } else {
        const picked = await pickLocalDirectory(trimmedDraft || undefined);
        if (picked.status === 'cancelled') return;
        if (picked.status !== 'picked') {
          toast.error("Couldn't open a folder picker", { description: picked.error });
          return;
        }
        pickedPath = picked.path;
      }

      const access = await startAccessing(pickedPath);
      if (!access.success) {
        toast.error('Failed to open directory', {
          description: access.error || 'Desktop could not grant file access.',
        });
        return;
      }
      setDefaultProjectsDir(pickedPath);
      setDraft(null);
    } catch (error) {
      toast.error('Failed to select directory', {
        description: error instanceof Error ? error.message : 'Unknown error occurred.',
      });
    } finally {
      setIsPicking(false);
    }
  }, [isPicking, setDefaultProjectsDir, startAccessing, trimmedDraft]);

  return (
    <SettingsSection
      title="Default projects folder"
      info={SECTION_INFO}
      settingsItem="projects.default-folder"
    >
      <SettingsFieldRow label="Directory">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={displayedValue}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isDirty) {
                event.preventDefault();
                handleSave();
              }
            }}
            placeholder="~/"
            aria-label="Default projects folder"
            className="h-9 w-[20rem] max-w-full font-mono"
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleBrowse()}
            disabled={isPicking}
          >
            <Icon name="folder-6" className="size-4" aria-hidden />
            {'Browse'}
          </Button>
          {isDirty ? (
            <Button variant="solid" size="sm" onClick={handleSave}>
              {'Save'}
            </Button>
          ) : null}
          {savedDir || draft ? (
            <Button variant="ghost" size="sm" onClick={handleClear}>
              {'Clear'}
            </Button>
          ) : null}
        </div>
      </SettingsFieldRow>
    </SettingsSection>
  );
};
