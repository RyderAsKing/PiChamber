import * as React from 'react';

import { AnsiText } from '@/components/chat/AnsiText';
import { focusChatInputIfOrphaned } from '@/components/chat/composer/editor/dom';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { isIMECompositionEvent } from '@/lib/ime';
import { stripAnsi } from '@/lib/pi/ansi';
import type { PiExtensionDialogPayload } from '@/lib/pi/protocol';
import { cn } from '@/lib/utils';
import { useQuestionDrawn } from '@/plugins/questions';
import { useDraftExtensionDialogs } from '@/plugins/useDraftRuntime';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { useSessionsNeedingInput } from '@/sync/sync-context';
import { ConfirmBody, FormBody, NoteInput, OptionList, TextBody, type DialogOption } from './extension/ExtensionDialogBody';
import { OtherSessionsNeedInput } from './extension/OtherSessionsNeedInput';
import { choiceAnswer, respondToExtensionDialog, type DialogAnswer } from './extensionDialogRespond';
import { firstPlainLine, splitDialogTitle } from './extensionDialogTitle';
import { resolveSelectKeyAction } from './extensionPromptKeys';

/** Seconds left of a request's time limit, or null without one. */
const useCountdown = (timeoutMs = 0): number | null => {
  const [left, setLeft] = React.useState(Math.ceil(timeoutMs / 1000));
  React.useEffect(() => {
    if (timeoutMs <= 0) return;
    const end = Date.now() + timeoutMs;
    const timer = setInterval(() => setLeft(Math.max(0, Math.ceil((end - Date.now()) / 1000))), 1000);
    return () => clearInterval(timer);
  }, [timeoutMs]);
  return timeoutMs > 0 ? left : null;
};

/** Whether the user is in the middle of writing something, which must keep the keys. */
const isWriting = (element: Element | null): boolean => {
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return element.value.trim() !== '';
  return element instanceof HTMLElement && element.isContentEditable && (element.textContent ?? '').trim() !== '';
};

const optionsOf = (request: PiExtensionDialogPayload): DialogOption[] => (request.method === 'choose'
  ? (request.choices ?? []).map(({ id, label, description }) => ({ value: id, label, description }))
  : (request.options ?? []).map((option) => ({ value: option, label: option })));

