import { describe, expect, test } from 'bun:test';

import { fieldPercent, isTerminalReport, parseTerminalReport, splitFieldValue, terminalReportLineCount } from './terminal-report';

const STATUS = [
  '╭─────────────────────────────╮',
  '│      Context Analysis       │',
  '╰─────────────────────────────╯',
  'demo@dev (6a641f3) · pack: default · via http://127.0.0.1:4000',
  'storage: sqlite (unified-only)',
  '',
  'Context (session accounting): 3% (34k / 1.0M)',
  'Growth: +6.3k since last nudge',
  '',
  'Token Breakdown (sent view):',
  '  Tool       ███░░░░░░░  14%  4.5k',
  '  SysPrompt  █████████░  84%  28k',
  '',
  'Web UI: http://127.0.0.1:4000/#/session/abc',
].join('\n');

const LEDGER = [
  '[demo-cache]',
  'CACHE REPORT — 6 requests  [summary]',
  '',
  'GRAND LEDGER',
  '  total input    179.5K tok',
  '  miss breakdown:',
  '    new content     33.7K tok',
  '',
  'MODEL SWITCHES',
  '  none observed',
  '[/demo-cache]',
].join('\n');

describe('isTerminalReport', () => {
  test('a box, a bar, or two lined-up lines make a report', () => {
    expect(isTerminalReport(STATUS)).toBe(true);
    expect(isTerminalReport(LEDGER)).toBe(true);
    expect(isTerminalReport('ok\n  a    1\n  b    2')).toBe(true);
  });

  test('Markdown and plain prose stay Markdown', () => {
    expect(isTerminalReport('Done. Saved **3** files.')).toBe(false);
    expect(isTerminalReport('Steps:\n- one\n  - nested\n- two')).toBe(false);
    expect(isTerminalReport('```\n  a    1\n  b    2\n```')).toBe(false);
    expect(isTerminalReport('| a | b |\n|---|---|\n| 1 | 2 |')).toBe(false);
    expect(isTerminalReport(undefined)).toBe(false);
  });
});

describe('parseTerminalReport', () => {
  test('reads the box as a title, labels as fields, and keeps bars lined up', () => {
    expect(parseTerminalReport(STATUS)).toEqual([
      { kind: 'title', text: 'Context Analysis' },
      { kind: 'text', lines: ['demo@dev (6a641f3) · pack: default · via http://127.0.0.1:4000'] },
      {
        // A blank line between field groups does not split the list.
        kind: 'fields',
        rows: [
          { label: 'storage', value: 'sqlite (unified-only)' },
          { label: 'Context', hint: 'session accounting', value: '3% (34k / 1.0M)' },
          { label: 'Growth', value: '+6.3k since last nudge' },
        ],
      },
      { kind: 'heading', text: 'Token Breakdown', hint: 'sent view' },
      {
        kind: 'aligned',
        rows: [
          { text: 'Tool       ███░░░░░░░  14%  4.5k', indent: 0, columns: true },
          { text: 'SysPrompt  █████████░  84%  28k', indent: 0, columns: true },
        ],
      },
      { kind: 'fields', rows: [{ label: 'Web UI', value: 'http://127.0.0.1:4000/#/session/abc' }] },
    ]);
  });

  test('drops a [name] … [/name] frame, and a line over an indented block heads it', () => {
    const blocks = parseTerminalReport(LEDGER);
    expect(blocks).toEqual([
      // No box: the capitalised name it opens with is the title.
      { kind: 'title', text: 'CACHE REPORT' },
      { kind: 'text', lines: ['6 requests  [summary]'] },
      { kind: 'heading', text: 'GRAND LEDGER' },
      // Only the common indent goes; nesting stays. A sentence is not a column row.
      {
        kind: 'aligned',
        rows: [
          { text: 'total input    179.5K tok', indent: 0, columns: true },
          { text: 'miss breakdown:', indent: 0, columns: false },
          { text: 'new content     33.7K tok', indent: 2, columns: true },
        ],
      },
      { kind: 'heading', text: 'MODEL SWITCHES' },
      { kind: 'aligned', rows: [{ text: 'none observed', indent: 0, columns: false }] },
    ]);
    expect(terminalReportLineCount(blocks)).toBe(8);
  });

  test('a capitalised heading aside reads in normal case', () => {
    expect(parseTerminalReport('LINE ITEMS (ANOMALIES: HIT<85%)\n  a    1')[0]).toEqual({
      kind: 'heading',
      text: 'LINE ITEMS',
      hint: 'anomalies: hit<85%',
    });
  });

  test('a labelled row among labelled column rows stays one of them', () => {
    const [, block] = parseTerminalReport('Switches\n  model switch:    0 (0)\n  upstream switch: 0 (0)\n  wire switch:     0 (0)\n  read the seam: it moved');
    expect(block).toEqual({
      kind: 'aligned',
      rows: [
        { text: 'model switch:    0 (0)', indent: 0, columns: true },
        { text: 'upstream switch: 0 (0)', indent: 0, columns: true },
        { text: 'wire switch:     0 (0)', indent: 0, columns: true },
        // Any labelled line under labelled column rows joins them: one table, one face.
        { text: 'read the seam: it moved', indent: 0, columns: true },
      ],
    });
  });

  test('a lone short first line titles the report, and a drawn line divides it', () => {
    const blocks = parseTerminalReport('Subagent cost\n\nParent: ↑98k $0.01 (11 turns)\nNo child usage.\n────────────\nTotal: ↑98k $0.01');
    expect(blocks).toEqual([
      { kind: 'title', text: 'Subagent cost' },
      { kind: 'fields', rows: [{ label: 'Parent', value: '↑98k $0.01 (11 turns)' }] },
      { kind: 'text', lines: ['No child usage.'] },
      { kind: 'rule' },
      { kind: 'fields', rows: [{ label: 'Total', value: '↑98k $0.01' }] },
    ]);
    expect(isTerminalReport('Subagent cost\n\nParent: 1\n────────────\nTotal: 1')).toBe(true);
  });

  test('a sentence with a colon is not a field', () => {
    expect(parseTerminalReport('Note — read this: it matters\n  a    1\n  b    2')[0]).toEqual({
      kind: 'heading',
      text: 'Note — read this: it matters',
    });
    expect(parseTerminalReport('one · two: three\n\n  a    1\n  b    2')[0]).toEqual({ kind: 'text', lines: ['one · two: three'] });
  });
});

describe('splitFieldValue', () => {
  test('what a value says first leads; the rest is its note', () => {
    expect(splitFieldValue('sqlite (unified-only, json off)')).toEqual({ lead: 'sqlite', note: 'unified-only, json off' });
    expect(splitFieldValue('3% (34k / 1.0M) — includes originals')).toEqual({ lead: '3%', note: '34k / 1.0M — includes originals' });
    expect(splitFieldValue('idle — max 4442 < threshold 50000')).toEqual({ lead: 'idle', note: 'max 4442 < threshold 50000' });
    expect(splitFieldValue('+6.3k since last nudge')).toEqual({ lead: '+6.3k since last nudge' });
    expect(splitFieldValue('tags injected to LLM only (deep copy), not kept')).toEqual({ lead: 'tags injected to LLM only (deep copy), not kept' });
  });

  test('a lead that is a share gives a meter value', () => {
    expect(fieldPercent('3%')).toBe(3);
    expect(fieldPercent('97.5%')).toBe(97.5);
    expect(fieldPercent('140%')).toBeNull();
    expect(fieldPercent('33k')).toBeNull();
  });
});
