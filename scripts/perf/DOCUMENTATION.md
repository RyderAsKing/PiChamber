# Performance Measurement Tooling

Owns the unattended performance capture commands and their shared Chrome
DevTools Protocol plumbing. Read this before measuring PiChamber performance
or extending these scripts. The methodology rules they enforce come from
`.agents/skills/performance-engineering/SKILL.md`.

## Commands

| Command | Answers |
|---|---|
| `bun run profile:idle` | What the app does while nobody interacts with it. |
| `bun run profile:session` | What receiving and rendering a live assistant response costs. |
| `bun run profile:interactions` | What the user waits for: cold load, switching sessions, scrolling, typing, opening panels and Settings. |
| `bun run profile:animation` | What a CSS animation costs, isolated from the app. |
| `bun run profile:browser` | A manually driven capture, for interactions that cannot be scripted. |

All of them measure a real browser over CDP. Pass `--help` to any of them for
the full option list.

## Before Measuring Anything

**Measure a production build.** A development build's render and bundle
behaviour does not represent what users run.

```bash
bun run build:ui && bun run build:web
cd <a project directory> && node <repo>/packages/web/bin/cli.js serve --port 4599 --foreground
```

`profile:idle`, `profile:session` and `profile:interactions` need a running server; `profile:animation`
serves its own fixture and needs nothing.

## profile:idle

Loads the app, lets it settle, then records a window during which no input is
delivered. Everything it reports is therefore work the app performs while the
user is doing nothing — the class of regression users notice as fan noise,
battery drain, and a permanently busy tab.

Reports per second of idle time: main-thread busy time, script, style
recalculation and layout time and counts, DOM node / document / frame /
listener growth, heap trajectory including a least-squares growth rate, a CPU
sampling profile with self time per function, and attribution of timer,
animation-frame and observer work to the call site that scheduled it.

```bash
# Baseline, then compare a change against it and fail on a budget.
bun run profile:idle -- --url http://127.0.0.1:4599 --output artifacts/before
bun run profile:idle -- --url http://127.0.0.1:4599 --baseline artifacts/before --budget-cpu 5
```

Scenario options reach a specific mounted state, because idle cost depends on
what is mounted: `--session`, `--panel <mode>`, `--expand-projects`, and
`--expand-sessions`.

## profile:interactions

Dispatches real input over CDP and reports, per scenario, the median across
`--rounds` of: time until the scenario's own DOM signal was painted (`ready`),
main-thread time past 50 ms per task (`blocked`), the longest gap between
frames, and script, layout and style time. A scenario whose signal never
arrives throws, so a click that missed cannot report a good number.

```bash
bun run profile:interactions -- --url http://127.0.0.1:4599 --sessions <long>,<long>,<short> --output artifacts/before
bun run profile:interactions -- --url http://127.0.0.1:4599 --sessions <long>,<long>,<short> --baseline artifacts/before
```

`--sessions` takes ids from the open project; use two long transcripts and a
short one. `--only <scenario,...>` repeats a noisy scenario with more rounds.
Compare only runs from the same machine with nothing else running. The switch
scenarios count a message as ready once it is visible, also when it still shows
its loading placeholder, so check a change to how messages first render frame
by frame too.

## Network request volume (profile:idle)

The idle report also measures network volume over CDP, which the CPU/heap
sections cannot see: every `Network.requestWillBeSent` is recorded with its
method and URL pathname. Query string values are never stored or printed
(they carry local paths and tokens); only sorted query parameter names are
kept, e.g. `GET /api/git/check{?directory}`.

Each row also reports `distinct`: how many different full query strings the
group contained. The query strings are held in memory only to compute that
count. `count` far above `distinct` means identical requests repeated (a
missing cache or dedupe); `count == distinct` means per-entity fan-out.

Requests whose pathname starts with `/api/` form the API table; everything
else (scripts, styles, images, fonts, `data:`/`blob:` URLs) counts as
static/other. WebSocket connections (`Network.webSocketCreated`) and
EventSource streams (`type === "EventSource"`) are counted separately.

`idle-summary.json` carries the result under `network`:

