import React from 'react';

import { AttachedFilesList } from '@/components/chat/FileAttachment';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { useHardwareKeyboard } from '@/lib/hardwareKeyboard';
import { cn } from '@/lib/utils';
import { useInputStore } from '@/sync/input-store';
import { ComposerEditor, type ComposerEditorHandle, type ComposerEditorProps } from '../editor/ComposerEditor';
import { useComposerLanguage } from '../language/useComposerLanguage';
import type { ComposerMode } from '../submit/useComposerSubmit';

/** Below this the long hints do not fit. */
const COMPACT_WIDTH_PX = 560;

interface ComposerTextProps extends Omit<ComposerEditorProps, 'languageContext' | 'placeholder' | 'maxLines' | 'boundSelector' | 'boundGapPx' | 'className'> {
  editorRef: React.Ref<ComposerEditorHandle>;
  directory: string | undefined;
  mentions: ReadonlySet<string>;
  mode: ComposerMode;
  onExitShell: () => void;
  isMobile: boolean;
  /** The one-line box of Mini Chat. */
  isInline: boolean;
  /** A placeholder that takes the place of the usual one. */
  notice: string | null;
  isNewSession: boolean;
}

/** The message itself: the shell line, the attached files and the text. */
export function ComposerText({
  editorRef, directory, mentions, mode, onExitShell, isMobile, isInline, notice, isNewSession, ...editor
}: ComposerTextProps) {
  const isShell = mode !== 'normal';
  const languageContext = useComposerLanguage(directory, isShell, mentions);
  const hasFiles = useInputStore((state) => state.attachedFiles.length > 0);
  const hasHardwareKeyboard = useHardwareKeyboard();

  const fieldRef = React.useRef<HTMLDivElement>(null);
  const [isNarrow, setIsNarrow] = React.useState(false);
  React.useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    const measure = () => setIsNarrow(field.clientWidth > 0 && field.clientWidth < COMPACT_WIDTH_PX);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(field);
    return () => observer.disconnect();
  }, []);

  const placeholder = () => {
    if (notice) return notice;
    if (mode === 'shell-private') return 'Enter shell command...';
    if (isShell) return 'Enter shell command... (!! keeps it from the model)';
    if (isNewSession && !isMobile && !isInline) return 'Plan, build, / for skills, @ for context';
    return isMobile || isNarrow
      ? 'Ask anything. @ files, / commands'
      : 'Ask anything. @ files, / commands, ! shell, # snippets';
  };

  return (
    <div ref={fieldRef} className="overflow-hidden">
      {isShell ? (
        <div
          className={cn('flex items-center gap-1.5 typography-micro text-muted-foreground', isInline ? 'px-1.5 pt-1' : 'px-3 pt-2')}
          data-testid="chat-input-shell-mode"
        >
          <Icon name="terminal-box" className="size-3.5 shrink-0 text-foreground" />
          <span className="font-medium text-foreground">Shell</span>
          <span className="min-w-0 truncate">{mode === 'shell-private' ? 'Output not sent to the model' : 'Output sent to the model'}</span>
          {!isMobile || hasHardwareKeyboard ? <span className="ml-auto shrink-0">Esc to exit</span> : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onExitShell}
              className="ml-auto h-6 shrink-0 px-2 typography-micro font-medium text-muted-foreground hover:text-foreground"
            >
              Exit shell
            </Button>
          )}
        </div>
      ) : null}
      <div className="relative z-10">
        <AttachedFilesList isInline={isInline} isMobile={isMobile} />
      </div>
      <ComposerEditor
        {...editor}
        ref={editorRef}
        data-testid="chat-input"
        languageContext={languageContext}
        placeholder={placeholder()}
        autoCorrect={!isShell}
        autoCapitalize={isShell ? 'none' : 'sentences'}
        spellCheck={isMobile}
        // Phones let the text grow until the box fills its screen, short of
        // the header by a few pixels; the line limit is for tall tablets.
        maxLines={isMobile ? 16 : 5}
        boundSelector={isMobile ? '[data-composer-bound]' : undefined}
        boundGapPx={4}
        className={cn(
          'relative z-10 typography-markdown md:typography-ui-label',
          isInline ? 'min-h-0 px-1.5 py-1.5' : 'min-h-[52px] px-3',
          isMobile && (hasFiles ? 'pt-1 pb-2.5' : 'py-2.5'),
          !isMobile && !isInline && (hasFiles ? 'pt-1.5 pb-2' : 'pt-3 pb-2'),
          isShell && 'font-mono',
        )}
      />
    </div>
  );
}
