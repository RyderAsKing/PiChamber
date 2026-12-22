import React from 'react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { onSubmitChord } from '@/lib/submitChord';

const COMMENT_FIELD_MAX_HEIGHT = 240;

/**
 * The comment field and its buttons: grows with the text, Ctrl/⌘+Enter posts.
 * Everything locks while `busy`.
 */
export const GitHubCommentForm: React.FC<{
  label: string;
  draft: string;
  onDraftChange: (value: string) => void;
  busy: 'comment' | 'follow-up' | null;
  error: string | null;
  /** Post and close or reopen, in one press. */
  followUp: { label: string; busyLabel: string; onRun: () => void } | null;
  onSubmit: () => void;
}> = ({ label, draft, onDraftChange, busy, error, followUp, onSubmit }) => {
  const fieldRef = React.useRef<HTMLTextAreaElement>(null);
  const [multiline, setMultiline] = React.useState(false);

  // Grow with the draft like the chat composer, capped at ~10 lines; the
  // textarea scrolls beyond that.
  React.useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    field.style.height = '0px';
    field.style.height = `${Math.min(field.scrollHeight, COMMENT_FIELD_MAX_HEIGHT)}px`;
    // The buttons sit beside a single line, and at the bottom of more.
    const { lineHeight, paddingTop, paddingBottom } = getComputedStyle(field);
    const text = field.scrollHeight - (Number.parseFloat(paddingTop) || 0) - (Number.parseFloat(paddingBottom) || 0);
    setMultiline(text > (Number.parseFloat(lineHeight) || 20) * 1.5);
  }, [draft]);

  const empty = draft.trim().length === 0;
  const locked = busy !== null;

  return (
    <form
      className="flex flex-col gap-2 border-t border-border/60 pt-5"
      aria-label={label}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div className={`flex ${multiline ? 'items-end' : 'items-center'} gap-1.5 rounded-md border border-border bg-[var(--surface-elevated)] py-1 pr-1 focus-within:border-[var(--interactive-focus-ring)]`}>
        <Textarea
          simple
          ref={fieldRef}
          rows={1}
          value={draft}
          placeholder="Leave a comment (⌘↩)"
          aria-label={label}
          disabled={locked}
          onChange={(event) => onDraftChange(event.target.value)}
          outerClassName="min-w-0 flex-1"
          className="min-h-0 w-full resize-none overflow-y-auto border-0 bg-transparent px-2.5 py-1 typography-ui text-foreground shadow-none outline-none placeholder:text-muted-foreground focus-visible:ring-0"
          onKeyDown={(event) => onSubmitChord(event, () => { if (!empty && !locked) onSubmit(); })}
        />
        {!empty && followUp ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={locked}
            onClick={followUp.onRun}
          >
            {busy === 'follow-up' ? followUp.busyLabel : followUp.label}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="default"
          size="xs"
          disabled={empty || locked}
          onClick={onSubmit}
        >
          {busy === 'comment' ? 'Posting…' : 'Comment'}
        </Button>
      </div>
      {error ? (
        <p className="typography-micro text-[var(--status-error)]" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
};
