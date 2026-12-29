import { describe, expect, test } from 'bun:test';

import { generateThemeCss } from './cssGenerator';
import { raisedSelection, withInkStates } from './inkStates';
import { themes } from './themes';

const byId = (id: string) => {
  const theme = themes.find((candidate) => candidate.metadata.id === id);
  if (!theme) throw new Error(`missing theme ${id}`);
  return theme;
};

describe('withInkStates', () => {
  test('derives hover, pressed and borders from the primary text at fixed alphas', () => {
    const dark = withInkStates(byId('pichamber-dark'));
    expect(dark.colors.interactive.hover).toBe('#dcdce00f');
    expect(dark.colors.interactive.active).toBe('#dcdce01a');
    expect(dark.colors.interactive.border).toBe('#dcdce021');

    const light = withInkStates(byId('pichamber-light'));
    expect(light.colors.interactive.hover).toBe('#2d2d340a');
    expect(light.colors.interactive.border).toBe('#2d2d3426');
  });

  test('keeps a translucent selection and derives an opaque one', () => {
    const kanagawa = byId('kanagawa-dark');
    expect(withInkStates(kanagawa).colors.interactive.selection).toBe(kanagawa.colors.interactive.selection);

    const jetbrains = withInkStates(byId('jetbrains-dark'));
    expect(jetbrains.colors.interactive.selection).toBe('#dfe1e526');
  });

  test('leaves text colours alone', () => {
    const theme = byId('gruvbox-light');
    expect(withInkStates(theme).colors.surface).toEqual(theme.colors.surface);
  });

  test('every built-in theme emits valid hex for the derived states', () => {
    for (const theme of themes) {
      const css = generateThemeCss(theme);
      for (const name of ['interactive-hover', 'interactive-active', 'interactive-border', 'interactive-border-hover']) {
        const value = css.match(new RegExp(`\\s--${name}: ([^;!]+)`))?.[1]?.trim();
        expect({ theme: theme.metadata.id, name, value: /^#[0-9a-f]{8}$/i.test(value ?? '') })
          .toEqual({ theme: theme.metadata.id, name, value: true });
      }
    }
  });
});

describe('raisedSelection', () => {
  test('lifts a light theme onto its brightest surface', () => {
    const nightowl = byId('nightowl-light');
    expect(raisedSelection(nightowl)?.fill).toBe(nightowl.colors.surface.elevated);

    // Gruvbox's elevated surface is darker than its page.
    const gruvbox = byId('gruvbox-light');
    expect(raisedSelection(gruvbox)?.fill).toBe(gruvbox.colors.surface.background);
  });

  test('fills a dark theme with its text colour, since its surfaces can be darker than the frame', () => {
    expect(raisedSelection(byId('pichamber-dark'))).toEqual({
      fill: 'rgb(220 220 224 / 0.13)',
      shadow: 'inset 0 0 0 1px rgb(220 220 224 / 0.05)',
    });
  });

  test('every built-in theme declares the raised row', () => {
    for (const theme of themes) {
      const css = generateThemeCss(theme);
      expect({ theme: theme.metadata.id, fill: /--interactive-raised: \S/.test(css), shadow: /--interactive-raised-shadow: \S/.test(css) })
        .toEqual({ theme: theme.metadata.id, fill: true, shadow: true });
    }
  });
});
