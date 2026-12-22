import { getProjectDisplayLabel } from '@/lib/projectDisplayLabel';
import { isGlobalSessionDirectory } from '@/sync/global-session-directory';

/**
 * The project a session belongs to, as the sidebar names it. A session in the
 * home folder belongs to none, unless the home folder is itself a project.
 */
export const getHeaderLocationLabel = (
  project: { path: string; label?: string } | null,
  directory: string,
  homeDirectory: string | null | undefined,
): string | null => {
  if (!project) return null;
  const isHomeSession = isGlobalSessionDirectory(directory, homeDirectory);
  return isHomeSession && !isGlobalSessionDirectory(project.path, homeDirectory) ? null : getProjectDisplayLabel(project);
};
