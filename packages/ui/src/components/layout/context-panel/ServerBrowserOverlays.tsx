import React from 'react';

import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { errorMessage } from '@/lib/errorMessage';
import { uploadServerBrowserFile } from '@/lib/serverBrowser/api';
import type { ServerBrowserConnectionPhase } from '@/lib/serverBrowser/connection';
import { MAX_SERVER_BROWSER_UPLOAD_BYTES, type ServerBrowserDialog, type ServerBrowserStatus } from '@/lib/serverBrowser/protocol';

import { BlankPage } from './browserChrome';
import { pageHost } from './browserScripts';
import { ServerBrowserDevServers } from './ServerBrowserDevServers';
import { ServerBrowserSetup } from './ServerBrowserSetup';

const dialogText = (dialog: ServerBrowserDialog): { message: string; accept: string; dismiss: string | null } => {
  if (dialog.kind === 'beforeunload') return { message: 'Leave this page? Changes you made may not be saved.', accept: 'Leave', dismiss: 'Stay' };
  if (dialog.kind === 'alert') return { message: dialog.message, accept: 'OK', dismiss: null };
  return { message: dialog.message, accept: 'OK', dismiss: 'Cancel' };
};

/** The bar shown while the page waits for files from this device. */
export const FileChooserBar: React.FC<{ multiple: boolean; onAnswer: (uploadIds: string[]) => void }> = ({ multiple, onAnswer }) => {
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = React.useState(false);

  const upload = async (files: File[]) => {
    if (files.length === 0) return;
    // The page keeps them in memory, so one answer stays under 50 MB.
    if (files.reduce((total, file) => total + file.size, 0) > MAX_SERVER_BROWSER_UPLOAD_BYTES) {
      toast.warning(files.length === 1 ? 'The file is too large' : 'The files are too large together', {
        description: 'The server browser uploads under 50 MB at a time.',
      });
      return;
    }
    setUploading(true);
    try {
      onAnswer(await Promise.all(files.map(uploadServerBrowserFile)));
    } catch (error) {
      toast.error(errorMessage(error, 'Upload failed'));
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="absolute inset-x-0 top-0 flex flex-wrap items-center gap-2 border-b border-border bg-[var(--surface-elevated)] px-3 py-2">
      <span className="min-w-0 flex-1 typography-micro text-foreground">
        {multiple ? 'This page asks for files.' : 'This page asks for a file.'}
      </span>
      <Button type="button" size="xs" disabled={uploading} onClick={() => inputRef.current?.click()}>
        {uploading ? 'Uploading...' : multiple ? 'Choose files' : 'Choose file'}
      </Button>
      <Button type="button" variant="ghost" size="xs" disabled={uploading} onClick={() => onAnswer([])}>
        Cancel
      </Button>
      <input
        ref={inputRef}
        type="file"
        className="hidden"
        multiple={multiple}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          // Cleared, so picking the same file again counts as a change.
          event.target.value = '';
          void upload(files);
        }}
      />
    </div>
  );
};

/** A page's alert, confirm, prompt, or leave-page dialog. */
export const PageDialog: React.FC<{
  dialog: ServerBrowserDialog;
  onRespond: (accept: boolean, text?: string) => void;
}> = ({ dialog, onRespond }) => {
  const [answer, setAnswer] = React.useState(dialog.defaultPrompt || '');
  const isPrompt = dialog.kind === 'prompt';
  const copy = dialogText(dialog);
  const respond = (accept: boolean) => onRespond(accept, isPrompt ? answer : undefined);
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-background/60 p-4">
      <form
        className="flex w-full max-w-sm flex-col gap-3 rounded-lg border border-border bg-[var(--surface-elevated)] p-4 shadow-lg"
        onSubmit={(event) => { event.preventDefault(); respond(true); }}
      >
        <span className="typography-micro text-muted-foreground">{`${pageHost(dialog.url)} says`}</span>
        <p className="max-h-48 overflow-y-auto whitespace-pre-wrap typography-meta text-foreground [text-wrap:pretty]">{copy.message}</p>
        {isPrompt ? (
          <input
            autoFocus
            value={answer}
            onChange={(event) => setAnswer(event.target.value)}
            className="h-8 rounded-md border border-border/50 bg-background px-2 typography-meta text-foreground outline-none focus:border-[var(--interactive-focus-ring)]"
            aria-label="Answer"
          />
        ) : null}
        <div className="flex justify-end gap-2">
          {copy.dismiss ? <Button type="button" variant="ghost" size="sm" onClick={() => respond(false)}>{copy.dismiss}</Button> : null}
          <Button type="submit" size="sm" autoFocus={!isPrompt}>{copy.accept}</Button>
        </div>
      </form>
    </div>
  );
};

const Notice: React.FC<{ title: string; detail?: string; action: string; onAction: () => void }> = ({ title, detail, action, onAction }) => (
  <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background p-6 text-center">
    <span className="typography-ui-header text-foreground">{title}</span>
    {detail ? <span className="max-w-md typography-micro text-muted-foreground [text-wrap:pretty]">{detail}</span> : null}
    <Button type="button" variant="outline" size="sm" onClick={onAction}>{action}</Button>
  </div>
);

export const CrashedPage: React.FC<{ onReload: () => void }> = ({ onReload }) => (
  <Notice title="This page crashed" action="Reload" onAction={onReload} />
);

/**
 * What covers the page for the connection's state: setup help when the
 * browser is unavailable, a retry after a failure, progress while
 * connecting, and the server's dev servers on an empty page.
 */
export const ConnectionOverlay: React.FC<{
  phase: ServerBrowserConnectionPhase;
  status: ServerBrowserStatus | null;
  failure: string;
  hasFrame: boolean;
  showBlank: boolean;
  directory: string;
  onRetry: () => void;
  onSetupRetry: () => void;
  onUseDevice: () => void;
  onOpenAddress: (url: string) => void;
}> = ({ phase, status, failure, hasFrame, showBlank, directory, onRetry, onSetupRetry, onUseDevice, onOpenAddress }) => {
  if (phase === 'unavailable') {
    if (status) return <ServerBrowserSetup status={status} onRetry={onSetupRetry} onUseDevice={onUseDevice} />;
    return <Notice title="The server browser is not available" detail={failure} action="Try again" onAction={onRetry} />;
  }
  if (phase === 'failed') return <Notice title="Could not open this tab" action="Try again" onAction={onRetry} />;
  if ((phase === 'connecting' || phase === 'reconnecting') && !hasFrame) {
    return (
      <div className="absolute inset-0 flex items-center justify-center bg-background typography-micro text-muted-foreground">
        {phase === 'connecting' ? 'Starting the server browser...' : 'Reconnecting to the server browser...'}
      </div>
    );
  }
  if (phase === 'reconnecting') {
    return (
      <div className="absolute inset-x-0 top-0 border-b border-border bg-[var(--surface-elevated)] px-3 py-1.5 typography-micro text-muted-foreground">
        {'Reconnecting to the server browser...'}
      </div>
    );
  }
  if (!showBlank) return null;
  return (
    <BlankPage hint="Pages run in a browser on the PiChamber server, so localhost addresses reach the server.">
      <ServerBrowserDevServers directory={directory} onOpen={onOpenAddress} />
    </BlankPage>
  );
};
