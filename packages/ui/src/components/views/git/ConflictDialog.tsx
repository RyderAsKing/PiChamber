import React from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useLastRequest } from '@/hooks/useLastRequest';
import { useLoaded } from '@/hooks/useLoaded';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import type { MergeConflictDetails } from '@/lib/api/types';
import { attachContext, contextFile, useInputStore } from '@/sync/input-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { GitConflict, IntegrateOperation } from './BranchUpdate';

/** What Pi is asked, and the attachment that tells it about the conflicts. */
const describeConflict = (operation: IntegrateOperation, directory: string, details: MergeConflictDetails) => ({
  prompt: `Investigate the ${operation} conflicts and concisely report the intended resolution strategy without making modifications. Wait for confirmation before resolving, staging, or continuing the ${operation}. Preserve the intent of changes from ${details.headInfo || (operation === 'merge' ? 'MERGE_HEAD' : 'REBASE_HEAD')}.`,
  filename: `${operation}-conflicts.md`,
  context: `Git ${operation} operation is in progress with conflicts.
- Directory: ${directory}
- Operation: ${operation}
- Head Info: ${details.headInfo || 'N/A'}

Inspect each conflicted file and both sides of every conflict. Report a concise per-file resolution strategy and any assumptions or tradeoffs. Wait for explicit user confirmation before editing, staging, or running ${operation === 'merge' ? 'git commit --no-edit' : 'git rebase --continue'}. After confirmation, remove all conflict markers, preserve intent from both sides, verify syntax, and complete the ${operation}.

${operation} conflict context (JSON)
${JSON.stringify({ directory, ...details }, null, 2)}`,
});

interface ConflictProps {
  conflict: GitConflict;
  directory: string;
  onAbort: (operation: IntegrateOperation) => void;
  onClose: () => void;
}

const Conflict: React.FC<ConflictProps> = ({ conflict: { operation, files }, directory, onAbort, onClose }) => {
  const { git } = useRuntimeAPIs();
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const { data: details, error } = useLoaded(React.useMemo(() => () => git.getConflictDetails(directory), [directory, git]));
  const name = operation === 'merge' ? 'Merge' : 'Rebase';
  const shownFiles = details?.unmergedFiles ?? files;

  const resolve = (where: 'new' | 'current') => {
    if (!details) return;
    const { prompt, filename, context } = describeConflict(operation, directory, details);
    if (where === 'new') {
      useSessionUIStore.getState().openNewSessionDraft({ directoryOverride: directory, initialPrompt: prompt, files: [contextFile(filename, context)] });
    } else {
      useInputStore.getState().setPendingInputText(prompt, 'replace');
      attachContext(filename, context);
    }
    onClose();
  };

  return (
    <div className="flex flex-col gap-4 overflow-hidden">
      <DialogHeader>
        <DialogTitle>{`${name} conflicts detected`}</DialogTitle>
        <DialogDescription>{`Resolve the ${operation} conflicts to continue.`}</DialogDescription>
      </DialogHeader>
      {error ? <p className="break-words typography-meta text-status-error">{`Failed to load conflict details: ${error}`}</p> : null}
      {!details && !error ? (
        <p className="flex items-center justify-center gap-2 py-4 typography-meta text-muted-foreground"><WorkingMark className="size-4" />Loading conflict details...</p>
      ) : null}
      {shownFiles.length > 0 ? (
        <div>
          <p className="mb-2 flex items-center justify-between typography-meta text-muted-foreground">
            <span>Conflicted files:</span>
            <span>{shownFiles.length}</span>
          </p>
          <ul className="max-h-40 space-y-1 overflow-y-auto overflow-x-hidden rounded-lg bg-surface-elevated p-3">
            {shownFiles.map((file) => <li key={file} className="truncate font-mono typography-micro text-foreground" title={file}>{file}</li>)}
          </ul>
        </div>
      ) : null}
      {details?.headInfo ? (
        <div>
          <p className="mb-1 typography-meta text-muted-foreground">HEAD information:</p>
          <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-surface-elevated p-3 font-mono typography-code text-foreground">{details.headInfo}</p>
        </div>
      ) : null}
      <div className="flex flex-col gap-2 pt-2">
        <Button variant="default" onClick={() => resolve('new')} disabled={!details} className="w-full">Resolve in new session</Button>
        <Button variant="outline" onClick={() => resolve('current')} disabled={!details || !currentSessionId} className="w-full">Resolve in current session</Button>
        <div className="flex gap-2 pt-1">
          <Button variant="ghost" size="sm" onClick={onClose} className="flex-1">Continue later</Button>
          <Button
            variant="destructive"
            size="sm"
            onClick={() => {
              onClose();
              onAbort(operation);
            }}
            className="flex-1"
          >
            {`Abort ${name}`}
          </Button>
        </div>
      </div>
    </div>
  );
};

export const ConflictDialog: React.FC<Omit<ConflictProps, 'conflict'> & { conflict: GitConflict | null }> = ({ conflict, ...props }) => {
  const shown = useLastRequest(conflict);
  return (
    <Dialog open={conflict !== null} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-md">
        {shown ? <Conflict conflict={shown} {...props} /> : null}
      </DialogContent>
    </Dialog>
  );
};
