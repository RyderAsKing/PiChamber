import React from 'react';
import { PatchDiff } from '@pierre/diffs/react';

import type { DiffViewMode } from '../DiffViewToggle';
import { usePierreThemeConfig } from '../usePierreThemeConfig';
import { PlainDiffFallback } from './PlainDiffFallback';
import { ToolErrorBoundary } from './ToolPartChrome';
import { TOOL_DIFF_METRICS, TOOL_DIFF_UNSAFE_CSS } from './toolPartStyles';

// Loaded lazily from ToolPart: this is the only part of the tool card that
// needs @pierre/diffs' rendering stack (Shiki core + regex engines), so the
// eager chat graph stays free of it and the chunk downloads on the first
// rendered tool diff.

interface ToolPartDiffPreviewProps {
    diff: string;
    diffViewMode: DiffViewMode;
}

const ToolPartDiffPreview: React.FC<ToolPartDiffPreviewProps> = React.memo(({ diff, diffViewMode }) => {
    const { theme, themeType } = usePierreThemeConfig();
    const options = React.useMemo(
        () => ({
            diffStyle: diffViewMode === 'side-by-side' ? 'split' as const : 'unified' as const,
            diffIndicators: 'classic' as const,
            hunkSeparators: 'line-info-basic' as const,
            lineDiffType: 'none' as const,
            disableFileHeader: true,
            maxLineDiffLength: 1000,
            expansionLineCount: 20,
            overflow: 'wrap' as const,
            theme,
            themeType,
            unsafeCSS: TOOL_DIFF_UNSAFE_CSS,
        }),
        [diffViewMode, theme, themeType]
    );

    return (
        <div className="typography-code px-1 pb-1 pt-0">
            <ToolErrorBoundary resetKey={diff} fallback={() => <PlainDiffFallback diff={diff} />}>
                <PatchDiff
                    patch={diff}
                    metrics={TOOL_DIFF_METRICS}
                    options={options}
                    className="block w-full"
                />
            </ToolErrorBoundary>
        </div>
    );
});

ToolPartDiffPreview.displayName = 'ToolPartDiffPreview';

export default ToolPartDiffPreview;
