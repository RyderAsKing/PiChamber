import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { SettingsFieldRow, SettingsSection } from '@/components/sections/shared/SettingsSection';
import { expandHome, isWholePath } from '@/components/session/addFolderPaths';
import { pickWithSystemDialog } from '@/components/session/useDirectoryBrowser';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorMessage } from '@/lib/errorMessage';
import { getFilesystemHome } from '@/lib/fsApi';
import { updateDesktopSettings } from '@/lib/persistence';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { useUIStore } from '@/stores/useUIStore';

const DefaultProjectsFolderRow: React.FC<{ server: string }> = ({ server }) => {
  const saved = useUIStore((state) => state.defaultProjectsDir);
  const [draft, setDraft] = React.useState<string | null>(null);
  const [home, setHome] = React.useState('');
  const [isBusy, setBusy] = React.useState(false);

  React.useEffect(() => {
    let isCurrent = true;
    void getFilesystemHome().then((path) => { if (isCurrent) setHome(path ?? ''); });
    return () => { isCurrent = false; };
  }, []);

  const value = draft ?? saved ?? '';
  const folder = expandHome(value.trim(), home);
  const isChanged = draft !== null && (folder || null) !== saved;

  const save = async (path: string | null) => {
    // `code` would mean a folder inside wherever the server was started.
    if (path && !isWholePath(path)) {
      toast.error('Enter a full path, such as ~/code');
      return;
    }
    setBusy(true);
    await updateDesktopSettings({ defaultProjectsDir: path });
    if (getRuntimeKey() !== server) return;
    setBusy(false);
    // The server's answer updates the store. If it did not take the value (the
    // request failed, or an older server ignored it), what was typed stays.
    const isSaved = useUIStore.getState().defaultProjectsDir === path;
    setDraft(isSaved ? null : path ?? '');
    if (!isSaved) toast.error('Couldn’t save the default projects folder');
  };

  const browse = async () => {
    setBusy(true);
    try {
      const path = await pickWithSystemDialog(folder);
      // A picked path belongs to the server the picker opened for.
      if (path && getRuntimeKey() === server) await save(path);
    } catch (error) {
      toast.error('Couldn’t pick a folder', { description: errorMessage(error, 'Unknown error occurred.') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsFieldRow label="Directory">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={value}
          readOnly={isBusy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || !isChanged || isBusy) return;
            event.preventDefault();
            void save(folder || null);
          }}
          placeholder={home || '~/'}
          aria-label="Default projects folder"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="h-8 w-[20rem] max-w-full rounded-md px-3 font-mono"
        />
        <Button variant="outline" size="sm" onClick={() => void browse()} disabled={isBusy}>
          <Icon name="folder-6" className="size-4" aria-hidden />
          {'Browse'}
        </Button>
        {isChanged ? (
          <Button variant="solid" size="sm" onClick={() => void save(folder || null)} disabled={isBusy}>{'Save'}</Button>
        ) : saved ? (
          <Button variant="ghost" size="sm" onClick={() => void save(null)} disabled={isBusy}>{'Clear'}</Button>
        ) : null}
      </div>
    </SettingsFieldRow>
  );
};

/**
 * The folder Add folder starts in. It is a path on the server, so it is saved
 * there and every device connected to it starts in the same place.
 */
export const DefaultProjectsFolderSection: React.FC = () => {
  // A path typed for one server means nothing on the next.
  const server = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeKey);
  return (
    <SettingsSection
      title="Default projects folder"
      info="Add folder starts here instead of your home folder. Saved on the server, so every device connected to it uses the same folder."
      settingsItem="projects.default-folder"
    >
      <DefaultProjectsFolderRow key={server} server={server} />
    </SettingsSection>
  );
};
