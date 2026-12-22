import React from 'react';

import { Button } from '@/components/ui/button';
import { Icon } from "@/components/icon/Icon";
import { JsonTreeViewer } from './JsonTreeViewer';
import { errorMessage } from '@/lib/errorMessage';

/** A JSON file as a tree, with one step to open or close all of it. */
export const JsonTreeView = React.memo(function JsonTreeView({ jsonString }: { jsonString: string }) {
  const viewerRef = React.useRef<{ expandAll: () => void; collapseAll: () => void }>(null);
  const parsed = React.useMemo(() => {
    if (!jsonString.trim()) return { error: 'Empty JSON content' };
    try {
      return { data: JSON.parse(jsonString) as unknown };
    } catch (error) {
      return { error: errorMessage(error, 'Invalid JSON') };
    }
  }, [jsonString]);

  if ('error' in parsed) {
    return (
      <div className="rounded-md border border-[var(--interactive-border)] bg-[var(--syntax-base-background)] p-4">
        <div className="mb-1 font-medium text-[var(--surface-foreground)]">Invalid JSON</div>
        <div className="font-mono text-xs text-[var(--surface-mutedForeground)]">{parsed.error}</div>
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-center gap-1 border-b border-[var(--interactive-border)] px-2 py-1">
        <Button variant="ghost" size="xs" onClick={() => viewerRef.current?.expandAll()} className="gap-1 text-xs text-muted-foreground">
          <Icon name="arrow-down-s" className="h-3 w-3" />
          Expand all
        </Button>
        <Button variant="ghost" size="xs" onClick={() => viewerRef.current?.collapseAll()} className="gap-1 text-xs text-muted-foreground">
          <Icon name="arrow-up-s" className="h-3 w-3" />
          Collapse all
        </Button>
      </div>
      <div className="max-h-full overflow-auto bg-[var(--syntax-base-background)] py-1">
        <JsonTreeViewer ref={viewerRef} data={parsed.data} />
      </div>
    </div>
  );
});