/** A dialog a Pi extension waits on (`ctx.ui.select`, `confirm`, `input`, `editor`, a form, or `pichamber.choose`). */
const DialogCard: React.FC<{ sessionId: string; request: PiExtensionDialogPayload; queueLength: number }> = ({ sessionId, request, queueLength }) => {
  const { method } = request;
  const [responding, setResponding] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [highlighted, setHighlighted] = React.useState(0);
  const [note, setNote] = React.useState('');
  // A plugin component in the chat draws this question beside what it is
  // about: fold to one line so the two do not repeat each other. Unfolds if
  // that component goes away; the header still opens the full question.
  const drawnInChat = useQuestionDrawn(request.requestId);
  const [collapsed, setCollapsed] = React.useState(drawnInChat);
  React.useEffect(() => setCollapsed(drawnInChat), [drawnInChat]);
  const secondsLeft = useCountdown(request.timeoutMs);
  const busy = React.useRef(false);
  const card = React.useRef<HTMLDivElement | null>(null);
  const id = React.useId();

  React.useEffect(() => {
    if (isWriting(document.activeElement)) return;
    (card.current?.querySelector<HTMLElement>('[data-dialog-text]') ?? card.current)?.focus();
  }, []);
  // Answered here, on another device, or out of time: the keys go back.
  React.useEffect(() => focusChatInputIfOrphaned, []);

  const answer = async (value: DialogAnswer) => {
    if (busy.current) return;
    busy.current = true;
    setResponding(true);
    setFailed(false);
    try {
      await respondToExtensionDialog(sessionId, request.requestId, value);
    } catch {
      setFailed(true);
    } finally {
      busy.current = false;
      setResponding(false);
    }
  };

  const options = optionsOf(request);
  const pick = (index: number) => {
    const value = options[index]!.value;
    void answer(method === 'choose' ? choiceAnswer(value, request.allowNote ? note : '') : { value });
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isIMECompositionEvent(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      void answer({ cancelled: true });
      return;
    }
    // A collapsed dialog hides its question, so only Escape answers it. Keys
    // typed into a field are text, and those with Ctrl, Cmd or Alt are
    // shortcuts of the app or the browser.
    if (collapsed || event.ctrlKey || event.metaKey || event.altKey || event.target instanceof HTMLInputElement) return;
    const key = event.key.toLowerCase();
    if (method === 'confirm' && (key === 'y' || key === 'n')) {
      event.preventDefault();
      void answer(key === 'y' ? { confirmed: true } : { confirmed: false, cancelled: true });
      return;
    }
    if (method !== 'select' && method !== 'choose') return;
    const action = resolveSelectKeyAction(event.key, highlighted, options.length);
    if (!action) return;
    const onOption = event.target instanceof HTMLElement && event.target.getAttribute('role') === 'option';
    if (action.kind === 'highlight') {
      event.preventDefault();
      setHighlighted(action.index);
      // Once focus is on an option it follows the highlight, so native
      // activation can never hit another option than the one shown.
      if (onOption) card.current?.querySelectorAll<HTMLElement>('[role="option"]')[action.index]?.focus();
      return;
    }
    // Enter and Space on another control (Esc, the header) keep their own action.
    if ((key === 'enter' || key === ' ') && !onOption && event.target !== event.currentTarget) return;
    event.preventDefault();
    pick(action.index);
  };

  const { label, text } = splitDialogTitle(request.title);
  const name = stripAnsi(label ?? text) || 'Extension';
  const describedBy = [label && text ? `${id}-question` : '', request.message ? `${id}-message` : ''].filter(Boolean).join(' ');

  return (
    // Above the custom() overlay layer (z-30), which dims the rest of the
    // pane: an overlay's own code can be waiting on this dialog.
    <div
      ref={card}
      role="dialog"
      aria-label={name}
      aria-describedby={describedBy || undefined}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      // Same card as the composer it stands in for (ChatInput's data-composer-card).
      className="relative z-40 overflow-hidden rounded-[1.25rem] input-card outline-none"
    >
      <div className="flex items-center gap-2 py-2.5 pl-4 pr-2.5">
        <button
          type="button"
          onClick={() => setCollapsed(!collapsed)}
          aria-expanded={!collapsed}
          aria-controls={`${id}-body`}
          title={collapsed ? 'Show the request' : 'Hide the request'}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-interactive-focusRing"
        >
          <span className={cn('min-w-0 truncate typography-meta text-muted-foreground', collapsed && text ? 'max-w-[50%] shrink-0' : 'flex-1')}>
            <AnsiText text={label ?? (drawnInChat && collapsed ? 'Choose above' : 'Extension')} />
          </span>
          {collapsed && text ? (
            <>
              <span aria-hidden="true" className="typography-meta text-subtle-foreground">·</span>
              <span className="min-w-0 flex-1 truncate typography-meta text-foreground">{firstPlainLine(text)}</span>
            </>
          ) : null}
          <Icon name={collapsed ? 'arrow-down-s' : 'arrow-up-s'} className="size-4 shrink-0 text-subtle-foreground" />
        </button>
        <div className="flex shrink-0 items-center gap-2">
          {queueLength > 1 ? (
            <span className="rounded-full bg-muted px-2 py-0.5 typography-micro font-medium text-muted-foreground">1 of {queueLength}</span>
          ) : null}
          {secondsLeft !== null ? (
            <span className="font-mono typography-micro tabular-nums text-muted-foreground" title={`${secondsLeft}s remaining`}>{secondsLeft}s</span>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => void answer({ cancelled: true })}
            className="shrink-0 px-1.5 font-sans text-muted-foreground hover:text-foreground"
            aria-label="Dismiss extension dialog"
            title="Dismiss (Esc)"
          >
            Esc
          </Button>
        </div>
      </div>

      {/* Hidden, not unmounted: an input, editor or form keeps what was
          typed while collapsed, and `hidden` takes its controls out of the
          tab order. */}
      <div id={`${id}-body`} hidden={collapsed} className="px-4 pb-3">
        {text ? (
          // Extension text is terminal text: keep its line breaks and
          // spacing, and scroll a long request instead of growing the dock.
          <div
            id={`${id}-question`}
            className="mb-2.5 max-h-60 overflow-y-auto whitespace-pre-wrap break-words typography-ui-label text-foreground"
          >
            <AnsiText text={text} links />
          </div>
        ) : null}
        <div className={responding ? 'pointer-events-none opacity-60' : undefined} aria-busy={responding || undefined}>
          {request.message ? (
            <p id={`${id}-message`} className={cn('text-sm text-muted-foreground', method === 'confirm' ? 'mb-3' : 'mb-2')}>
              <AnsiText text={request.message} />
            </p>
          ) : null}
          {method === 'select' || method === 'choose' ? (
            <OptionList name={name} options={options} highlighted={highlighted} onHighlight={setHighlighted} onPick={pick} />
          ) : null}
          {method === 'choose' && request.allowNote ? <NoteInput value={note} onChange={setNote} /> : null}
          {method === 'confirm' ? <ConfirmBody onRespond={answer} /> : null}
          {method === 'input' || method === 'editor' ? <TextBody request={request} onRespond={answer} name={name} /> : null}
          {method === 'form' ? <FormBody request={request} onRespond={answer} /> : null}
        </div>
      </div>

      {failed ? (
        <p role="alert" className="px-4 pb-3 text-xs text-status-error">
          Could not send the response. Check your connection and try again.
        </p>
      ) : null}
    </div>
  );
};

/** What waits on the user, docked above the composer: other sessions, then this session's (or active draft's) first open dialog. */
export const ExtensionPromptDock: React.FC<{ sessionId: string | null }> = ({ sessionId }) => {
  const sessionDialogs = usePiSessionSnapshot(
    (state) => (sessionId ? state.reducer.bySession.get(sessionId)?.extensionDialogs : undefined),
    Object.is,
    'dialogs',
    sessionId ?? '',
  );
  const draftDialogs = useDraftExtensionDialogs(sessionId === null);
  const activeSessionId = sessionId ?? draftDialogs.sessionId;
  const dialogs = sessionId ? sessionDialogs : draftDialogs.dialogs;
  const others = useSessionsNeedingInput().filter((entry) => entry.sessionId !== activeSessionId);
  const request = dialogs?.[0];
  if (!request && others.length === 0) return null;
  return (
    <div data-extension-prompt-dock className="chat-input-column relative mb-2 flex flex-col gap-2">
      {others.length > 0 ? <OtherSessionsNeedInput sessions={others} /> : null}
      {activeSessionId && request ? (
        // Keyed by the request, so each starts afresh while a change in the
        // queue behind it changes nothing.
        <DialogCard key={`${activeSessionId}\u0000${request.requestId}`} sessionId={activeSessionId} request={request} queueLength={dialogs.length} />
      ) : null}
    </div>
  );
};
