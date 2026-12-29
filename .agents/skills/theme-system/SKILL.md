---
name: theme-system
description: Use when creating or modifying PiChamber UI components, styling, colors, buttons, visual states, themes, or icons.
---

# Theme System

## Core Rules

- Use semantic PiChamber theme tokens; never hardcode hex colors or generic Tailwind palette colors.
- Use shared UI primitives before introducing feature-local controls.
- Use the shared `Button`; do not create button wrappers such as `ButtonSmall` or `ButtonLarge`.
- Every dropdown-style value-picker trigger (shows current value, opens a picker) takes its chrome from `dropdownTriggerVariants` in `packages/ui/src/components/ui/dropdown-trigger.ts` (sizes: `sm` dense h-6, `default` forms h-8; native `SelectTrigger` consumes it). Call sites add layout classes only (width/truncation) — never re-declare border/radius/bg/hover. Deliberately chrome-less pickers (chat composer, headers) are the only exception.
- Use the sprite-based `Icon`; never import icons directly from `@remixicon/react`.
- Apply hover tokens only to interactive elements.
- Use status colors only for actual status/feedback.
- Use the three text levels (`text-foreground`, `text-muted-foreground`, `text-subtle-foreground`) and the `typography-*` scale; do not add alpha-faded text or hardcoded font sizes.
- Use selection tokens for selected state and primary tokens for primary actions.

## Load References By Task

| Task | Required reference |
|---|---|
| Choosing colors/tokens or reviewing styled examples | `references/tokens-and-examples.md` |
| Adding, converting, storing, or generating icons | `references/icons.md` |
| Adding built-in or custom themes | `references/adding-themes.md` |

Load every matching reference before editing. Settings work must also load `settings-ui-patterns`; user-facing or accessible text must load `locale-ui-patterns`.

## Token Decision

1. Code display -> `syntax.*`
2. Error/warning/success/info -> `status.*`
3. Primary CTA -> `primary.*`
4. Hover/pressed/focus -> `interactive.*`
5. Selected/active state -> `interactive.selection*`
6. Background/text/border layer -> `surface.*` and semantic utility classes

Prefer CSS variables/classes for component styling. Use `useThemeSystem()` only when an API requires resolved color values.

## Button Contract

Use `Button` from `packages/ui/src/components/ui/button.tsx`.

| Variant | Use |
|---|---|
| `default` | Primary local action |
| `solid` | The one action that finishes a flow (Add, Clone, Create, Commit); disabled, it loses its fill |
| `outline` | Visible secondary action |
| `secondary` | Soft secondary action |
| `ghost` | Quiet row/toolbar action |
| `destructive` | Destructive action |
| `chip` | Compact selectable option with `aria-pressed` |
| `link` | Rare inline text action |

| Size | Use |
|---|---|
| `xs` | Dense row/list control |
| `sm` | Compact action |
| `default` | Standard action |
| `lg` | Prominent action |
| `icon` | Icon-only square action |

Do not hardcode button height/padding when a size variant exists. Do not recreate selection/destructive styling with ad-hoc classes.

## Icon Contract

```tsx
import { Icon } from '@/components/icon/Icon';

<Icon name="check" className="size-4" />
```

Use `IconName` for icon values stored in arrays, objects, state, or config. `Icon` has no `size` prop. Run `bun run icons:generate` when introducing a sprite name, and never edit `sprite.ts` manually. Load `references/icons.md` for the complete workflow.

## Animation Contract

Animate only `transform` and `opacity`. The compositor drives those; every other
property recalculates style on each frame for as long as the animation runs, and
geometry properties add layout on top. Measured on this repository's fixture,
identical at any element count from 1 to 32:

| Animated property | Style recalculations/sec | Layouts/sec |
|---|---|---|
| `transform`, `opacity`, `filter` | 0 | 0 |
| `rotate` (the individual property) | 60 | 0 |
| `background-position`, `border-color`, `box-shadow` | 60 | 0 |
| `width` and other geometry | 60 | 60 |

- `rotate: 360deg` is not a cheap synonym for `transform: rotate(360deg)`.
  Prefer the `transform` form.
- Cost applies for the entire time an animation runs, so an indicator tied to a
  long-running operation pays it continuously. An indicator that is not
  conveying anything should not be animating.
- `will-change`, wrapper elements, `contain`, and `steps()` timing do not make a
  non-composited property cheap. Only changing the property does.
- Do not force static elements onto GPU layers (`translateZ(0)`, `translate3d`,
  `will-change`) as a speed hint. Each forced layer also promotes whatever
  overlaps it; a global `button svg { translateZ(0) }` rule produced ~125 layers
  (vs ~29) and ~30% more main-thread work per frame while anything animated.
- For a highlight sweeping across text, reuse `components/chat/ShimmerGlint`
  (a masked copy moved with `transform`) instead of animating a
  `background-clip: text` gradient, which repaints every frame (~68ms/s vs ~4ms/s).
- Verify with `bun run profile:animation` rather than reasoning about it; add a
  variant to `scripts/perf/animation-fixture.html` for a technique not covered.
  See `scripts/perf/DOCUMENTATION.md`.
- Pausing while unfocused: with the `pauseAnimationsWhenUnfocused` setting on,
  `MotionPauseEffect` puts `data-motion-paused` on `<html>` whenever the window
  is unfocused or the page is hidden. CSS animations and transitions pause
  globally and the known indicators take the reduced-motion still look (see
  the `html[data-motion-paused]` block in `packages/ui/src/index.css`).
  JS-driven motion loops (rAF or interval that repaints) must stop via
  `useMotionPaused()` or `isMotionPaused()`; ordinary timers and counters keep
  ticking. The `WorkingMark` pixel ticker drops its 90 ms interval while paused
  and steps once a second on the shared 1000 ms ticker, so it wakes with the
  counters; CSS holds its cells still. CSS cannot
  pause `motion/react` animations (WAAPI), so `Text` renders its
  `generate-effect` variant as the static variant while paused; new
  auto-running motion animations must consult `useMotionPaused()`/
  `isMotionPaused()` the same way.
- Paused cadence: while `data-motion-paused` / `useMotionPaused()` is active,
  live streamed rows and panels throttle content through
  `usePausedThrottledValue` on the shared 1000 ms duration ticker (1 s list
  membership and main-chat answer text, 3 s item content and rail answer rows
  — the rail skips the 1 s pass), and live durations use that same channel, so
  counters and throttled updates land in one frame; focused or setting-off
  stays live. The channel is the leaf `packages/ui/src/lib/ticker.ts`
  (`subscribeToTicker`), which `WorkingMark` reads without importing hooks or
  stores.

## Verification

- Animations are limited to `transform` and `opacity`, or their cost was measured and accepted.
- No hardcoded/palette colors were introduced.
- Buttons use shared variants and sizes.
- Icons use `Icon`/`IconName`, and generated sprite changes are intentional.
- Hover, selection, primary, and status semantics are distinct.
- Light/dark/high-contrast and long-text states remain legible.
- Relevant type-check, visual/runtime validation, and generated-asset checks ran.
