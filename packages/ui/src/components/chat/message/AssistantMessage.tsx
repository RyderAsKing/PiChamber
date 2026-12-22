import React from 'react';
import type { Message, TextPart } from '@/lib/chat/types';
import { useIsMiniChat } from '@/components/chat/chatSurfaceContext';
import { Icon } from '@/components/icon/Icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useThemeSystem } from '@/contexts/useThemeSystem';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useProviderLogo } from '@/hooks/useProviderLogo';
import { copyMarkdownToClipboard } from '@/lib/clipboard';
import { useDeviceInfo } from '@/lib/device';
import { messageText } from '@/lib/messages/messageText';
import { getProviderModelDisplayName } from '@/lib/modelDisplay';
import { extractLoopbackUrls } from '@/lib/url';
import { cn } from '@/lib/utils';
import { useConfigStore } from '@/stores/useConfigStore';
import { useUIStore } from '@/stores/useUIStore';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { getAssistantError } from './assistantError';
import { MessageActionButton, MessageActions } from './MessageActions';
import AssistantTextPart from './parts/AssistantTextPart';
import { areMessagesEqual } from './renderCompare';
import { shareMessageAsImage } from './shareMessageAsImage';
import { TextSelectionMenu } from './TextSelectionMenu';
import { formatTimestampForDisplay } from './timeFormat';

const CONTAIN_LAYOUT_STYLE = { contain: 'layout' as const, transform: 'translateZ(0)' };
const FOOTER_CONTAINER_STYLE = { containerType: 'inline-size' as const, containerName: 'message-footer' };

/** The first address on this machine an answer names, such as a dev server it started. */
const findPreviewUrl = (parts: readonly TextPart[]): string | undefined => {
  for (const part of parts) {
    const url = extractLoopbackUrls(part.text ?? '')[0];
    if (url) return url.replace('0.0.0.0', '127.0.0.1');
  }
  return undefined;
};

interface AssistantMessageProps {
  /** With the text of the answer only; the rail shows the message's other parts. */
  message: { info: Message; parts: TextPart[] };
  /** Text from the middle of the turn, which reads quieter than the answer. */
  mutedPartIds?: ReadonlySet<string>;
  /** The prompt's, for a reply that names none. */
  thinkingLevel?: string;
  isStreaming: boolean;
  /** The turn's last message carries its footer. */
  endsTurn: boolean;
  /** The chat already ends here, so there is nothing to go back to. */
  isLatest: boolean;
  /** Not finished yet, so it has no footer. */
  isUnsettled: boolean;
}

const Footer: React.FC<Pick<AssistantMessageProps, 'message' | 'isLatest' | 'thinkingLevel'> & {
  contentRef: React.RefObject<HTMLDivElement | null>;
}> = ({ message: { info, parts }, isLatest, thinkingLevel, contentRef }) => {
  const { isMobile, isTablet, hasTouchInput } = useDeviceInfo();
  const isMiniChat = useIsMiniChat();
  const isDarkTheme = useThemeSystem().currentTheme.metadata.variant === 'dark';
  const directory = useEffectiveDirectory();
  const timeFormatPreference = useUIStore((state) => state.timeFormatPreference);
  const providerId = info.providerID as string | undefined;
  const modelId = info.modelID as string | undefined;
  const modelName = useConfigStore((state) => modelId && getProviderModelDisplayName(
    state.providers.find((provider) => provider.id === providerId),
    modelId,
  ));
  const level = (info.variant as string | undefined) || thinkingLevel;
  const logo = useProviderLogo(providerId);

  const error = getAssistantError(info);
  const text = (error?.variant !== 'plain' && error?.text) || messageText(parts);
  const time = info.time?.completed || info.time?.created;
  const timestamp = time ? formatTimestampForDisplay(time, timeFormatPreference) : '';
  const previewUrl = isMobile || isMiniChat || !directory ? undefined : findPreviewUrl(parts);

  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 typography-meta text-muted-foreground">
        {modelName ? (
          <span className="flex min-w-0 items-center gap-1.5">
            {logo.hasLogo && logo.src ? (
              <img
                src={logo.src}
                alt=""
                className="h-3.5 w-3.5 flex-shrink-0"
                style={{ filter: `brightness(0.9) contrast(1.1)${isDarkTheme ? ' invert(1)' : ''}` }}
                onError={logo.onError}
              />
            ) : (
              <Icon name="brain-ai-3" className="h-3.5 w-3.5 flex-shrink-0 text-[var(--status-success)]" />
            )}
            <span className="truncate">{modelName}</span>
          </span>
        ) : null}
        {level && !['default', 'none'].includes(level.toLowerCase()) ? (
          <span className="flex items-center gap-1">
            <Icon name="brain-ai-3" className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="message-footer__label">{level[0].toLowerCase() + level.slice(1)}</span>
          </span>
        ) : null}
        {timestamp ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className="message-footer__timestamp flex items-center gap-1 tabular-nums"
                aria-label={`Message time: ${timestamp}`}
              >
                <Icon name="time" className="h-3.5 w-3.5" />
                <span className="message-footer__label">{timestamp}</span>
              </span>
            </TooltipTrigger>
            <TooltipContent>{timestamp}</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
      <div
        className={cn(
          'flex items-center gap-1.5',
          !(isMobile || isTablet || hasTouchInput) && 'pointer-events-none opacity-0 transition-opacity duration-150 focus-within:pointer-events-auto focus-within:opacity-100 group-hover/message:pointer-events-auto group-hover/message:opacity-100',
        )}
      >
        <MessageActions
          sessionId={info.sessionID}
          messageId={info.id}
          isTouch={hasTouchInput}
          showRevert={!isLatest}
          copyLabel="Copy answer"
          onCopy={async () => {
            const { renderMarkdownSync } = await import('../markdown/markdownCore');
            return (await copyMarkdownToClipboard(text, renderMarkdownSync(text))).ok;
          }}
          onSaveImage={isMiniChat ? undefined : () => shareMessageAsImage(info.id, contentRef.current)}
        />
        {previewUrl ? (
          <MessageActionButton
            icon="global"
            iconClassName="h-4 w-4"
            label="Open preview"
            onClick={() => useUIStore.getState().openContextPreview(directory!, previewUrl)}
          />
        ) : null}
      </div>
    </>
  );
};