- `settle`: startup plus settle phase (the final page load through the end of settling; when `--panel` or `--expand-projects` reloads the page, only the reload is counted, so the window always covers exactly one boot),
  so one-off startup traffic stays distinguishable from steady state.
- `idle`: the input-free recording window only, with `totalApi`,
  `apiPerMinute`, `totalStatic`, `wsOpened`, `sseOpened`, and `grouped`
  (`METHOD pathname`, count plus per-minute, sorted by count desc).
- `cycle`: present only with `--cycle-panels`; see below.

A run that records zero requests and zero sockets reports a `livenessWarning`
instead of a clean zero: page load always issues requests, so an empty capture
is a disabled instrument, not a quiet app.

### Panel-switch refetches

```bash
bun run profile:idle -- --url http://127.0.0.1:4599 --cycle-panels git,terminal,files
bun run profile:idle -- --url http://127.0.0.1:4599 --cycle-panels git,terminal --cycle-rounds 5 --cycle-dwell-ms 3000
bun run profile:idle -- --url http://127.0.0.1:4599 --budget-requests-per-minute 20
```

`--cycle-panels <mode,mode,...>` reproduces the exact user interaction under
investigation: after the input-free idle window it clicks each right-rail
context-panel button in order (`files` is an alias for the `file` mode,
`diff` resolves to the git surface like `openContextSurface` does), dwells
`--cycle-dwell-ms` per mode (default 2000), and repeats the sequence
`--cycle-rounds` times (default 3). Requests between one activation and the
next are attributed to the switch that preceded them.

Each switch is verified against an independent DOM signal (the rail button
reports pressed and the `aside[data-context-panel]` panel is laid out open);
the run throws when a switch does not take effect, when a rail button is
missing (e.g. a content-driven surface with no tab), or when a mode name is
unknown. `--budget-requests-per-minute <n>` fails the run when idle API
req/min exceeds it, and `--baseline` comparisons print the idle (and settle)
API req/min delta next to the metric table.

## profile:session

Opens the app in a reusable browser profile, creates a session through the
page's authenticated Pi API, dispatches a prompt, and records until the session
reports itself idle. No input is synthesised; the prompt is the only stimulus.
Setup requests deliberately run in the page so pairing credentials and UI
passwords never enter profiler arguments or process output.

Streaming is judged by responsiveness, not totals, so the report leads with the
long-task distribution, a timeline-trace breakdown naming where time went,
running animations, the application's own stream counters, and output-normalised
metrics.

```bash
bun run profile:session -- --url http://127.0.0.1:4599 --dir <project directory>
# What an idle session costs while a different session is active elsewhere:
bun run profile:session -- --view-session <idle session id> --expand-projects --expand-sessions
# Hosted-mobile tablet capture with a tool-heavy prompt:
bun run profile:session -- --url http://127.0.0.1:4599/mobile.html --viewport tablet \
  --prompt "Inspect this repository using several small read and search tool calls, then summarize the findings."
```

`--viewport` records the preset and its dimensions in `session-summary.json`,
so desktop, phone, and tablet runs cannot be mistaken for the same scenario.
Use `mobile.html` when measuring the hosted-mobile application rather than only
the desktop application at a narrow viewport.

This command calls a real model. Use a cheap one; `--model` overrides the
configured selection. The default prompt deliberately avoids tools, so mobile
tool-card streaming requires an explicit tool-heavy prompt.

## profile:animation

Serves an isolated fixture and measures each animation variant directly, so a
comparison takes seconds instead of an application rebuild plus a streamed
response.

```bash
bun run profile:animation
bun run profile:animation -- --variant border-color --count 8
```

Measured on this repository's fixture, at any element count from 1 to 32:

| Animated property | Style recalculations/sec | Layouts/sec |
|---|---|---|
| none | 0 | 0 |
| `transform` (rotate, translate, scale) | 0 | 0 |
| `opacity`, `filter` | 0 | 0 |
| `rotate` (the individual property) | 60 | 0 |
| `background-position` | 60 | 0 |
| `border-color` | 60 | 0 |
| `box-shadow` | 60 | 0 |
| `width` | 60 | 60 |

