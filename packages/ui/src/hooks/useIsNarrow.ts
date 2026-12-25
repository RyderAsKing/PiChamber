import React from 'react';

/** Whether the element is less than `width` pixels wide, for a layout whose menu has to follow too. */
export const useIsNarrow = (ref: React.RefObject<HTMLElement | null>, width: number): boolean => {
  const [isNarrow, setIsNarrow] = React.useState(false);
  React.useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setIsNarrow(node.clientWidth < width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, width]);
  return isNarrow;
};
