import React from 'react';
import { subscribeRuntimeEndpointWillChange } from '@/lib/runtime-switch';
import { sessionEvents } from '@/lib/sessionEvents';
import { DirectoryExplorerDialog } from './DirectoryExplorerDialog';

/** The Add folder dialog, opened from anywhere through `sessionEvents`. */
export const SessionDialogs: React.FC = () => {
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => sessionEvents.onDirectoryRequest(() => setOpen(true)), []);
  // Its folders belong to the server being left.
  React.useEffect(() => subscribeRuntimeEndpointWillChange(() => setOpen(false)), []);
  return <DirectoryExplorerDialog open={open} onOpenChange={setOpen} />;
};
