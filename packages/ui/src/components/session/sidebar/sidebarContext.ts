import React from 'react';
import type { Session } from '@/lib/chat/types';
import type { SessionUIState } from '@/sync/session-ui-types';

/** Something permanent the user has to confirm, unless they turned the question off. */
export interface DeleteRequest {
  title: string;
  description: string;
  run: () => void;
}

/** What every row and list in one sidebar shares. The actions never change identity. */
export interface Sidebar {
  mobileVariant: boolean;
  /** Only one folder's sessions are listed, so nothing names it or offers others. */
  isOneFolder: boolean;
  /** Touch has no hover, so row and folder actions stay visible. */
  alwaysShowActions: boolean;
  /** Archive (Shift: Delete) in place of the time on hover: pointer desktops only. */
  allowQuickArchive: boolean;
  /** The search text, trimmed and lower case; empty when not searching. */
  query: string;
  select: (sessionId: string, directory: string | null, options?: { keepPanelOpen?: boolean }) => void;
  /** Archives with Undo. */
  archive: (session: Session) => void;
  remove: (session: Session, options?: { skipConfirm?: boolean }) => void;
  confirmDelete: (request: DeleteRequest) => void;
  /** Opens a new-session draft, in a folder when one is given. */
  newSession: SessionUIState['openNewSessionDraft'];
}

export const SidebarContext = React.createContext<Sidebar | null>(null);

export const useSidebar = (): Sidebar => {
  const sidebar = React.useContext(SidebarContext);
  if (!sidebar) throw new Error('useSidebar needs a session sidebar');
  return sidebar;
};
