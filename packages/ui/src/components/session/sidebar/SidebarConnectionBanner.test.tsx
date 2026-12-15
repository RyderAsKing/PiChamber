import { describe, expect, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SidebarConnectionBanner } from './SidebarConnectionBanner';

const render = (connection: 'ready' | 'loading' | 'error' | 'unavailable', daemonStarting: boolean): string => (
  renderToStaticMarkup(React.createElement(SidebarConnectionBanner, { connection, daemonStarting }))
);

describe('SidebarConnectionBanner', () => {
  test('says Pi is starting while the daemon is on its first start', () => {
    const html = render('error', true);
    expect(html).toContain('Starting Pi…');
    expect(html).toContain('role="status"');
    expect(html).toContain('--status-info-border');
    expect(html).not.toContain('Unable to reach server');
  });

  test('keeps the unreachable alert for every other failure', () => {
    for (const connection of ['error', 'unavailable'] as const) {
      const html = render(connection, false);
      expect(html).toContain('Unable to reach server');
      expect(html).toContain('role="alert"');
      expect(html).toContain('--status-error-border');
    }
  });

  test('renders nothing while connected or loading', () => {
    expect(render('ready', false)).toBe('');
    expect(render('loading', true)).toBe('');
  });
});
