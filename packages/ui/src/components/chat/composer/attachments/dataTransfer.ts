/** Data type marking a drag that started in PiChamber's own file tree. */
export const INTERNAL_FILE_PATH_TYPE = 'application/x-pichamber-file-path';

/**
 * Whether a drag brings files or a row of the file tree. Read from the types,
 * since the contents are unreadable until the drop. A dragged link or text is
 * left to the editor, which inserts it.
 */
export const carriesFiles = ({ types, files }: DataTransfer): boolean =>
  files?.length > 0 || Array.from(types ?? []).some((type) => type.toLowerCase() === 'files' || type === INTERNAL_FILE_PATH_TYPE);

/** The files of a drop. Some browsers only list them as items. */
export function collectDroppedFiles({ files, items }: DataTransfer): File[] {
  if (files?.length > 0) return Array.from(files);
  return Array.from(items ?? []).flatMap((item) => (item.kind === 'file' ? item.getAsFile() : null) ?? []);
}
