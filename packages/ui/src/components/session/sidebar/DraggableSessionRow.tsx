import React from 'react';
import { useDraggable } from '@dnd-kit/core';

/** Lets a session row be dragged where a list accepts it; elsewhere it does nothing. */
export const DraggableSessionRow: React.FC<{
  sessionId: string;
  sessionDirectory: string | null;
  sessionTitle: string;
  children: React.ReactNode;
}> = ({ sessionId, sessionDirectory, sessionTitle, children }) => {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `session-drag:${sessionId}`,
    data: { sessionId, sessionDirectory, sessionTitle },
  });
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      onPointerDown={(event) => {
        event.stopPropagation();
        listeners?.onPointerDown?.(event);
      }}
      className={isDragging ? 'opacity-30' : undefined}
    >
      {children}
    </div>
  );
};
