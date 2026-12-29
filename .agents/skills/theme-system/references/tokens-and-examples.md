# Theme Tokens And Examples

## Token Families

### Surface

| Token | Usage |
|---|---|
| `surface.background` | Main app background |
| `surface.elevated` | Inputs, cards, panels, popovers |
| `surface.muted` | Secondary backgrounds and sidebars |
| `surface.foreground` | Primary text |
| `surface.mutedForeground` | Secondary text and hints |
| `surface.subtle` | Subtle dividers |

### Text Levels

Three text levels, each readable on every surface:

| Class | Use |
|---|---|
| `text-foreground` | Primary text: titles, body, values |
| `text-muted-foreground` | Secondary text: labels, descriptions, session details |
| `text-subtle-foreground` | Tertiary text: timestamps, counts, hints, decorative separators |

The CSS generator holds `surface.mutedForeground` to WCAG AA (4.5:1) against
the background, sidebar, and elevated surfaces, raising it toward the
foreground only when a theme falls short, and derives `--subtle-foreground`
as one readable step below it. Do not fade text with alpha
(`text-muted-foreground/60`, `text-foreground/90`); alpha steps fall below
AA and drift between call sites. Use `opacity-*` only for disabled or
transitional states.

### Type Scale

| Class | Desktop | Mobile | Use |
|---|---|---|---|
| `typography-ui-header` | 15px | 15px | Panel and dialog titles |
| `typography-ui-label` | 13.5px | 13.5px | Row titles, menu items, buttons, inputs, tool rows, the turn's "Worked for" line |
| `typography-meta` | 12.5px | 12.5px | Secondary lines, compact controls (composer pickers, `xs` buttons) |
| `typography-micro` | 12px | 12px | Timestamps, counts, badges, shortcuts |
| `typography-markdown` | 14.5px | 14.5px | Reply text and the composer's text, so what is read stands a step above the interface around it |
| `typography-code` | 13px | 12px | Code and command output blocks |

These follow the user's font-size setting; fixed sizes (`text-xs`,
`text-[11px]`) do not, so prefer the tokens.

### Interactive

| Token | Usage |
|---|---|
| `interactive.border` | Default borders |
| `interactive.hover` | Hover on clickable elements only |
| `interactive.active` | Pressed interaction state |
| `interactive.selection` | Active/selected items |
| `interactive.selectionForeground` | Text on selection |
| `interactive.focusRing` | Focus indicators |

`withInkStates` (`lib/theme/inkStates.ts`) replaces `hover`, `active`,
`border`, `borderHover`, and an opaque `selection` with the theme's
foreground at fixed alphas, for the CSS and for `currentTheme`. These
translucent fills read the same on the page, the sidebar, and cards, so do
not paint an opaque hover or border of your own. A theme's translucent
`selection` is kept, since themes tint it on purpose. Text is never derived
this way.

The open item on the app's frame (a session row, a settings page, a panel rail
button) uses the `selected-raised` utility instead of a selection fill. Its fill
and hairline come from `raisedSelection` in the same file: a lifted sheet in
light themes, ink in dark ones. Raise one item per list; a quieter choice beside
it, such as the picked folder, takes the flat `interactive.active`.

The highlighted item of a menu or select uses `interactive.active`. Menus sit on
an elevated surface, where the hover step is too faint to follow by keyboard.

### Status

Use status colors only for actual feedback.

- `status.error`: errors and validation failures
- `status.warning`: cautions
- `status.success`: successful outcomes
- `status.info`: informational feedback

Each family may expose foreground, background, and border variants.

### Primary

- `primary.base`: primary CTA
- `primary.hover`: primary hover
- `primary.foreground`: content on primary

Primary means “act”; selection means “currently active.” Do not use primary to mark ordinary selected tabs or rows.

### Syntax

Use `syntax.*` only for code display: code backgrounds/text, keywords, strings, and diff highlights. Never use syntax colors for ordinary UI chrome.

## Usage

Prefer semantic utility classes when available:

```tsx
<div className="bg-[var(--surface-elevated)] text-foreground" />
<button className="hover:bg-interactive-hover" />
```

Use `useThemeSystem()` when a library/API requires actual color values:

```tsx
const { currentTheme } = useThemeSystem();

<Chart color={currentTheme.colors.status.error} />
```

## Common Patterns

### Input Area

```tsx
<div className="bg-[var(--surface-elevated)]">
  <textarea className="bg-transparent" />
  <div className="bg-transparent">...</div>
</div>
```

Input footers stay transparent over the elevated input surface.

### Active Item

```tsx
<button className={isActive
  ? 'bg-interactive-selection text-interactive-selection-foreground'
  : 'hover:bg-interactive-hover'
} />
```

### Error Feedback

```tsx
<div className="border border-[var(--status-error-border)] bg-[var(--status-error-background)] text-foreground">
  <Icon name="error-warning" className="text-[var(--status-error)]" />
  ...
</div>
<p className="text-[var(--status-error)]">Inline error text on a normal surface</p>
```

`--status-*-foreground` is the ink for a *solid* status fill (it also backs
`--destructive-foreground`). On the tinted `--status-*-background` it renders
near-black in many themes, so tinted alerts use `text-foreground` and mark
only the icon (or a short label) with `--status-*`.

### Neutral Card

```tsx
<section className="bg-[var(--surface-elevated)] text-foreground">
  <p className="text-muted-foreground">...</p>
</section>
```

## Wrong Patterns

```tsx
<div style={{ backgroundColor: '#F2F0E5' }} />
<button className="bg-blue-500" />
<div className="hover:bg-interactive-hover">Static content</div>
<Tab className="bg-primary">Active</Tab>
```

Use theme tokens, apply hover only to interactive elements, and distinguish selection from primary actions.
