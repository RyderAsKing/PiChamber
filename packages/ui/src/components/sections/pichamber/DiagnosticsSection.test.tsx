import { describe, expect, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { TooltipProvider } from '@/components/ui/tooltip';
import { DiagnosticsSection } from './DiagnosticsSection';

describe('DiagnosticsSection', () => {
  test('renders lazily with Run diagnostics button and settings search anchor', () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <DiagnosticsSection hasSeparateServer={false} clientVersion="1.1.3" />
      </TooltipProvider>,
    );

    expect(markup).toContain('data-settings-item="about.diagnostics"');
    expect(markup).toContain('Diagnostics');
    expect(markup).toContain('Run diagnostics');
    expect(markup).not.toContain('Running diagnostics');
    expect(markup).not.toContain('Copy report');
  });
});
