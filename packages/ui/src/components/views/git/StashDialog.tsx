import React from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { toast } from '@/components/ui';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useLastRequest } from '@/hooks/useLastRequest';
import { errorMessage } from '@/lib/errorMessage';
import type { BranchUpdateRequest } from './BranchUpdate';

interface StashDialogProps {
  /** The merge or rebase that unsaved work is in the way of. */
  request: BranchUpdateRequest | null;
  /** Throws when nothing came of it, which leaves the dialog open to try again. */
  onConfirm: (request: BranchUpdateRequest, restoreAfter: boolean) => Promise<void>;
  onClose: () => void;
}

export const StashDialog: React.FC<StashDialogProps> = ({ request, onConfirm, onClose }) => {
  const [restoreAfter, setRestoreAfter] = React.useState(true);
  const [isWorking, setIsWorking] = React.useState(false);
  const shown = useLastRequest(request);
  if (!shown) return null;
  const { operation, branch } = shown;

  const confirm = async () => {
    setIsWorking(true);
    try {
      await onConfirm(shown, restoreAfter);
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    }
    setIsWorking(false);
  };

  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open && !isWorking) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Uncommitted changes</DialogTitle>
          <DialogDescription>{`Stash your local changes before starting the ${operation}.`}</DialogDescription>
        </DialogHeader>
        <div className="py-2">
          <p className="mb-3 typography-meta text-muted-foreground">This will:</p>
          <ol className="list-inside list-decimal space-y-1 typography-meta text-foreground">
            <li>Stash your uncommitted changes</li>
            <li>{operation === 'merge' ? 'Merge with' : 'Rebase onto'} <span className="font-mono text-primary">{branch}</span></li>
            {restoreAfter ? <li>Restore your stashed changes</li> : null}
          </ol>
        </div>
        <label className="flex cursor-pointer select-none items-center gap-2 py-2 typography-ui-label text-foreground">
          <Checkbox checked={restoreAfter} onChange={setRestoreAfter} disabled={isWorking} ariaLabel={`Restore stashed changes after ${operation}`} />
          {`Restore stashed changes after ${operation}`}
        </label>
        <DialogFooter className="gap-2">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={isWorking}>Cancel</Button>
          <Button variant="default" size="sm" onClick={() => void confirm()} disabled={isWorking}>
            {isWorking ? <WorkingMark className="size-4" /> : null}
            {isWorking ? 'Processing...' : operation === 'merge' ? 'Merge' : 'Rebase'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
