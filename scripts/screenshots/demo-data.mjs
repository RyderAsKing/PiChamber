// The made-up content the seed writes, and the text the pages wait for.
import { readFileSync } from 'node:fs';

export const readFixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').trimEnd();

// Ids are fixed so pages can open a session by URL. `reply` is text that only
// shows once the transcript has rendered.
const session = (id, reply) => ({ id, reply, path: `/?session=${id}` });
const demoSession = (tail, reply) => session(`0193f6a0-5b1e-7c2d-9e3f-4a5b6c7d8${tail}`, reply);

export const SESSIONS = {
  demo: demoSession('e9f', 'autosave default changed to true'),
  visuals: demoSession('ea1', 'The pass rate climbed from 82% to 96% this week.'),
  agents: demoSession('ea2', 'The reviewer found one blocking issue in billing.ts.'),
  choices: demoSession('ea3', 'Going with the split header.'),
  tools: demoSession('eb7', 'Zero-amount invoices now skip the charge and are still marked paid.'),
  crew: demoSession('eb8', 'The crew finished: the tester found a failing invoice test.'),
  board: demoSession('eb9', 'Five of seven release checks pass; the invoice tests still fail.'),
  links: demoSession('eba', 'Both exports are done.'),
  extraFolder: demoSession('ebc', 'The notes ask for a light mark on dark themes.'),
  math: demoSession('ebb', 'The Pythagorean theorem relates the sides'),
  separator: demoSession('ebd', 'The reply ends with their signature:'),
  damaged: demoSession('ebe', 'Session file could not be read'),
};

/** In the folder Night Shift's sandbox can read, outside the project. */
export const EXTRA_FOLDER_FILE = {
  path: 'code/design-notes/logo.md',
  content: '# Logo\n\n- Use a light mark on dark themes.\n- Keep the background transparent.\n- Never stretch the mark.\n',
};

export const INSIDE_LINK = 'Project icon';
export const OUTSIDE_LINK = 'Baked model';

// Short sessions across the folders, for the sidebar views. Their only message is their title.
const shelfSession = (number, folder, title, hoursAgo, state = {}) => (
  { ...session(`0193f6a0-000${number}-7000-8000-00000000000${number}`, title), folder, title, hoursAgo, ...state }
);

export const SHELF = {
  open: shelfSession(1, 'repo', 'Add retry with backoff to the billing client', 0.3),
  sandboxed: shelfSession(2, 'night-shift', 'Fix the dark logo on the dark theme', 2),
  snoozed: shelfSession(3, 'chamber-mono', 'Plan the docs restructure', 20, { snooze: true }),
  archived: shelfSession(4, 'acme-web', 'Rename the checkout helpers', 1, { archived: true }),
  oldArchived: shelfSession(5, 'dotfiles', 'Draft the release notes', 5 * 24, { archived: true }),
  // Acme Web's own extension is a scripted model, so a capture can send here without a provider.
  scripted: shelfSession(6, 'acme-web', 'Pick a header for the pricing page', 3),
};

// The scripted model (fixtures/scripted-model.ts) knows these three prompts and texts by heart.
export const CHOICES_PROMPT = 'Mock up three headers for the pricing page.';
export const NOTICES_PROMPT = 'Run the release checks.';
export const IDLE_PROMPT = 'Start the nightly backup.';
export const IDLE_REPLY = 'Started the nightly backup. I will report when it finishes.';
export const IDLE_NOTICE = 'Nightly backup finished: 3 projects, 0 errors';

// The last check keeps running, so a capture shows the turn mid-way.
export const RELEASE_CHECKS = [
  { name: 'lint', ms: 300, notice: 'lint passed: 0 warnings' },
  { name: 'unit tests', ms: 300, notice: 'unit tests passed: 214 of 214' },
  { name: 'e2e', ms: 120_000, notice: 'e2e passed' },
];

