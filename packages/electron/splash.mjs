// Theme colors known before the UI loads, and the page shown while it starts.

import { nativeTheme } from 'electron';

import { text } from './host-records.mjs';
import { readSettings } from './settings-store.mjs';

const splashColors = () => {
  const settings = readSettings();
  return {
    light: { background: text(settings.splashBgLight) || '#f5f5f4', foreground: text(settings.splashFgLight) || '#1c1917' },
    dark: { background: text(settings.splashBgDark) || '#0c0a09', foreground: text(settings.splashFgDark) || '#fafaf9' },
  };
};

/**
 * What Chromium should follow. `themeMode` is the user's intent and
 * `themeVariant` only what it resolved to when sent: in `system` mode the OS
 * decides even if the variant says otherwise.
 */
export const resolveThemeSource = ({ themeMode, themeVariant, useSystemTheme }) => {
  if (themeMode === 'system' || useSystemTheme === true) return 'system';
  return [themeMode, themeVariant].find((theme) => theme === 'light' || theme === 'dark') || 'system';
};

// Shown before the first paint and in the strip a resize uncovers. It has to
// match the theme, or a light window flashes dark.
export const windowBackgroundColor = () => (
  splashColors()[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'].background
);

const CUBE_TOP = 'M50 3 91 27 50 51 9 27Z';
const CUBE_LEFT = 'M9 27 50 51V97L9 73Z';
const CUBE_RIGHT = 'M50 51 91 27V73L50 97Z';
const CUBE_OUTLINE = 'M50 3 91 27V73L50 97 9 73V27Z';
const PI_GLYPH = 'M28 31H72 M38 31V68 M62 31V55C62 64 67 68 75 68';

const splashHtml = () => {
  const { light, dark } = splashColors();
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    :root {
      color-scheme: light dark;
      --background: ${light.background};
      --stroke: ${light.foreground};
      --face: color-mix(in srgb, var(--stroke) 15%, transparent);
    }
    @media (prefers-color-scheme: dark) {
      :root { --background: ${dark.background}; --stroke: ${dark.foreground}; }
    }
    body { margin: 0; display: grid; place-items: center; height: 100vh; background: var(--background); }
    path { stroke-linecap: round; stroke-linejoin: round; }
    @keyframes sweep {
      from { transform: translate(-110px, -110px); }
      to { transform: translate(110px, 110px); }
    }
    .sweep { animation: sweep 1.8s cubic-bezier(0.4, 0, 0.2, 1) infinite; }
    @media (prefers-reduced-motion: reduce) { .sweep { animation: none; } }
  </style>
</head>
<body>
  <svg width="120" height="120" viewBox="0 0 100 100" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="PiChamber loading icon">
    <defs>
      <linearGradient id="shimmer" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="100">
        <stop offset="35%" stop-color="var(--stroke)" stop-opacity="0"/>
        <stop offset="50%" stop-color="var(--stroke)"/>
        <stop offset="65%" stop-color="var(--stroke)" stop-opacity="0"/>
      </linearGradient>
      <mask id="mark" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
        <path d="${CUBE_TOP}" fill="white" opacity="0.3"/>
        <path d="${CUBE_LEFT}" fill="white" opacity="0.55"/>
        <path d="${CUBE_RIGHT}" fill="white" opacity="0.85"/>
        <path d="${CUBE_OUTLINE}" stroke="white" stroke-width="2.5"/>
        <path d="${PI_GLYPH}" stroke="white" stroke-width="6"/>
      </mask>
    </defs>
    <path d="${CUBE_TOP}" fill="var(--face)" opacity="0.25"/>
    <path d="${CUBE_LEFT}" fill="var(--face)" opacity="0.45"/>
    <path d="${CUBE_RIGHT}" fill="var(--face)" opacity="0.7"/>
    <path d="${CUBE_OUTLINE}" stroke="var(--stroke)" stroke-width="2.5" opacity="0.6"/>
    <path d="${PI_GLYPH}" stroke="var(--stroke)" stroke-width="6" opacity="0.75"/>
    <g mask="url(#mark)">
      <rect x="-50" y="-50" width="200" height="200" fill="url(#shimmer)" class="sweep"/>
    </g>
  </svg>
</body>
</html>`;
};

export const splashUrl = () => `data:text/html;charset=utf-8,${encodeURIComponent(splashHtml())}`;
