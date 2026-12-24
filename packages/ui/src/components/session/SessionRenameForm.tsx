import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { isIMECompositionEvent } from '@/lib/ime';
import { cn } from '@/lib/utils';
import { useSessionUIStore } from '@/sync/session-ui-store';

const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50';

/** Enter, the check mark or a press elsewhere saves; Escape and the cross do not. */
export const SessionRenameForm: React.FC<{ sessionId: string; title: string; className?: string; onDone: () => void }> = ({ sessionId, title, className, onDone }) => {
  const [draft, setDraft] = React.useState(title);
  const formRef = React.useRef<HTMLFormElement>(null);
  const savingRef = React.useRef(false);
  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    const next = draft.trim();
    try {
      if (next && next !== title) await useSessionUIStore.getState().updateSessionTitle(sessionId, next);
    } catch (error) {
      console.warn('[session-rename] rename failed', error);
      toast.error('Could not rename the session');
    }
    onDone();
  };
  const saveRef = React.useRef(save);
  saveRef.current = save;
  React.useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      if (!formRef.current?.contains(event.target as Node)) void saveRef.current();
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  return (
    <form
      ref={formRef}
      data-session-rename-form={sessionId}
      className={cn('flex min-w-0 flex-1 items-center gap-2', className)}
      onPointerDown={(event) => event.stopPropagation()}
      onSubmit={(event) => { event.preventDefault(); void save(); }}
    >
      <input
        autoFocus
        value={draft}
        placeholder="Rename"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape' && !isIMECompositionEvent(event)) onDone();
        }}
        className="min-w-0 flex-1 bg-transparent typography-ui-label text-foreground outline-none placeholder:text-muted-foreground"
      />
      <button type="submit" aria-label="Save session name" title="Save session name" className={cn('shrink-0 text-muted-foreground hover:text-foreground', focusRing)}>
        <Icon name="check" className="size-4" />
      </button>
      <button type="button" onClick={onDone} aria-label="Cancel renaming session" title="Cancel renaming session" className={cn('shrink-0 text-muted-foreground hover:text-foreground', focusRing)}>
        <Icon name="close" className="size-4" />
      </button>
    </form>
  );
};
