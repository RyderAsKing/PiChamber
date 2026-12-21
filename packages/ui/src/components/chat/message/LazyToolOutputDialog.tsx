import React from 'react';

import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';

const ToolOutputDialog = lazyWithChunkRecovery(() => import('./ToolOutputDialog'));

/**
 * The tool output and preview dialog, mounted from its first open on so its
 * close animation still plays. Rendering it closed would load its chunk (and
 * the @pierre/diffs stack) with every chat, and mount one dialog per message.
 */
export const LazyToolOutputDialog: React.FC<React.ComponentProps<typeof ToolOutputDialog>> = (props) => {
  const { open } = props.popup;
  const [mounted, setMounted] = React.useState(open);
  if (open && !mounted) setMounted(true);
  if (!open && !mounted) return null;
  return (
    <React.Suspense fallback={null}>
      <ToolOutputDialog {...props} />
    </React.Suspense>
  );
};
