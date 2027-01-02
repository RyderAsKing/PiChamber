import React from 'react';

import { useMobileConnectionUncertain } from '@/apps/mobile/mobileRecoveryStatus';
import { useDialogPresence } from '@/hooks/useDialogPresence';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useCurrentSessionActivity } from '@/hooks/useSessionActivity';
import { createChatDraftIdentity } from '@/lib/chatDraftPersistence';
import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import { useTabletLayout } from '@/lib/device';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';
import { cn } from '@/lib/utils';
import { useHasComposerToggles } from '@/plugins/composerToggles';
import type { ComposerTarget } from '@/plugins/sessionStore';
import { useDraftComposerControls, useDraftRuntime } from '@/plugins/useDraftRuntime';
import { areAttachmentsReadyToSend, hasPendingAttachmentUploads } from '@/stores/types/sessionTypes';
import { useCommandCatalog } from '@/stores/useCommandCatalogStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { invalidateSkillsLoadCache, useSkillsStore } from '@/stores/useSkillsStore';
import { useUIStore } from '@/stores/useUIStore';
import { ATTACHMENT_ACCEPT } from '@/sync/attachment-files';
import { useInputStore } from '@/sync/input-store';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { abortCurrentOperation } from '@/sync/session-actions';
import { isNewSessionDraftSendPending } from '@/sync/session-ui-draft-helpers';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessionRunningCommand, useUserMessageHistory } from '@/sync/sync-context';
import { DraftPresetChips } from './DraftPresetChips';
import { ExtensionStatusStrip } from './ExtensionStatusWidgets';
import { ModelControls, type MobileControlsPanel } from './ModelControls';
import { QueuedMessageChips } from './QueuedMessageChips';
import { useIsMiniChat } from './chatSurfaceContext';
import { attachFiles } from './composer/attachments/attachFiles';
import { useAttachmentCompatibility } from './composer/attachments/useAttachmentCompatibility';
import { useComposerDrop } from './composer/attachments/useComposerDrop';
import { useComposerPaste } from './composer/attachments/useComposerPaste';
import type { ComposerChange } from './composer/editor/ComposerEditor';
import { createComposerEditorViewStore } from './composer/editor/viewStore';
import { handleComposerKey } from './composer/state/composerKeys';
import { useBoxDictation } from './composer/state/useBoxDictation';
import { useComposerBox } from './composer/state/useComposerBox';
import { useComposerMenu } from './composer/state/useComposerMenu';
import { useComposerRequests } from './composer/state/useComposerRequests';
import { useExtensionEditor } from './composer/state/useExtensionEditor';
import { useMessageHistory } from './composer/state/useMessageHistory';
import { useMobileComposerShell } from './composer/state/useMobileComposerShell';
import { useMobileViewportPin } from './composer/state/useMobileViewportPin';
import { isRegisteredExtensionCommand } from './composer/submit/slashCommands';
import { OFFLINE, UPLOADING, UPLOAD_FAILED, useComposerSubmit, type ComposerMode } from './composer/submit/useComposerSubmit';
import { ComposerActionButtons } from './composer/ui/ComposerActionButtons';
import { ComposerAttachmentControls } from './composer/ui/ComposerAttachmentControls';
import { ComposerAutocompletePopups } from './composer/ui/ComposerAutocompletePopups';
import { ComposerDragOverlay } from './composer/ui/ComposerDragOverlay';
import { ComposerFooter } from './composer/ui/ComposerFooter';
import { ComposerPluginToggles } from './composer/ui/ComposerPluginToggles';
import { ComposerTargetRow } from './composer/ui/ComposerTargetRow';
import { ComposerText } from './composer/ui/ComposerText';
import { ComposerVoiceButton } from './composer/ui/ComposerVoiceButton';
import { ComposerVoiceActions, ComposerVoiceInput } from './composer/ui/ComposerVoiceInput';
import { DraftBranchCheckoutDialog } from './composer/ui/DraftBranchCheckoutDialog';
import { RevertedMessageDock } from './composer/ui/RevertedMessageDock';
import { useExtensionOverlayDims } from './extension/custom/useOverlayDims';

