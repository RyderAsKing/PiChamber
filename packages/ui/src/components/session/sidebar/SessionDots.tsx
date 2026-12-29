import React from 'react';

/** Marks a session with a finished turn nobody has looked at. */
export const SessionUnreadDot: React.FC<{ label?: string }> = ({ label = 'Session complete' }) => (
  <span className="oc-step-in size-1.5 shrink-0 rounded-full bg-foreground" aria-label={label} title={label} />
);

/** Marks a session that waits on the user, in the warning color so it reads apart from the unread dot. */
export const SessionNeedsInputIndicator: React.FC<{ label: string }> = ({ label }) => (
  <span className="oc-step-in size-1.5 shrink-0 rounded-full bg-status-warning" aria-label={label} title={label} />
);