const isSame = (previous: AssistantMessageProps, next: AssistantMessageProps): boolean => (
  areMessagesEqual(previous.message, next.message)
  && previous.thinkingLevel === next.thinkingLevel
  && previous.isStreaming === next.isStreaming
  && previous.endsTurn === next.endsTurn
  && previous.isLatest === next.isLatest
  && previous.isUnsettled === next.isUnsettled
  && next.message.parts.every(({ id }) => previous.mutedPartIds?.has(id) === next.mutedPartIds?.has(id))
);

/** An answer's text or error and, once its turn has ended, its footer. */
export const AssistantMessage = React.memo<AssistantMessageProps>(({
  message, mutedPartIds, thinkingLevel, isStreaming, endsTurn, isLatest, isUnsettled,
}) => {
  const { info, parts } = message;
  const error = getAssistantError(info);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const wasUnsettled = React.useRef(isUnsettled);
  const footerArrives = wasUnsettled.current && !isUnsettled;
  React.useEffect(() => {
    wasUnsettled.current = isUnsettled;
  }, [isUnsettled]);

  return (
    <div className={cn('group w-full', endsTurn && 'pb-2')} id={`message-${info.id}`} data-message-id={info.id}>
      <div className="chat-message-column">
        <div ref={rootRef} className="group/message relative w-full" style={CONTAIN_LAYOUT_STYLE}>
          <TextSelectionMenu containerRef={rootRef} />
          <div
            ref={contentRef}
            className="message-content-text space-y-2 leading-relaxed overflow-hidden text-foreground [&_p:last-child]:mb-0 [&_ul:last-child]:mb-0 [&_ol:last-child]:mb-0"
          >
            {parts.map((part, index) => (
              <div
                key={index}
                className={mutedPartIds?.has(part.id) ? 'oc-revealed-part text-subtle-foreground' : undefined}
              >
                <AssistantTextPart part={part} messageId={info.id} isStreaming={isStreaming} />
              </div>
            ))}
            {error?.variant === 'plain' ? (
              <p className="mt-2 typography-meta text-muted-foreground">{error.text}</p>
            ) : error ? (
              <div
                className={cn(
                  'mt-3 flex max-w-full items-center gap-2 break-words rounded-lg border p-3',
                  error.variant === 'info'
                    ? 'bg-[var(--status-info-background)] border-[var(--status-info-border)]'
                    : 'bg-[var(--status-error-background)] border-[var(--status-error-border)]',
                )}
              >
                <Icon
                  name={error.variant === 'info' ? 'information' : 'error-warning'}
                  className={cn('h-4 w-4 shrink-0', error.variant === 'info' ? 'text-[var(--status-info)]' : 'text-[var(--status-error)]')}
                />
                <div className="min-w-0 flex-1 break-words">
                  <MarkdownRenderer
                    content={error.text}
                    className="[&_.markdown-content>*:first-child]:mt-0 [&_.markdown-content>*:last-child]:mb-0"
                  />
                </div>
              </div>
            ) : null}
      </div>
      {endsTurn && !isUnsettled ? (
        <div
          className={cn('mt-2 mb-1 flex flex-wrap items-center justify-start gap-x-3 gap-y-1.5', footerArrives && 'message-footer-enter')}
          style={FOOTER_CONTAINER_STYLE}
        >
          <Footer message={message} isLatest={isLatest} thinkingLevel={thinkingLevel} contentRef={contentRef} />
        </div>
      ) : null}
    </div>
      </div>
    </div>
  );
}, isSame);

AssistantMessage.displayName = 'AssistantMessage';