// Its GitHub text renderer is not needed until the dialog opens.
const GitHubLinkPicker = lazyWithChunkRecovery(
  () => import('../views/github/agent/GitHubLinkPicker').then((module) => ({ default: module.GitHubLinkPicker })),
);

const MemoModelControls = React.memo(ModelControls);

/** By how many `!` start the draft. */
const MODES: ComposerMode[] = ['normal', 'shell', 'shell-private'];

interface ChatInputProps {
  scrollToBottom?: () => void;
  /** Show the session's extension statuses right above the box. */
  showExtensionStatus?: boolean;
}

/**
 * The message box and everything around it. Its text and saved draft are in
 * `useComposerBox`, sending is in `useComposerSubmit`; this puts them together.
 */
export const ChatInput = React.memo(function ChatInput({ scrollToBottom, showExtensionStatus = false }: ChatInputProps) {
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  const sessionDirectory = useSessionUIStore((state) => sessionId ? state.getDirectoryForSession(sessionId) : null);
  const effectiveDirectory = useEffectiveDirectory();
  const directory = sessionDirectory ?? effectiveDirectory;
  const draft = useSessionUIStore((state) => state.newSessionDraft);
  const topic = sessionId ? `session:${sessionId}` as const : 'chrome';

  const isMobile = useUIStore((state) => state.isMobile);
  const inputBarOffset = useUIStore((state) => state.inputBarOffset);
  const { enabled: isTabletLayout } = useTabletLayout();
  const isMiniChat = useIsMiniChat();
  const isInline = isMiniChat && !isMobile;
  const isStacked = !isMiniChat && !isMobile;

  // The text, and what else writes into it.
  const history = useMessageHistory(useUserMessageHistory(sessionId ?? ''));
  const runtimeKey = getRuntimeKey();
  const identity = React.useMemo(() => createChatDraftIdentity(runtimeKey, directory, sessionId), [directory, runtimeKey, sessionId]);
  const { text, draftKey, box } = useComposerBox(identity, () => { setMode('normal'); history.reset(); });
  const [initialMode] = React.useState(() => MODES[box.marks.length]!);
  /** Read as the text changes, which can be before the next render. */
  const modeRef = React.useRef<ComposerMode>(initialMode);
  const [mode, showMode] = React.useState<ComposerMode>(initialMode);
  const setMode = React.useCallback((next: ComposerMode) => {
    modeRef.current = next;
    box.marks = '!'.repeat(MODES.indexOf(next));
    showMode(next);
  }, [box]);
  const isShell = mode !== 'normal';
  const showMessage = React.useCallback((message: string) => {
    const marks = /^!{0,2}/.exec(message)![0].length;
    setMode(MODES[marks]!);
    box.set(message.slice(marks));
  }, [box, setMode]);
  const menu = useComposerMenu(box, text, directory ?? null, useExtensionOverlayDims(sessionId));
  const insertStarter = useComposerRequests(box);
  useExtensionEditor(box, text, sessionId, directory ?? null);
  const dictation = useBoxDictation(box);
  const files = useInputStore((state) => state.attachedFiles);
  useAttachmentCompatibility(files);

  // What can be done with it now.
  const { phase } = useCurrentSessionActivity();
  const runningCommand = useSessionRunningCommand(sessionId ?? '');
  const isInUse = usePiSessionSnapshot(
    (state) => Boolean(sessionId && state.sessionLoadErrorById.get(sessionId)?.code === 'SESSION_IN_USE'),
    undefined,
    topic,
  );
  const isSending = isNewSessionDraftSendPending(draft, sessionId, useSessionUIStore((state) => state.sendingNewSessionDraftId));
  const isLocked = isSending || isInUse;
  const hasPlace = Boolean(sessionId || draft.open);
  const canWrite = hasPlace && !isLocked;
  const hasModel = useConfigStore((state) => Boolean(state.currentProviderId && state.currentModelId));
  const { commands } = useCommandCatalog(directory);
  const isExtensionCommand = !isShell && files.length === 0 && isRegisteredExtensionCommand(text, commands);
  const hasContent = Boolean(text.trim()) || files.length > 0;
  const isOffline = useMobileConnectionUncertain();
  const heldBackBy = isOffline ? OFFLINE
    : areAttachmentsReadyToSend(files) ? null
      : hasPendingAttachmentUploads(files) ? UPLOADING : UPLOAD_FAILED;
  const canSend = canWrite && hasContent && !heldBackBy && (hasModel || isExtensionCommand || (isShell && Boolean(sessionId)));
  const { primaryAction, queueFollowUp, sendFollowUp, checkout } = useComposerSubmit(box, {
    mode,
    identity,
    sessionId,
    directory,
    busy: phase !== 'idle',
    commandRunning: Boolean(runningCommand),
    isMobile,
    onSend: history.reset,
    scrollToBottom,
  });

  // `/skill:` completion has its list ready when it is typed. A phone can
  // change servers without this being mounted again.
  React.useEffect(() => {
    const reload = () => {
      invalidateSkillsLoadCache();
      void useSkillsStore.getState().loadSkills();
    };
    reload();
    return subscribeRuntimeEndpointChanged(reload);
  }, [directory]);

  // Typing goes into the chat just opened. On a phone that raises the keyboard,
  // so there only a new session the user asked for does it: not an open one,
  // and not the draft the app starts on.
  React.useEffect(() => {
    if (!sessionId && !draft.open) return;
    if (isMobile && (sessionId || draft.automatic)) return;
    const frame = requestAnimationFrame(() => box.editorRef.current?.focus({ preventScroll: isMobile }));
    return () => cancelAnimationFrame(frame);
  }, [box, draft.automatic, draft.id, draft.open, isMobile, sessionId]);

  const abortPromptSessionId = useSessionUIStore((state) => state.abortPromptSessionId);
  React.useEffect(() => {
    if (abortPromptSessionId && abortPromptSessionId !== sessionId) useSessionUIStore.getState().clearAbortPrompt();
  }, [abortPromptSessionId, sessionId]);
  const abort = () => {
    useSessionUIStore.getState().clearAbortPrompt();
    void abortCurrentOperation(sessionId ?? '');
  };

  const onChange = ({ value, selection, fromPaste, insertedText }: ComposerChange) => {
    // A leading `!` starts a shell command, a second one keeps it from the
    // model. Neither stays in the text, also when it was not typed: a recalled
    // message, or one an extension writes.
    const marks = Math.min(/^!*/.exec(value)![0].length, { normal: 2, shell: 1, 'shell-private': 0 }[modeRef.current]);
    if (marks > 0) {
      setMode(marks === 2 || modeRef.current === 'shell' ? 'shell-private' : 'shell');
      menu.close();
      box.textRef.current = value;
      box.editorRef.current?.replaceRange(0, marks, '', Math.max(0, selection.start - marks));
      return;
    }
    // The editor also reports the text it was given.
    if (value === box.textRef.current) return;
    box.set(value);
    // A pasted `@` is part of the text, not a search.
    if (modeRef.current !== 'normal' || (fromPaste && insertedText.includes('@'))) menu.close();
    else menu.update(value, selection.start);
  };
  const onPaste = useComposerPaste(box, hasPlace, isShell);
  const drop = useComposerDrop(box, hasPlace);
  const editQueued = React.useCallback((content: string) => {
    // What is being written stays, below the follow-up. That one is a message,
    // also when the box was at a shell command.
    const written = box.textRef.current.trim() && box.marks + box.textRef.current;
    setMode('normal');
    box.set(written ? `${content}\n\n${written}` : content);
    box.focusSoon();
  }, [box, setMode]);

  // The editor is kept while dictation takes its place.
  const [viewStore] = React.useState(createComposerEditorViewStore);
  React.useEffect(() => () => {
    viewStore.view?.destroy();
    viewStore.view = null;
  }, [viewStore]);

  // Phones: the keyboard, and the sheets that come and go over it.
  const formRef = React.useRef<HTMLFormElement>(null);
  const [mobilePanel, setMobilePanel] = React.useState<MobileControlsPanel>(null);
  const mobileShell = useMobileComposerShell({ isMobile, editorRef: box.editorRef, formRef, controlsPanelOpen: Boolean(mobilePanel) });
  useMobileViewportPin({ isMobile, isDraftScreen: draft.open, isFocused: mobileShell.focused, formRef });

  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const pickFiles = React.useCallback(() => fileInputRef.current?.click(), []);
  const [linkOpen, setLinkOpen] = React.useState(false);
  const linkPresence = useDialogPresence(linkOpen);
  const openLinkPicker = React.useCallback(() => setLinkOpen(true), []);

  // Switches of plugins and extensions. A new session has a session of its own
  // for them already, so they are there before the first message.
  useDraftRuntime();
  const draftControls = useDraftComposerControls(!sessionId && draft.open ? draft.id : null).controls.length;
  const extensionControls = usePiSessionSnapshot(
    (state) => (sessionId && state.reducer.bySession.get(sessionId)?.extensionControls?.size) || 0,
    undefined,
    topic,
    sessionId ?? '',
  );
  const hasToggles = useHasComposerToggles(directory) || extensionControls > 0 || draftControls > 0;
  const toggleTarget: ComposerTarget = sessionId ? { kind: 'session', sessionId }
    : draft.open && draft.id ? { kind: 'draft', draftId: draft.id }
      : { kind: 'none' };
  const showControls = !isShell && !isInline;
  /** The lines of the text as shown, wrapped ones included. */
  const [lines, setLines] = React.useState(1);

  return (
    <>
      <form
        ref={formRef}
        onSubmit={(event) => { event.preventDefault(); primaryAction(); }}
        className={cn('relative w-full pt-0 pb-4', isMobile && 'bottom-safe-area oc-mobile-composer')}
        style={isMobile && inputBarOffset > 0 ? { marginBottom: `${inputBarOffset}px` } : undefined}
      >
        <div className="chat-input-column relative overflow-visible">
          <ComposerTargetRow isPhone={isMobile && !isTabletLayout} locked={isLocked} />
          {showExtensionStatus ? <ExtensionStatusStrip sessionId={sessionId} /> : null}
          {/* Messages waiting or taken back: a tray that stands on the card, gone when both are empty. */}
          <div
            className={cn(
              'mx-4 divide-y divide-border/60 overflow-hidden border border-border/60 bg-[var(--surface-elevated)] text-[var(--surface-elevated-foreground)] empty:hidden',
              isInline ? 'mb-1.5 rounded-xl' : 'rounded-t-xl border-b-0',
            )}
          >
            <RevertedMessageDock sessionId={sessionId} directory={directory} />
            <QueuedMessageChips onEditMessage={editQueued} onSendMessage={sendFollowUp} />
          </div>
          <div className={isMobile ? 'relative' : 'contents'}>
            <div
              data-composer-card="true"
              className={cn(
                // The text field has the focus most of the time, so its hairline only firms up a little.
                'relative flex flex-col overflow-visible input-card transition-colors',
                isInline ? 'rounded-[1.375rem]' : 'rounded-[1.25rem]',
                isStacked && 'min-h-[6rem]',
                isShell
                  ? 'focus-within:border-[color:color-mix(in_srgb,var(--status-info)_45%,transparent)]'
                  : 'focus-within:border-[color:color-mix(in_srgb,var(--surface-foreground)_20%,transparent)]',
              )}
              {...drop.handlers}
            >
              {drop.dragged ? <ComposerDragOverlay dragged={drop.dragged} /> : null}
              {isSending ? (
                <span aria-hidden="true" className="pointer-events-none absolute inset-0 z-20 overflow-hidden rounded-[inherit]">
                  <span className="attachment-upload-shimmer absolute inset-y-0 left-0 w-1/3 bg-gradient-to-r from-transparent via-foreground/10 to-transparent" />
                </span>
              ) : null}
              <ComposerAutocompletePopups
                open={menu.kind}
                query={menu.query}
                ref={menu.pickerRef}
                onCommandSelect={menu.pickCommand}
                onSnippetSelect={menu.pickSnippet}
                onFileSelect={menu.pickFile}
                onClose={menu.close}
                onListboxChange={menu.setListbox}
              />
              <ComposerFooter
                isMobile={isMobile}
                isInline={isInline}
                alignToolsEnd={lines > 1}
                isSending={isSending}
                attachments={(
                  <ComposerAttachmentControls isMobile={isMobile} disabled={!canWrite} onPickFiles={pickFiles} onLinkGitHub={openLinkPicker} />
                )}
                model={showControls ? (
                  <MemoModelControls
                    // Beside a plugin button on a phone the labels shrink to fit.
                    keepLabels={!(isMobile && hasToggles)}
                    className={isMobile && !hasToggles ? 'w-max shrink-0' : 'min-w-0'}
                    mobilePanel={isMobile ? mobilePanel : undefined}
                    onMobilePanelChange={isMobile ? setMobilePanel : undefined}
                  />
                ) : null}
                plugins={showControls && hasToggles ? (
                  <ComposerPluginToggles
                    directory={directory}
                    target={toggleTarget}
                    isMobile={isMobile}
                    className={cn(isSending && 'pointer-events-none opacity-60')}
                  />
                ) : null}
                actions={dictation.active ? (
                  <ComposerVoiceActions
                    state={dictation.state}
                    elapsedSeconds={dictation.elapsedSeconds}
                    isMobile={isMobile}
                    onCancel={dictation.cancel}
                    onDone={dictation.finish}
                  />
                ) : (
                  <>
                    {dictation.available ? (
                      <ComposerVoiceButton isMobile={isMobile} disabled={!canWrite} onStart={() => { menu.close(); dictation.start(); }} />
                    ) : null}
                    <ComposerActionButtons
                      isMobile={isMobile}
                      canSend={canSend}
                      disabledReason={heldBackBy}
                      // Stop cannot end a command that runs without a turn.
                      canAbort={phase !== 'idle' && !runningCommand}
                      hasContent={hasContent}
                      isSending={isSending}
                      isShell={isShell}
                      onPrimaryAction={primaryAction}
                      onQueueMessage={queueFollowUp}
                      onAbort={abort}
                    />
                  </>
                )}
              >
                {dictation.active ? <ComposerVoiceInput state={dictation.state} subscribeLevel={dictation.subscribeLevel} /> : (
                  <ComposerText
                    editorRef={box.editorRef}
                    viewStore={viewStore}
                    value={text}
                    draftKey={draftKey}
                    directory={directory}
                    mentions={box.mentions}
                    mode={mode}
                    onExitShell={() => { setMode('normal'); box.editorRef.current?.focus(); }}
                    isMobile={isMobile}
                    isInline={isInline}
                    isNewSession={draft.open}
                    notice={isInUse ? 'Session is open elsewhere'
                      : abortPromptSessionId && abortPromptSessionId === sessionId ? 'Press Esc again to stop'
                        : hasPlace ? null : 'Select or create a session to start chatting'}
                    editable={canWrite}
                    listbox={menu.listbox}
                    onChange={onChange}
                    onKeyDown={(event) => handleComposerKey(event, { box, menu, history, mode, setMode, showMessage, isMobile, onEnter: primaryAction })}
                    onPaste={onPaste}
                    onVisualLineCount={setLines}
                    onFocus={mobileShell.onEditorFocus}
                    onBlur={mobileShell.onEditorBlur}
                  />
                )}
              </ComposerFooter>
            </div>
          </div>
          {isInline && !isShell ? (
            <div
              className={cn('mt-1.5 flex w-full shrink-0 items-center pl-2', isLocked && 'pointer-events-none opacity-60')}
              inert={isLocked || undefined}
            >
              <MemoModelControls className="w-full min-w-0" />
            </div>
          ) : null}
        </div>
        {draft.open && isStacked ? <DraftPresetChips onInsert={insertStarter} className="chat-input-column mt-3" /> : null}
      </form>

      {/* Away from the controls, which can go while the file picker is open. */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={ATTACHMENT_ACCEPT}
        className="hidden"
        onChange={(event) => {
          void attachFiles([...event.target.files ?? []]);
          event.target.value = '';
        }}
      />
      <DraftBranchCheckoutDialog state={checkout.dialogState} onCancel={checkout.cancel} onConfirm={checkout.confirm} />
      {linkPresence.isPresent && directory ? (
        <React.Suspense fallback={null}>
          <GitHubLinkPicker
            directory={directory}
            open={linkOpen}
            onClose={() => setLinkOpen(false)}
            onOpenChangeComplete={linkPresence.onOpenChangeComplete}
          />
        </React.Suspense>
      ) : null}
    </>
  );
});
