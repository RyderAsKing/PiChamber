import { isGlobalSessionDirectory } from '@/sync/global-session-directory';

type HeaderOpenDirectoryOptions = {
  sessionDirectory: string;
  draftDirectory: string;
  isNewSessionDraftOpen: boolean;
};

type HeaderLocationOptions = {
  activeProjectLabel: string | null;
  activeProjectPath?: string | null;
  openDirectory: string;
  homeDirectory?: string | null;
};

export const getHeaderOpenDirectory = ({
  sessionDirectory,
  draftDirectory,
  isNewSessionDraftOpen,
}: HeaderOpenDirectoryOptions): string => (
  isNewSessionDraftOpen ? draftDirectory : sessionDirectory
);

export const getHeaderLocationLabel = ({
  activeProjectLabel,
  activeProjectPath,
  openDirectory,
  homeDirectory,
}: HeaderLocationOptions): string | null => {
  // A home session has no folder unless the active project is registered at home.
  if (
    isGlobalSessionDirectory(openDirectory, homeDirectory)
    && !isGlobalSessionDirectory(activeProjectPath, homeDirectory)
  ) {
    return null;
  }
  return activeProjectLabel;
};
