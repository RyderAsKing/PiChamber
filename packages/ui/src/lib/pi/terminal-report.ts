import { stripAnsi } from './ansi';

/**
 * Extension messages (`pi.sendMessage`) are written for Pi's terminal:
 * boxed titles, `Label: value` lines, and tables or bar charts lined up with
 * spaces. Read as Markdown they collapse into one paragraph, so the chat
 * reads them as a report instead. Pure and generic: nothing here knows any
 * extension. Lines keep their ANSI escapes; `plain` is only for deciding.
 */

export type TerminalReportBlock =
  /** A boxed title (`╭─╮ │ Title │ ╰─╯`). */
  | { kind: 'title'; text: string }
  /** A line that introduces the aligned block under it; its closing `(…)` is its hint. */
  | { kind: 'heading'; text: string; hint?: string }
  /** `Label: value` lines, in order; a label's closing `(…)` is its hint. */
  | { kind: 'fields'; rows: TerminalReportField[] }
  /** A line drawn across (`────`): a divider. */
  | { kind: 'rule' }
  /** Lines of prose; each stays its own line. */
  | { kind: 'text'; lines: string[] }
  /** An indented run, common indent removed: column rows keep their spacing, sentences read as text. */
  | { kind: 'aligned'; rows: TerminalReportRow[] };

export interface TerminalReportField { label: string; hint?: string; value: string }

export interface TerminalReportRow {
  /** The line without its indent (ANSI kept). */
  text: string;
  /** Spaces it sat in from the block's edge, for nesting. */
  indent: number;
  /** Columns or bars: draw in mono so they line up. Otherwise it is a sentence. */
  columns: boolean;
}

