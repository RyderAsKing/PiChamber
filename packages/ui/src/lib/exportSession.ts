import { toast } from '@/components/ui';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { hasDesktopInvoke, invokeDesktop, isDesktopLocalOriginActive } from '@/lib/desktopBridge';
import { openDesktopPath, revealDesktopPath } from '@/lib/desktop';
import { saveOrShareFile } from '@/lib/nativeFileSave';
import { piClient } from '@/lib/pi/client';
import type { PiMessageView } from '@/lib/pi/protocol';
import { getRuntimeKey } from '@/lib/runtime-switch';
import { getRevealLabel } from '@/lib/utils';

const formatTime = (at: number): string => {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const day = date.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  return `${day}, ${[date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, '0')).join(':')}`;
};

const formatMessage = ({ message, parts }: PiMessageView): string => {
  // Extensions add rows of their own to a transcript; they are no one's words.
  if (message.role !== 'user' && message.role !== 'assistant') return '';
  const text = (parts.flatMap((part) => part.type === 'text' ? part.text : []).join('') || message.text).trim();
  if (!text) return '';
  const time = formatTime(message.createdAt);
  const model = message.role === 'assistant' && message.model ? `${message.model.providerId}/${message.model.modelId}` : '';
  const details = time && model ? `${time} (${model})` : time || model;
  return [`**${message.role === 'user' ? 'User' : 'Assistant'}**`, ...(details ? [`*${details}*`] : []), text].join('\n\n');
};

/** Every message of a session, oldest first: its newest page, then the pages before it. */
const loadMessages = async (sessionId: string, directory: string): Promise<PiMessageView[]> => {
  const scope = { directory, runtimeKey: getRuntimeKey() };
  let page: { messages: PiMessageView[]; hasMoreBefore?: boolean; beforeCursor?: string } = await piClient.getSession(sessionId, scope);
  const pages = [page.messages];
  while (page.hasMoreBefore && page.beforeCursor) {
    page = await piClient.getSessionMessages(sessionId, { before: page.beforeCursor, limit: 200 }, scope);
    pages.unshift(page.messages);
  }
  return pages.flat();
};

const reveal = async (path: string): Promise<void> => {
  const files = getRegisteredRuntimeAPIs()?.files;
  const shown = files?.revealPath
    ? await files.revealPath(path).then((result) => Boolean(result?.success), () => false)
    : await revealDesktopPath(path) || await openDesktopPath(path);
  if (!shown) toast.error('Failed to reveal path');
};

/** Saves a session's whole conversation as a Markdown file, and says how it went. */
export const exportSession = async (session: { id: string; title?: string | null; directory: string | null }): Promise<void> => {
  let messages: PiMessageView[] = [];
  try {
    if (session.directory) messages = await loadMessages(session.id, session.directory);
  } catch (error) {
    console.warn('[export] could not load the session', error);
    toast.error('Failed to load the complete session history');
    return;
  }
  const body = messages.map(formatMessage).filter(Boolean).join('\n\n---\n\n');
  if (!body) {
    toast.error('Nothing to export');
    return;
  }

  const title = session.title?.trim();
  const date = new Date().toISOString().split('T')[0];
  const content = `# ${title || 'Session'}\n\n*Exported on ${date}*\n\n---\n\n${body}`;
  const name = (title ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  const filename = `${name || 'session'}-${date}.md`;

  try {
    if (hasDesktopInvoke() && isDesktopLocalOriginActive()) {
      const path = await invokeDesktop<string>('desktop_save_markdown_file', { defaultFileName: filename, content });
      // No path: the save dialog was closed.
      if (path) toast.success('Session exported', { action: { label: getRevealLabel(), onClick: () => { void reveal(path); } } });
      return;
    }
    const saved = await saveOrShareFile({ filename, mimeType: 'text/markdown;charset=utf-8', data: content });
    if (saved !== 'cancelled') toast.success('Session exported');
  } catch (error) {
    console.warn('[export] Markdown save failed', error);
    toast.error('Failed to export the session');
  }
};
