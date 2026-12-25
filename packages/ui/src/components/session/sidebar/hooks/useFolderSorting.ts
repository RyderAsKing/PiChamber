import { MouseSensor, TouchSensor, closestCenter, useSensor, useSensors, type DndContextProps, type DragEndEvent } from '@dnd-kit/core';
import { useProjectsStore } from '@/stores/useProjectsStore';

const reorder = ({ active, over }: DragEndEvent) => {
  const { projects, reorderProjects } = useProjectsStore.getState();
  const from = projects.findIndex((project) => project.id === active.id);
  const to = projects.findIndex((project) => project.id === over?.id);
  if (from >= 0 && to >= 0 && from !== to) reorderProjects(from, to);
};

/** The `DndContext` props of a list of folders that dragging puts in another order. */
export const useFolderSorting = (): DndContextProps => ({
  sensors: useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
  ),
  collisionDetection: closestCenter,
  onDragEnd: reorder,
});
