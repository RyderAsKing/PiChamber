import * as React from 'react';

import { AnsiText } from '@/components/chat/AnsiText';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { containsAnsiEscape, stripAnsi } from '@/lib/pi/ansi';
import {
  fieldPercent,
  parseTerminalReport,
  splitFieldValue,
  terminalReportLineCount,
  type TerminalReportBlock,
  type TerminalReportRow,
} from '@/lib/pi/terminal-report';
import { isLoopbackHttpUrl, openExternalUrl } from '@/lib/url';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';

/**
 * An extension message laid out for the terminal (`isTerminalReport`), read
 * as a report: its boxed title as a title over a quiet meta line,
 * `Label: value` lines as a ruled list (a label's `(…)` as a hint under it,
 * each value as a lead, a meter for a share, and a muted note), a line over
 * an indented run as a section label with a rule, and in that run tables and
 * bars in mono in a frame while sentences read as text against a side rule
 * and `⚠` lines become callouts. Links show without their scheme and cut to
 * one line (full URL on hover) and open like the chat's: a server-local one
 * in the Browser panel.
 */

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/g;
// Reports past this many lines fold to a fixed height until opened.
const FOLD_LINES = 24;

const Linked: React.FC<{ text: string }> = ({ text }) => {
  const directory = useEffectiveDirectory() ?? '';
  const openContextPreview = useUIStore((state) => state.openContextPreview);
  if (containsAnsiEscape(text)) return <AnsiText text={text} links />;

  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const url = match[0].replace(/[),.;:!?'"]+$/, '');
    const start = match.index ?? 0;
    if (start > at) parts.push(text.slice(at, start));
    parts.push(
      <a
        key={start}
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        title={url}
        className="inline-block max-w-full truncate align-bottom text-[var(--markdown-link)] hover:text-[var(--markdown-link-hover)] hover:underline hover:underline-offset-2"
        onClick={(event) => {
          event.preventDefault();
          if (directory && isLoopbackHttpUrl(url)) openContextPreview(directory, url);
          else void openExternalUrl(url);
        }}
      >
        {url.replace(/^https?:\/\//, '')}
      </a>,
    );
    at = start + url.length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
};

const WARNING = /^\s*(?:⚠\uFE0F?|!|warning\b:?)\s*/i;

/** Prose: a short `label:` opener in weight, ` · ` lists spaced out, links as links. */
const Prose: React.FC<{ text: string }> = ({ text }) => {
  if (containsAnsiEscape(text)) return <AnsiText text={text} links />;
  const opener = /^([A-Za-z][^:·—–(]{0,40}?(?:\([^()]*\))?):\s+(\S.*)$/.exec(text);
  const lead = opener && opener[1].split(' ').length <= 6 ? opener[1] : null;
  const pieces = (lead ? opener![2] : text).split(' · ');
  return (
    <>
      {lead && <span className="font-medium text-foreground">{lead}: </span>}
      {pieces.map((piece, index) => (
        <React.Fragment key={index}>
          {index > 0 && <span className="px-1.5 text-muted-foreground/60">·</span>}
          <Linked text={piece} />
        </React.Fragment>
      ))}
    </>
  );
};

/** A ⚠ line: the glyph becomes the icon, the line a tinted callout. */
const Warning: React.FC<{ text: string; indent?: number }> = ({ text, indent }) => (
  <div
    className="flex items-start gap-2 rounded-md bg-[var(--status-warning-background)] px-2.5 py-1.5 text-[13px] leading-relaxed text-foreground [text-wrap:pretty]"
    style={indent ? { marginLeft: `${indent * 0.6}em` } : undefined}
  >
    <Icon name="error-warning" className="mt-[0.2em] size-3.5 shrink-0 text-[var(--status-warning)]" />
    <div className="min-w-0 break-words"><Prose text={text.replace(WARNING, '')} /></div>
  </div>
);

/** A row of an indented run: columns in mono so they hold, a sentence as text, a ⚠ line as a callout. */
const Row: React.FC<{ row: TerminalReportRow }> = ({ row }) => {
  if (WARNING.test(stripAnsi(row.text)) && !containsAnsiEscape(row.text)) return <Warning text={row.text} indent={row.indent} />;
  return (
    <div
      className={cn(
        'min-h-[1.25em] leading-relaxed',
        row.columns
          // Short column rows keep their spacing and scroll; a long one wraps rather than run off.
          ? cn('font-mono typography-code', row.text.length > 100 ? 'whitespace-pre-wrap break-words' : 'whitespace-pre')
          : 'whitespace-normal break-words text-[13px] text-foreground/85 [text-wrap:pretty]',
      )}
      // Nesting from the terminal's indent, about one mono character per space.
      style={row.indent ? { paddingLeft: `${row.indent * 0.6}em` } : undefined}
    >
      {row.columns ? <Linked text={row.text} /> : <Prose text={row.text} />}
    </div>
  );
};

/** A share as a short bar beside its number. */
const Meter: React.FC<{ percent: number; label: string }> = ({ percent, label }) => (
  <span
    role="meter"
    aria-label={label}
    aria-valuenow={percent}
    aria-valuemin={0}
    aria-valuemax={100}
    className="block h-1 w-16 shrink-0 overflow-hidden rounded-full bg-[var(--interactive-border)]"
  >
    <span className="block h-full w-full origin-left rounded-full bg-[var(--primary-base)]" style={{ transform: `scaleX(${Math.max(percent, 2) / 100})` }} />
  </span>
);

/** A field's value: what it says first in weight (a share with its meter), the rest as a note under it. */
const FieldValue: React.FC<{ label: string; value: string }> = ({ label, value }) => {
  const { lead, note } = splitFieldValue(value);
  const percent = fieldPercent(lead);
  return (
    <>
      <div className="flex min-w-0 items-center gap-2.5">
        <span className={cn('min-w-0 break-words [text-wrap:pretty]', note && 'font-medium tabular-nums')}><Linked text={lead} /></span>
        {percent !== null && <Meter percent={percent} label={label} />}
      </div>
      {note && <div className="typography-meta text-muted-foreground [text-wrap:pretty]"><Linked text={note} /></div>}
    </>
  );
};

/** The line under a title: its ` · ` parts spaced out, a `key: value` part with its key quiet. */
const Meta: React.FC<{ lines: string[] }> = ({ lines }) => (
  <div className="-mt-2 flex flex-col gap-0.5 typography-meta text-muted-foreground">
    {lines.map((line, index) => (
      <div key={index} className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 [text-wrap:pretty]">
        {line.split(' · ').map((part, at) => {
          const pair = /^([a-z][\w-]{0,15}):\s+(\S.*)$/.exec(part);
          return (
            <React.Fragment key={at}>
              {at > 0 && <span aria-hidden="true" className="text-muted-foreground/50">·</span>}
              <span className="min-w-0 break-words">
                {pair ? <>{pair[1]} <span className="text-foreground/85"><Linked text={pair[2]} /></span></> : <Linked text={part} />}
              </span>
            </React.Fragment>
          );
        })}
      </div>
    ))}
  </div>
);

const Block: React.FC<{ block: TerminalReportBlock; afterTitle: boolean }> = ({ block, afterTitle }) => {
  switch (block.kind) {
    case 'title':
      return <div className="text-[15px] font-semibold leading-snug text-foreground [text-wrap:balance]">{block.text}</div>;
    case 'heading':
      // A section label, its aside, and a rule out to the edge.
      return (
        <div className="-mb-1 flex items-baseline gap-2 pt-2">
          <span className="shrink-0 text-xs font-medium uppercase tracking-[0.06em] text-muted-foreground">{block.text}</span>
          {block.hint && <span className="min-w-0 typography-micro text-muted-foreground/70 [text-wrap:pretty]">{block.hint}</span>}
          <span aria-hidden="true" className="h-px min-w-6 flex-1 self-center bg-[var(--interactive-border)]" />
        </div>
      );
    case 'rule':
      return <div role="separator" className="h-px bg-[var(--interactive-border)]" />;
    case 'text':
      if (afterTitle) return <Meta lines={block.lines} />;
      return (
        <div className="flex flex-col gap-0.5 text-sm text-foreground [text-wrap:pretty]">
          {block.lines.map((line, index) => (WARNING.test(stripAnsi(line)) && !containsAnsiEscape(line)
            ? <Warning key={index} text={line} />
            : <div key={index} className="min-w-0 break-words"><Prose text={line} /></div>))}
        </div>
      );
    case 'fields':
      return (
        <dl className="flex flex-col text-sm">
          {block.rows.map((row, index) => (
            <div
              key={index}
              className="grid grid-cols-1 gap-y-0.5 border-b border-[var(--interactive-border)] py-2 first:pt-0 last:border-b-0 last:pb-0 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)] sm:gap-x-4"
            >
              <dt className="min-w-0 text-muted-foreground [text-wrap:pretty]">
                {row.label}
                {row.hint && <span className="block typography-micro text-muted-foreground/70">{row.hint}</span>}
              </dt>
              <dd className="min-w-0 break-words text-foreground"><FieldValue label={row.label} value={row.value} /></dd>
            </div>
          ))}
        </dl>
      );
    case 'aligned':
      // Only sentences: a quiet rule down the side instead of a frame.
      if (!block.rows.some((row) => row.columns)) {
        return (
          <div className="flex flex-col gap-1 border-l-2 border-[var(--interactive-border)] pl-3">
            {block.rows.map((row, index) => <Row key={index} row={row} />)}
          </div>
        );
      }
      return (
        <div className="flex flex-col gap-0.5 overflow-x-auto rounded-md border border-[var(--interactive-border)] bg-[var(--surface-elevated)] px-3 py-2 text-foreground">
          {block.rows.map((row, index) => <Row key={index} row={row} />)}
        </div>
      );
  }
};

/** Long bodies past `FOLD_LINES` fold to a fixed height until opened. */
export const FoldedBody: React.FC<{ lineCount: number; className?: string; children: React.ReactNode }> = ({ lineCount, className, children }) => {
  const foldable = lineCount > FOLD_LINES;
  const [open, setOpen] = React.useState(false);
  return (
    <div className="flex flex-col gap-1">
      <div
        className={cn(
          className,
          foldable && !open && 'max-h-[26rem] overflow-hidden [mask-image:linear-gradient(to_bottom,black_80%,transparent)]',
        )}
      >
        {children}
      </div>
      {foldable && (
        <div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            className="h-6 gap-1 px-1.5 typography-micro font-medium text-muted-foreground hover:bg-interactive-hover hover:text-foreground"
          >
            <Icon name={open ? 'arrow-up-s' : 'arrow-down-s'} className="size-3" />
            <span>{open ? 'Show less' : `Show all ${lineCount} lines`}</span>
          </Button>
        </div>
      )}
    </div>
  );
};

export const TerminalReport: React.FC<{ text: string }> = ({ text }) => {
  const blocks = React.useMemo(() => parseTerminalReport(text), [text]);
  const lineCount = React.useMemo(() => terminalReportLineCount(blocks), [blocks]);
  return (
    <div className="pb-1 pt-1" data-terminal-report="">
      <FoldedBody lineCount={lineCount} className="flex min-w-0 flex-col gap-3 [&>*]:shrink-0">
        {blocks.map((block, index) => (
          <Block key={index} block={block} afterTitle={index > 0 && blocks[index - 1].kind === 'title'} />
        ))}
      </FoldedBody>
    </div>
  );
};