const BOX_TOP = /^\s*[╭┌╔╒╓][─━═\s]*[╮┐╗╕╖]?\s*$/;
const BOX_SIDE = /^\s*[│┃║]/;
const BOX_BOTTOM = /^\s*[╰└╚╘╙][─━═\s]*[╯┘╝╛╜]?\s*$/;
const DRAWING = /[─-╿▀-▟]/;
const RULE = /^\s*[─━═┄┅┈┉╌╍]{3,}\s*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const FENCE = /^\s*(```|~~~)/m;
// A label is a short phrase before the first colon: no sentence punctuation,
// no URL, balanced brackets.
const FIELD = /^([A-Za-z][^:]{0,59}?):\s+(\S.*)$/;

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** Spacing that lines things up: an indent, a run of 3+ spaces inside, or drawing characters. */
const isAligned = (plain: string): boolean => (
  (indentOf(plain) >= 2 && !LIST_ITEM.test(plain))
  || /\S {3,}\S/.test(plain)
  || DRAWING.test(plain)
);

const balanced = (text: string): boolean => (
  (text.split('(').length === text.split(')').length) && (text.split('[').length === text.split(']').length)
);

const fieldOf = (plain: string): TerminalReportField | null => {
  const match = FIELD.exec(plain);
  if (!match) return null;
  const label = match[1].trim();
  if (/[·—–;!?]|\/\//.test(label) || !balanced(label) || label.split(' ').length > 8) return null;
  // `Context (session accounting): …` reads as Context, with the aside under it.
  const aside = /^(.+?)\s*\(([^()]+)\)$/.exec(label);
  return aside
    ? { label: aside[1], hint: aside[2], value: match[2].trim() }
    : { label, value: match[2].trim() };
};

/** `LINE ITEMS (ANOMALIES: HIT<85%)` reads as Line items, with the aside in normal case. */
const headingOf = (text: string): Extract<TerminalReportBlock, { kind: 'heading' }> => {
  const aside = /^(.+?)\s*\(([^()]+)\)$/.exec(text);
  if (!aside) return { kind: 'heading', text };
  const hint = aside[2].trim();
  return { kind: 'heading', text: aside[1], hint: /[a-z]/.test(hint) ? hint : hint.toLowerCase() };
};

/** Lined up on purpose: drawing characters, or a run of two or more spaces inside the line. Such a line must not wrap. */
export const hasColumns = (plain: string): boolean => DRAWING.test(plain) || /\S {2,}\S/.test(plain.trim());

/**
 * Whether text is laid out for a terminal, so Markdown would break it: a
 * box or bar, or at least two lined-up lines. Markdown (a fence, a table)
 * keeps the Markdown renderer.
 */
export const isTerminalReport = (text: string | undefined): boolean => {
  if (!text) return false;
  const plain = stripAnsi(text);
  if (FENCE.test(plain)) return false;
  const lines = plain.split(/\r?\n/).filter((line) => line.trim() && !line.trimStart().startsWith('|'));
  if (lines.some((line) => DRAWING.test(line))) return true;
  return lines.filter(isAligned).length >= 2;
};

/** `[name]` … `[/name]` around the whole message: the terminal's frame, not content. */
const unwrap = (lines: string[]): string[] => {
  const first = lines.findIndex((line) => line.trim());
  let last = lines.length - 1;
  while (last > first && !lines[last].trim()) last -= 1;
  const open = first >= 0 ? /^\s*\[([\w.-]+)\]\s*$/.exec(stripAnsi(lines[first])) : null;
  if (!open || last <= first || stripAnsi(lines[last]).trim() !== `[/${open[1]}]`) return lines;
  return lines.slice(first + 1, last);
};

const LABELLED = /^[^\s:][^:]{0,28}:\s/;

const rowsOf = (lines: string[]): TerminalReportRow[] => {
  const indents = lines.map((line) => indentOf(stripAnsi(line)));
  const common = indents.length ? Math.min(...indents) : 0;
  const rows = lines.map((line, index) => ({
    // ANSI escapes sit before the text, so only cut leading spaces.
    text: line.replace(/^ +/, '').trimEnd(),
    indent: indents[index] - common,
    columns: hasColumns(stripAnsi(line)),
  }));
  // `upstream switch: 0` among `wire switch:     0` rows is one of them whose label ran long.
  const sibling = (row: TerminalReportRow, other: TerminalReportRow | undefined) => (
    other?.columns && other.indent === row.indent && LABELLED.test(stripAnsi(other.text))
  );
  return rows.map((row, index) => (
    !row.columns && LABELLED.test(stripAnsi(row.text)) && (sibling(row, rows[index - 1]) || sibling(row, rows[index + 1]))
      ? { ...row, columns: true }
      : row
  ));
};

export const parseTerminalReport = (text: string): TerminalReportBlock[] => {
  const lines = unwrap(text.replace(/\r\n?/g, '\n').split('\n'));
  // Aligned runs gather raw lines here and become rows at the end.
  type Draft = Exclude<TerminalReportBlock, { kind: 'aligned' }> | { kind: 'aligned'; lines: string[] };
  const blocks: Draft[] = [];
  const push = (block: Draft) => blocks.push(block);
  const last = () => blocks[blocks.length - 1];
  let joinable = false; // A blank line ends the run, so the next line starts a block.

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const plain = stripAnsi(line);
    if (!plain.trim()) {
      joinable = false;
      continue;
    }

    if (BOX_TOP.test(plain)) {
      const inner: string[] = [];
      let j = i + 1;
      while (j < lines.length && BOX_SIDE.test(stripAnsi(lines[j]))) {
        const content = stripAnsi(lines[j]).trim().replace(/^[│┃║]/, '').replace(/[│┃║]$/, '').trim();
        if (content) inner.push(content);
        j += 1;
      }
      if (j < lines.length && BOX_BOTTOM.test(stripAnsi(lines[j])) && inner.length) {
        push({ kind: 'title', text: inner[0] });
        if (inner.length > 1) push({ kind: 'text', lines: inner.slice(1) });
        i = j;
        joinable = false;
        continue;
      }
    }

    if (RULE.test(plain)) {
      push({ kind: 'rule' });
      joinable = false;
      continue;
    }

    if (isAligned(plain)) {
      const prev = last();
      if (joinable && prev?.kind === 'aligned') prev.lines.push(line);
      else push({ kind: 'aligned', lines: [line] });
      joinable = true;
      continue;
    }

    const next = lines[i + 1] !== undefined ? stripAnsi(lines[i + 1]) : '';
    if (next.trim() && isAligned(next) && !BOX_TOP.test(next) && !RULE.test(next) && plain.trim().length <= 100) {
      push(headingOf(plain.trim().replace(/:$/, '')));
      joinable = false;
      continue;
    }

    const field = fieldOf(plain.trim());
    const prev = last();
    if (field) {
      // Field groups a blank line apart read as one list.
      if (prev?.kind === 'fields') prev.rows.push(field);
      else push({ kind: 'fields', rows: [field] });
    } else if (joinable && prev?.kind === 'text') {
      prev.lines.push(line.trim());
    } else {
      push({ kind: 'text', lines: [line.trim()] });
    }
    joinable = true;
  }

  // No box: a first line that opens with a capitalised name (`CACHE REPORT (…) — 6 requests`) titles the report.
  const first = blocks.findIndex((block) => block.kind !== 'fields');
  const opener = first >= 0 ? blocks[first] : undefined;
  if (opener?.kind === 'text' && !blocks.some((block) => block.kind === 'title')) {
    const caps = /^((?:[A-Z][A-Z0-9&/-]*\s+)*[A-Z][A-Z0-9&/-]+)\b\s*(.*)$/.exec(stripAnsi(opener.lines[0]));
    if (caps && /\s/.test(caps[1]) && caps[1].length >= 6) {
      const rest = [caps[2].replace(/^[—–:-]\s*/, '').trim(), ...opener.lines.slice(1)].filter(Boolean);
      // The title goes first, ahead of any fields above the line.
      blocks.splice(first, 1);
      blocks.unshift({ kind: 'title', text: caps[1] }, ...(rest.length ? [{ kind: 'text' as const, lines: rest }] : []));
    }
  }

  // Or a short first line standing alone (`Subagent cost`, then a blank line) names it.
  const lone = blocks[0];
  if (lone?.kind === 'text' && lone.lines.length === 1 && blocks.length > 1 && !blocks.some((block) => block.kind === 'title')) {
    const line = stripAnsi(lone.lines[0]).trim();
    if (line.length <= 48 && !/[:·]/.test(line) && !/[.;,!?…]$/.test(line) && line.split(' ').length <= 6) blocks[0] = { kind: 'title', text: line };
  }

  return blocks.map((block): TerminalReportBlock => (block.kind === 'aligned' ? { kind: 'aligned', rows: rowsOf(block.lines) } : block));
};

/**
 * A field's value as the thing it says first and the note after it:
 * `sqlite (unified-only)` is sqlite, noted unified-only; `idle — max 4442 < 50000`
 * is idle, noted the rest. A value with nothing short up front stays whole.
 */
export const splitFieldValue = (value: string): { lead: string; note?: string } => {
  const dash = /^(.{1,32}?)\s+[—–]\s+(\S.*)$/.exec(value);
  if (dash && !dash[1].includes('(')) return { lead: dash[1], note: dash[2] };
  const paren = /^([^()]{1,24}?)\s+\((.*)$/.exec(value);
  if (!paren) return { lead: value };
  // `(a)` loses its brackets; `(a) — b` reads a — b.
  const closed = /^([^()]*)\)\s*(?:[—–:;,]\s*)?(.*)$/.exec(paren[2]);
  if (!closed) return { lead: value };
  return { lead: paren[1], note: [closed[1].trim(), closed[2].trim()].filter(Boolean).join(' — ') };
};

/** A lead that is a share (`3%`), as 0–100, for a meter beside it. */
export const fieldPercent = (lead: string): number | null => {
  const match = /^(\d{1,3}(?:\.\d+)?)%$/.exec(stripAnsi(lead).trim());
  if (!match) return null;
  const percent = Number(match[1]);
  return percent <= 100 ? percent : null;
};

/** Lines a report runs to, for folding long ones. */
export const terminalReportLineCount = (blocks: readonly TerminalReportBlock[]): number => blocks.reduce((sum, block) => {
  if (block.kind === 'fields') return sum + block.rows.length;
  if (block.kind === 'text') return sum + block.lines.length;
  if (block.kind === 'aligned') return sum + block.rows.length;
  return sum + 1;
}, 0);
