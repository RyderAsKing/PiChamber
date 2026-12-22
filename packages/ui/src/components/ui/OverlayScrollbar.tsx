import React from "react";
import { cn } from "@/lib/utils";

type OverlayScrollbarProps = {
  containerRef: React.RefObject<HTMLElement | null>;
  className?: string;
  disableHorizontal?: boolean;
  /** Follow added and removed children. Off for lists that size a stable child. */
  observeMutations?: boolean;
  /** Stay hidden, e.g. while the app itself scrolls. */
  suppressVisibility?: boolean;
  /** Show only for scrolling the user started. */
  userIntentOnly?: boolean;
};

type Axis = "vertical" | "horizontal";
type Thumb = { length: number; offset: number };

const TRACK_INSET = 8;
const MIN_THUMB = 32;
const HIDE_DELAY_MS = 1000;
const USER_INTENT_WINDOW_MS = 1000;
const NO_THUMB: Thumb = { length: 0, offset: 0 };
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
const USER_EVENTS = ["wheel", "touchstart", "touchmove", "keydown"];

const readAxis = (element: HTMLElement, axis: Axis) => (axis === "vertical"
  ? { view: element.clientHeight, content: element.scrollHeight, position: element.scrollTop }
  : { view: element.clientWidth, content: element.scrollWidth, position: element.scrollLeft });

const measureThumb = (element: HTMLElement, axis: Axis): Thumb => {
  const { view, content, position } = readAxis(element, axis);
  if (content <= view) return NO_THUMB;
  const track = Math.max(view - TRACK_INSET * 2, 0);
  const length = Math.max(MIN_THUMB, Math.min(track, (view / content) * track));
  return { length, offset: (position / (content - view)) * Math.max(track - length, 0) };
};

const isSameThumb = (a: Thumb, b: Thumb) => Math.abs(a.length - b.length) < 0.5 && Math.abs(a.offset - b.offset) < 0.5;

export const OverlayScrollbar: React.FC<OverlayScrollbarProps> = ({
  containerRef,
  className,
  disableHorizontal = false,
  observeMutations = true,
  suppressVisibility = false,
  userIntentOnly = false,
}) => {
  const [visible, setVisible] = React.useState(false);
  const [thumbs, setThumbs] = React.useState<Record<Axis, Thumb>>({ vertical: NO_THUMB, horizontal: NO_THUMB });
  const hideTimeoutRef = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  const isHoveringRef = React.useRef(false);
  const suppressRef = React.useRef(suppressVisibility);
  const dragRef = React.useRef<{ axis: Axis; pointer: number; position: number } | null>(null);

  const hideSoon = React.useCallback(() => {
    clearTimeout(hideTimeoutRef.current);
    if (isHoveringRef.current) return;
    hideTimeoutRef.current = setTimeout(() => setVisible(false), HIDE_DELAY_MS);
  }, []);

  React.useEffect(() => {
    suppressRef.current = suppressVisibility;
    if (!suppressVisibility || dragRef.current) return;
    clearTimeout(hideTimeoutRef.current);
    setVisible(false);
  }, [suppressVisibility]);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let userScrolledAt = 0;
    let measureFrame = 0;
    let scrollFrame = 0;

    const measure = () => {
      const vertical = measureThumb(container, "vertical");
      const horizontal = disableHorizontal ? NO_THUMB : measureThumb(container, "horizontal");
      setThumbs((previous) => (isSameThumb(previous.vertical, vertical) && isSameThumb(previous.horizontal, horizontal)
        ? previous
        : { vertical, horizontal }));
    };
    const measureSoon = () => {
      measureFrame ||= requestAnimationFrame(() => {
        measureFrame = 0;
        measure();
      });
    };
    const onUserEvent = (event: Event) => {
      if (event.type !== "keydown" || SCROLL_KEYS.has((event as KeyboardEvent).key)) userScrolledAt = Date.now();
    };
    const onScroll = () => {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = requestAnimationFrame(() => {
        measure();
        const isShown = dragRef.current !== null
          || (!suppressRef.current && (!userIntentOnly || Date.now() - userScrolledAt <= USER_INTENT_WINDOW_MS));
        setVisible(isShown);
        if (isShown) hideSoon();
      });
    };

    measure();
    container.addEventListener("scroll", onScroll, { passive: true });
    container.addEventListener("input", measureSoon, true);
    container.addEventListener("load", measureSoon, true);
    if (userIntentOnly) USER_EVENTS.forEach((type) => container.addEventListener(type, onUserEvent, { passive: true }));

    const resizeObserver = new ResizeObserver(measureSoon);
    // Observing an element twice does nothing, and removed ones are let go with it.
    const observeSizes = () => [container, ...container.children].forEach((element) => resizeObserver.observe(element));
    observeSizes();
    const mutationObserver = observeMutations
      ? new MutationObserver(() => {
          observeSizes();
          measureSoon();
        })
      : null;
    mutationObserver?.observe(container, { childList: true });

    return () => {
      container.removeEventListener("scroll", onScroll);
      container.removeEventListener("input", measureSoon, true);
      container.removeEventListener("load", measureSoon, true);
      USER_EVENTS.forEach((type) => container.removeEventListener(type, onUserEvent));
      resizeObserver.disconnect();
      mutationObserver?.disconnect();
      clearTimeout(hideTimeoutRef.current);
      cancelAnimationFrame(scrollFrame);
      cancelAnimationFrame(measureFrame);
    };
  }, [containerRef, disableHorizontal, hideSoon, observeMutations, userIntentOnly]);

  const startDrag = (event: React.PointerEvent<HTMLDivElement>, axis: Axis) => {
    const container = containerRef.current;
    if (!container) return;
    dragRef.current = {
      axis,
      pointer: axis === "vertical" ? event.clientY : event.clientX,
      position: readAxis(container, axis).position,
    };
    setVisible(true);
    clearTimeout(hideTimeoutRef.current);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const drag = (event: React.PointerEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    const start = dragRef.current;
    if (!start || !container) return;
    const { view, content } = readAxis(container, start.axis);
    const isVertical = start.axis === "vertical";
    const travel = Math.max(view - TRACK_INSET * 2 - thumbs[start.axis].length, 1);
    const moved = (isVertical ? event.clientY : event.clientX) - start.pointer;
    container[isVertical ? "scrollTop" : "scrollLeft"] = start.position + (moved / travel) * (content - view);
  };

  const endDrag = () => {
    if (!dragRef.current) return;
    dragRef.current = null;
    hideSoon();
  };

  const shownAxes = (["vertical", "horizontal"] as const).filter((axis) => thumbs[axis].length > 0);
  if (shownAxes.length === 0) return null;

  return (
    <div className={cn("overlay-scrollbar", className)} aria-hidden="true" style={{ opacity: visible ? 1 : 0 }}>
      {shownAxes.map((axis) => {
        const { length, offset } = thumbs[axis];
        return (
          <div
            key={axis}
            className="overlay-scrollbar__thumb"
            data-overlay-scrollbar-thumb={axis}
            style={axis === "vertical"
              ? { height: length, top: TRACK_INSET + offset, right: TRACK_INSET / 2 }
              : { width: length, height: 6, left: TRACK_INSET + offset, bottom: TRACK_INSET / 2 }}
            onPointerDown={(event) => startDrag(event, axis)}
            onPointerMove={drag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onMouseEnter={() => {
              isHoveringRef.current = true;
              clearTimeout(hideTimeoutRef.current);
            }}
            onMouseLeave={() => {
              isHoveringRef.current = false;
              hideSoon();
            }}
          />
        );
      })}
    </div>
  );
};
