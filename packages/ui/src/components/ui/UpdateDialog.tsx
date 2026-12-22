import React from 'react';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { copyTextToClipboard } from '@/lib/clipboard';
import type { UpdateInfo, UpdateProgress } from '@/lib/desktop';
import { getRuntimeEndpointGeneration } from '@/lib/runtime-switch';
import { openExternalUrl } from '@/lib/url';
import { installWebUpdate, waitForUpdateApplied, waitForUpdateJob, type WebUpdateState } from './web-update';

interface UpdateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  info: UpdateInfo | null;
  downloading: boolean;
  downloaded: boolean;
  progress: UpdateProgress | null;
  error: string | null;
  onDownload: () => void;
  onRestart: () => void;
  /** Who installs it: the desktop app, the server behind a web page, or the phone's own installer. */
  runtimeType?: 'desktop' | 'web' | 'mobile' | null;
}

const RELEASES_URL = 'https://github.com/RyderAsKing/PiChamber/releases';

const WEB_STATE_TEXT: Partial<Record<WebUpdateState, string>> = {
  updating: 'Installing update...',
  restarting: 'Server restarting...',
  reconnecting: 'Waiting for server...',
};

/** Release notes: a section per version when they come from the changelog, else as written. */
function readReleaseNotes(body: string): Array<{ version?: string; date?: string; content: string }> {
  // `@name` becomes a link to the profile.
  const linked = body.trim().replace(/(^|[^a-zA-Z0-9])@([a-zA-Z0-9-]+)/g, '$1[@$2](https://github.com/$2)');
  if (!linked) return [];
  const headings = [...linked.matchAll(/^## \[(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\] - (\d{4}-\d{2}-\d{2})\s*$/gm)];
  if (headings.length === 0) return [{ content: linked }];
  return headings.map((heading, index) => ({
    version: heading[1],
    date: new Date(`${heading[2]}T00:00:00`).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }),
    content: linked.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim(),
  }));
}

/** Links leave the app instead of opening files in it. */
const openLink = (event: React.MouseEvent) => {
  const link = event.target instanceof Element ? event.target.closest('a') : null;
  if (!link?.href) return;
  event.preventDefault();
  event.stopPropagation();
  void openExternalUrl(link.href);
};