Animate `transform` and `opacity`. Anything else recalculates style on every
frame for as long as the animation runs, and geometry properties add layout on
top. Note that `rotate: 360deg` is *not* equivalent to
`transform: rotate(360deg)` in cost.

Add a variant to `animation-fixture.html` to measure a property or technique
that is not listed.

## Reading The Results

Every run writes a JSON summary next to any raw capture, so results can be
compared later without re-running:

- `profile:idle` → `idle-summary.json`, `cpu-profile.cpuprofile`
- `profile:session` → `session-summary.json`, `cpu-profile.cpuprofile`

`--baseline <directory>` prints a per-metric delta table against a previous run
of the same command. `--budget-*` options make the command exit non-zero, so the
same invocation works as an investigation tool and as a regression gate.

Artifacts can reveal project paths and endpoint names. They are gitignored; do
not publish them without review.

## Validity Guarantees

These commands fail loudly rather than reporting a clean result, because each
of these failure modes once produced a confident, wrong "everything is fast":

- **Throttled renderer.** Chrome stops producing frames and throttles timers for
  windows it considers backgrounded or occluded. Launch flags disable that, and
  every run measures frame liveness and warns when the renderer was not
  producing frames.
- **Missing trace data.** `RunTask` is only emitted under the
  disabled-by-default timeline category. A capture without it would report zero
  long tasks; the missing-task case is reported instead.
- **A scenario that never ran.** A session belonging to a directory the browser
  is not viewing renders nothing and produces a perfectly quiet profile.
  `profile:session` verifies visible message or character growth together with
  message-list render counters. Character growth is required as an alternative
  because a virtualized large history can replace rows without increasing the
  number of mounted message elements.

Preserve this property when extending these scripts. A metric reading zero must
be a measurement, never a disabled instrument.

The in-app Performance overlay is a separate interactive HUD
(`packages/ui/src/lib/perf/DOCUMENTATION.md`). Leave it off during these
captures. It adds a frame sampler and DOM updates that are not part of the
workload under test.

## Methodology Rules

- **Never report an "after" without a "before" on the identical scenario and
  build.** Rebuild the unchanged version and re-run it, however inconvenient.
  Expect plausible fixes to change nothing.
- **A sampling profiler cannot explain native work.** Self time in `(program)`
  only means the time was not in interpreted JavaScript. Use the trace
  breakdown, which names parsing, style, layout, layerization, paint and raster.
- **Normalise when the workload varies.** Assistant responses differ in length
  between runs, so per-second totals are not comparable; `profile:session`
  reports output-normalised metrics for this reason.
- **Revert what you cannot measure.** A change that does not move its target
  metric is unvalidated complexity, not a small win.
- **Reproduction may need production scale you do not have.** A threshold effect
  is invisible below its threshold. Compare the reporter's scale against yours
  on the dimension the code keys on before concluding a bug is absent.

## Module Layout

| File | Responsibility |
|---|---|
| `cdp.mjs` | Chrome launch and shutdown, target discovery, minimal CDP client. Owns the anti-throttling launch flags. The screenshot script and `test:pwa-layout` use it too. |
| `cli.mjs` | What the commands share at the terminal: option parsing with number checks, the artifact directory, JSON files, tables, baseline deltas, and budgets. |
| `capture.mjs` | Scenario setup (sidebar expansion, settling; always before the measured window) and recording: metric samples, frame liveness, CPU profile, trace, stream counters. |
| `metrics.mjs` | Metric derivations shared by the profilers: growth rates, percentiles, long-task and trace-event summaries. |
| `cpu-profile.mjs` | Aggregates `Profiler.stop()` output into self time per function. |
| `idle-probe.mjs` | Page-side instrumentation installed before application code runs; attributes scheduled work to the call site that scheduled it. Must never change observable behaviour. |
| `network.mjs` | Network-volume helpers for the idle profiler: report-safe URL sanitizing (pathnames plus query names, never values), settle/idle/cycle window summaries, `--cycle-panels` mode normalization, and the rail click with its check. |
| `animation-fixture.html` | Isolated animation variants for `profile:animation`. |