const choicePage = (body) => `<style>
.h{display:grid;gap:10px}
.h h1{font-size:17px;font-weight:600;margin:0;letter-spacing:-0.01em}
.h p{margin:0;color:var(--pc-muted);font-size:12px;line-height:1.45}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.btn{font-size:12px;font-weight:500;border-radius:8px;padding:6px 10px;border:1px solid var(--pc-border)}
.btn.main{background:var(--pc-fg);color:var(--pc-bg);border-color:var(--pc-fg)}
.tag{font-size:11px;color:var(--pc-muted);border:1px solid var(--pc-border);border-radius:999px;padding:2px 8px}
.seg{display:inline-flex;border:1px solid var(--pc-border);border-radius:8px;overflow:hidden;font-size:11px}
.seg span{padding:4px 9px}
.seg .on{background:var(--pc-surface);font-weight:500}
.box{border:1px solid var(--pc-border);border-radius:10px;padding:10px 12px;display:grid;gap:4px}
.box strong{font-size:18px;font-weight:600;font-variant-numeric:tabular-nums}
.box span{font-size:11px;color:var(--pc-muted)}
</style>
<div class="h">${body}</div>`;

/** The arguments of the `render_choices` call. */
export const CHOICES = {
  title: 'Which pricing header?',
  options: [
    {
      label: 'Centered',
      description: 'Headline, billing toggle, one button',
      html: choicePage('<div style="text-align:center;display:grid;gap:10px;justify-items:center"><span class="tag">Pricing</span><h1>Simple plans for every team</h1><p>Start free. Upgrade when you need more seats.</p><div class="seg"><span class="on">Monthly</span><span>Yearly</span></div><span class="btn main">Start free</span></div>'),
    },
    {
      label: 'Split',
      description: 'Copy on the left, the popular plan on the right',
      html: choicePage('<div style="display:grid;grid-template-columns:1.2fr 1fr;gap:12px;align-items:center"><div style="display:grid;gap:8px"><h1>Simple plans for every team</h1><p>Start free. Upgrade when you need more seats.</p><div class="row"><span class="btn main">Start free</span><span class="btn">Compare plans</span></div></div><div class="box"><span>Team, most popular</span><strong>$12</strong><span>per seat, each month</span></div></div>'),
    },
    {
      label: 'Compact',
      description: 'One line, for a page that leads with the table',
      html: choicePage('<div class="row" style="justify-content:space-between"><h1>Pricing</h1><div class="row"><div class="seg"><span class="on">Monthly</span><span>Yearly</span></div><span class="btn main">Start free</span></div></div><p>Every plan includes unlimited projects.</p>'),
    },
  ],
};

export const CREW_RUNS = [
  {
    id: 'scout-3c1d', agent: 'scout', status: 'done', model: 'openai/gpt-5-mini', time: '0:38', tokens: '8.2k',
    task: 'Map the billing change and the code that calls it.',
    answer: '`billing.ts` adds `paidAt` and formats amounts with `Intl.NumberFormat`. The invoice email and `src/index.ts` call `formatAmount`.',
  },
  {
    id: 'tester-7f2a', agent: 'tester', status: 'failed', model: 'anthropic/claude-sonnet-4-5', time: '1:12', tokens: '11.4k',
    task: 'Run the billing tests and add one for zero totals.',
    step: 'bash node --test billing.test.ts',
    answer: '`skips zero-amount invoices` fails: `charge()` throws `amount must be positive` before the invoice is marked paid.',
  },
  {
    id: 'reviewer-9b44', agent: 'reviewer', status: 'done', model: 'anthropic/claude-sonnet-4-5', time: '0:51', tokens: '6.1k',
    task: 'Review the change with the scout and tester findings.',
    answer: '**Blocking:** the zero-total path. **Suggestion:** test `formatAmount` with a negative amount.',
  },
];

export const BOARD = {
  release: '1.4.0',
  checks: [
    { id: 'lint', name: 'Lint', area: 'web', status: 'pass', seconds: 14 },
    { id: 'types', name: 'Type check', area: 'web', status: 'pass', seconds: 41 },
    { id: 'unit', name: 'Unit tests', area: 'billing', status: 'fail', seconds: 72, log: ['billing.test.ts', '✗ skips zero-amount invoices', '  Error: amount must be positive'] },
    { id: 'e2e', name: 'Checkout flow', area: 'web', status: 'pass', seconds: 188 },
    { id: 'migrate', name: 'Migrations', area: 'db', status: 'pass', seconds: 23 },
    { id: 'bundle', name: 'Bundle size', area: 'web', status: 'pass', seconds: 9 },
    { id: 'invoice', name: 'Invoice emails', area: 'billing', status: 'fail', seconds: 35, log: ['invoice.test.ts', '✗ formats a zero total', '  Expected "$0.00", got "-"'] },
  ],
};