function CommandLine({ command }: { command: string }) {
  const [copied, setCopied] = React.useState(false);
  const label = copied ? 'Copied!' : 'Copy command';
  const copy = async () => {
    if (!(await copyTextToClipboard(command)).ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="flex items-center gap-2 rounded-md border border-[var(--surface-subtle)] bg-[var(--surface-elevated)]/50 p-1 pl-3">
      <code className="flex-1 overflow-x-auto whitespace-nowrap font-mono text-sm text-foreground">{command}</code>
      <Button variant="ghost" size="icon" onClick={() => void copy()} className={copied ? 'text-[var(--status-success)]' : undefined} title={label} aria-label={label}>
        <Icon name={copied ? 'check' : 'clipboard'} className="h-4 w-4" />
      </Button>
    </div>
  );
}

/** The server's own update, from the click until the page can reload. Closing the dialog forgets a failed one. */
function useServerUpdate(open: boolean, currentVersion: string | undefined) {
  const [update, setUpdate] = React.useState<{
    state: WebUpdateState;
    error?: string;
    commands?: string[];
    version?: string;
    channel?: 'stable' | 'rc';
  }>({ state: 'idle' });

  React.useEffect(() => {
    if (!open) setUpdate({ state: 'idle' });
  }, [open]);

  const start = async () => {
    const generation = getRuntimeEndpointGeneration();
    const sameServer = () => getRuntimeEndpointGeneration() === generation;
    setUpdate({ state: 'updating' });
    const { success, error, commands, jobId, autoRestart, targetVersion: version, channel } = await installWebUpdate();
    if (!sameServer()) {
      // Connected to another server meanwhile: this update is no longer ours to follow.
      setUpdate({ state: 'idle' });
      return;
    }
    if (!success) {
      setUpdate({ state: 'error', error: error || 'Update failed', commands });
      return;
    }
    const onState = (state: WebUpdateState) => setUpdate({ state, version, channel });
    onState(jobId ? 'updating' : autoRestart ? 'restarting' : 'reconnecting');
    const outcome = jobId ? await waitForUpdateJob(jobId, onState) : await waitForUpdateApplied(currentVersion);
    if (outcome.stale) setUpdate({ state: 'idle' });
    else if (outcome.applied) window.location.reload();
    else setUpdate({ state: 'error', error: outcome.error, version, channel });
  };

  return { update, start, running: update.state !== 'idle' && update.state !== 'error' };
}

export const UpdateDialog: React.FC<UpdateDialogProps> = ({
  open,
  onOpenChange,
  info,
  downloading,
  downloaded,
  progress,
  error,
  onDownload,
  onRestart,
  runtimeType,
}) => {
  const isWeb = runtimeType === 'web';
  const isMobile = runtimeType === 'mobile';
  const isDesktop = !isWeb && !isMobile;
  const { update, start, running } = useServerUpdate(open, info?.currentVersion);
  const notes = React.useMemo(() => readReleaseNotes(info?.body ?? ''), [info?.body]);

  const version = update.version || info?.version;
  const channel = update.channel || info?.channel;
  const releaseUrl = info?.releaseUrl || (info?.version ? `${RELEASES_URL}/tag/v${info.version}` : RELEASES_URL);
  const percent = progress?.total ? Math.round((progress.downloaded / progress.total) * 100) : 0;
  const problem = error || update.error;

  let action = <Button onClick={onDownload}><Icon name="download" className="h-4 w-4" />Download update</Button>;
  if (running || (isDesktop && downloading)) {
    action = <Button disabled><WorkingMark className="h-4 w-4" />{running ? 'Updating...' : 'Downloading...'}</Button>;
  } else if (isWeb) {
    action = <Button onClick={() => void start()}><Icon name="download" className="h-4 w-4" />Update now</Button>;
  } else if (isMobile) {
    action = (
      <Button onClick={() => void openExternalUrl(info?.downloadUrl || releaseUrl)}>
        <Icon name="external-link" className="h-4 w-4" />Open update
      </Button>
    );
  } else if (downloaded) {
    action = <Button onClick={onRestart}><Icon name="restart" className="h-4 w-4" />Restart to update</Button>;
  }

  return (
    <Dialog open={open} onOpenChange={running ? undefined : onOpenChange}>
      <DialogContent className="max-w-4xl border-[var(--interactive-border)] bg-background p-4 sm:p-5">
        <div className="mb-1 space-y-1 pr-8">
          <DialogTitle className="flex items-center gap-2.5">
            <Icon name="download-cloud" className="h-5 w-5 shrink-0 text-[var(--primary-base)]" />
            <span className="text-lg font-semibold text-foreground">
              {update.state === 'restarting' || update.state === 'reconnecting' ? 'Updating PiChamber...' : 'Update available'}
            </span>
          </DialogTitle>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-[1.875rem]">
            <div className="flex items-center gap-2 whitespace-nowrap font-mono text-sm">
              {info?.currentVersion ? <span className="text-muted-foreground">{info.currentVersion}</span> : null}
              {info?.currentVersion && version ? <span className="text-subtle-foreground" aria-hidden="true">→</span> : null}
              {version ? <span className="font-medium text-[var(--primary-base)]">{version}</span> : null}
            </div>
            {isWeb && channel ? (
              <span className="whitespace-nowrap typography-meta text-muted-foreground">
                {channel === 'rc' ? 'RC channel' : 'Stable channel'}
              </span>
            ) : null}
          </div>
        </div>

        {running ? (
          <div className="rounded-lg border border-[var(--surface-subtle)] bg-[var(--surface-elevated)]/30 p-5">
            <div className="flex items-center gap-3">
              <WorkingMark className="h-5 w-5 text-[var(--primary-base)]" />
              <div className="typography-ui-label text-foreground">{WEB_STATE_TEXT[update.state]}</div>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              The page will reload automatically when the update is complete.
            </p>
          </div>
        ) : notes.length > 0 ? (
          <div className="overflow-hidden rounded-lg border border-[var(--surface-subtle)] bg-[var(--surface-elevated)]/20">
            <ScrollableOverlay className="max-h-[min(400px,50dvh)] divide-y divide-[var(--surface-subtle)] p-0" fillContainer={false}>
              {notes.map((section, index) => (
                <div key={section.version ?? index} className="p-4" onClickCapture={openLink}>
                  {section.version ? (
                    <div className="mb-3 flex items-center gap-3">
                      <span className="rounded bg-[var(--primary-base)]/10 px-1.5 py-0.5 font-mono typography-ui-label text-[var(--primary-base)]">
                        v{section.version}
                      </span>
                      <span className="text-sm font-medium text-muted-foreground">{section.date}</span>
                    </div>
                  ) : null}
                  <div className="break-words leading-relaxed text-foreground typography-markdown-body [&_a]:!text-[var(--primary-base)] [&_a]:!no-underline [&_a:hover]:!underline">
                    <MarkdownRenderer content={section.content} plainLinks />
                  </div>
                </div>
              ))}
            </ScrollableOverlay>
          </div>
        ) : null}

        {problem ? (
          <p className="mt-4 rounded-lg border border-[var(--status-error-border)] bg-[var(--status-error-background)] p-3 text-sm text-[var(--status-error)]">
            {problem}
          </p>
        ) : null}

        {isWeb && update.state === 'error' ? (
          <div className="mt-4 space-y-2">
            <div className="flex items-center gap-2 typography-meta text-muted-foreground">
              <Icon name="terminal" className="h-4 w-4" />
              {update.commands?.length ? 'Run these commands:' : 'Or update via terminal:'}
            </div>
            {(update.commands?.length ? update.commands : [info?.updateCommand || 'pichamber update']).map((command) => (
              <CommandLine key={command} command={command} />
            ))}
          </div>
        ) : null}

        {isDesktop && downloading ? (
          <div className="mt-4 space-y-2">
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">Downloading update payload...</span>
              <span className="font-mono text-foreground">{percent}%</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
              <div className="h-full bg-[var(--primary-base)] transition-[width] duration-300" style={{ width: `${percent}%` }} />
            </div>
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <a
            href={releaseUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            <Icon name="external-link" className="h-4 w-4" />
            GitHub
          </a>
          {action}
        </div>
      </DialogContent>
    </Dialog>
  );
};
