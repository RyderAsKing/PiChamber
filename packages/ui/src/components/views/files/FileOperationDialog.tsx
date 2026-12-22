import React from 'react';

import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { isFileRevisionConflict } from '@/lib/api/files-errors';
import type { FilesAPI } from '@/lib/api/types';
import { useUIStore } from '@/stores/useUIStore';
import { discardEdits, findUnsavedFile } from './fileDocument';
import { getFileName, getParentFolder, joinPath } from './filesViewModel';
import { errorMessage } from '@/lib/errorMessage';

/** `path` is the folder to create in, or what to rename or delete. */
export type FileOperation = { kind: 'createFile' | 'createFolder' | 'rename' | 'delete'; path: string };

const TITLES = { createFile: 'Create file', createFolder: 'Create folder', rename: 'Rename', delete: 'Delete' };

const describe = ({ kind, path }: FileOperation): string => {
  switch (kind) {
    case 'createFile': return `Create a new file in ${path}`;
    case 'createFolder': return `Create a new folder in ${path}`;
    case 'rename': return `Rename ${getFileName(path)}`;
    case 'delete': return `Are you sure you want to delete ${getFileName(path)}? This action cannot be undone.`;
  }
};

/** Does it, and returns the folder whose listing changed with what to say. */
const run = async (files: FilesAPI, root: string, { kind, path }: FileOperation, name: string) => {
  if (kind === 'createFile') {
    try {
      // Expecting no file keeps one that is there, or is made at the same time.
      await files.writeFile(joinPath(path, name), '', { expectedRevision: null });
    } catch (error) {
      if (isFileRevisionConflict(error)) throw new Error('File already exists');
      throw error;
    }
    return { changed: path, message: 'File created' };
  }
  if (kind === 'createFolder') {
    await files.createDirectory(joinPath(path, name));
    return { changed: path, message: 'Folder created' };
  }
  const changed = getParentFolder(path);
  if (kind === 'rename') {
    const unsaved = findUnsavedFile(root, path);
    if (unsaved) throw new Error(`Save your edits to ${getFileName(unsaved)} before renaming it`);
    await files.rename(path, joinPath(changed, name));
  } else {
    await files.delete(path);
    discardEdits(root, path);
  }
  useUIStore.getState().closeFiles(root, path);
  return { changed, message: kind === 'rename' ? 'Renamed successfully' : 'Deleted successfully' };
};

type FormProps = {
  root: string;
  operation: FileOperation;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onChanged: (folder: string) => void;
  onClose: () => void;
};

const OperationForm: React.FC<FormProps> = ({ root, operation, inputRef, onChanged, onClose }) => {
  const { files } = useRuntimeAPIs();
  const { kind } = operation;
  const [name, setName] = React.useState(kind === 'rename' ? getFileName(operation.path) : '');
  const [busy, setBusy] = React.useState(false);
  const canSubmit = !busy && (kind === 'delete' || name.trim() !== '');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    try {
      const { changed, message } = await run(files, root, operation, name.trim());
      toast.success(message);
      onChanged(changed);
      onClose();
    } catch (error) {
      toast.error(errorMessage(error, 'Operation failed'));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="contents">
      <DialogHeader>
        <DialogTitle>{TITLES[kind]}</DialogTitle>
        <DialogDescription>{describe(operation)}</DialogDescription>
      </DialogHeader>
      {kind === 'delete' ? null : (
        <Input
          ref={inputRef}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={kind === 'rename' ? 'New name' : 'Name'}
          aria-label={kind === 'rename' ? 'New name' : 'Name'}
          className="my-4"
        />
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button type="submit" variant={kind === 'delete' ? 'destructive' : 'default'} disabled={!canSubmit}>
          {busy ? <WorkingMark className="size-4" /> : kind === 'delete' ? 'Delete' : 'Confirm'}
        </Button>
      </DialogFooter>
    </form>
  );
};

/** Asks for the name, or for a yes, and changes the files. A failure keeps it open to try again. */
export const FileOperationDialog: React.FC<Omit<FormProps, 'operation' | 'inputRef'> & { open: boolean; operation: FileOperation | null }> = ({
  open, operation, ...form
}) => {
  const inputRef = React.useRef<HTMLInputElement>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) form.onClose(); }}>
      <DialogContent initialFocus={inputRef}>
        {operation ? <OperationForm {...form} operation={operation} inputRef={inputRef} /> : null}
      </DialogContent>
    </Dialog>
  );
};
