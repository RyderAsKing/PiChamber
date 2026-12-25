import React from 'react';
import { Button } from '@/components/ui/button';
import { WorkingMark } from '@/components/ui/WorkingMark';

/** Asks before something that is hard to undo, in place of the buttons that started it. */
export const ConfirmRow: React.FC<{
  question: string;
  confirmLabel?: string;
  isWorking: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ question, confirmLabel = 'Confirm', isWorking, onConfirm, onCancel }) => (
  <div className="flex w-full items-center gap-2">
    <span className="min-w-0 flex-1 typography-meta text-muted-foreground">{question}</span>
    <Button variant="destructive" size="xs" className="h-6 shrink-0" disabled={isWorking} onClick={onConfirm}>
      {isWorking ? <WorkingMark size="sm" className="size-3" /> : null}
      {confirmLabel}
    </Button>
    <Button variant="ghost" size="xs" className="h-6 shrink-0" disabled={isWorking} onClick={onCancel}>Cancel</Button>
  </div>
);
