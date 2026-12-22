import React from 'react';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { FileDocument, FileState } from './fileDocument';
import { getDisplayPath } from './filesViewModel';

const MAX_SHOWN = 4000;

const Version: React.FC<{ title: string; text: string }> = ({ title, text }) => (
  <div>
    <div className="typography-meta text-muted-foreground">{title}</div>
    <pre className="mt-1 max-h-28 overflow-auto rounded-md bg-[var(--surface-subtle)] p-2 text-xs whitespace-pre-wrap break-words">
      {text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}\n\n… truncated …` : text}
    </pre>
  </div>
);

/**
 * The file changed on disk under the user's edits: keep one version or the
 * other, or look at both first. Closing it decides nothing and keeps the edits.
 */
export const FileSaveConflictDialog: React.FC<{ document: FileDocument; file: FileState }> = ({ document, file }) => {
  const [comparing, setComparing] = React.useState(false);
  const { conflict, saving } = file;
  if (!conflict) return null;
  const { deleted, onDisk } = conflict;
  const name = getDisplayPath(document.root, document.path);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) document.closeConflict(); }}>
      <DialogContent showCloseButton={false} className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{deleted ? 'File deleted on disk' : 'File changed on disk'}</DialogTitle>
          <DialogDescription>
            {deleted
              ? `“${name}” was deleted since you opened it. Your edits are preserved. Discard them, or overwrite to recreate the file.`
              : `“${name}” changed since you opened it. Your edits are preserved. Reload to discard them and load the current version, or overwrite to keep your edits.`}
          </DialogDescription>
        </DialogHeader>
        {comparing && onDisk !== null ? (
          <div className="grid max-h-64 grid-cols-1 gap-2 overflow-auto py-2">
            <Version title="Current version on disk" text={onDisk} />
            <Version title="Your edits" text={file.draft} />
          </div>
        ) : null}
        <DialogFooter className="flex flex-wrap gap-2">
          {!deleted && onDisk !== null ? (
            <Button variant="outline" onClick={() => setComparing(!comparing)} disabled={saving}>
              {comparing ? 'Hide compare' : 'Compare'}
            </Button>
          ) : null}
          <Button variant="outline" onClick={() => void document.discard()} disabled={saving}>
            {deleted ? 'Discard edits' : 'Reload'}
          </Button>
          <Button variant="destructive" onClick={() => void document.save({ overwrite: true })} disabled={saving}>
            {saving ? 'Working…' : 'Overwrite'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
