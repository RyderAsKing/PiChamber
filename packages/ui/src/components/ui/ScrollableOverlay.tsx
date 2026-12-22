import React from "react";
import { cn } from "@/lib/utils";
import { OverlayScrollbar } from "./OverlayScrollbar";
import { ScrollShadow } from "./ScrollShadow";

type ScrollableOverlayProps = React.HTMLAttributes<HTMLElement> & {
  as?: React.ElementType;
  outerClassName?: string;
  disableHorizontal?: boolean;
  observeMutations?: boolean;
  fillContainer?: boolean;
  /** Prevent scroll from propagating to parent when at boundaries */
  preventOverscroll?: boolean;
  useScrollShadow?: boolean;
  scrollShadowSize?: number;
  /** Suppress the top fade (e.g. when sticky headers sit at the top edge). */
  hideTopScrollShadow?: boolean;
  userIntentOnly?: boolean;
  /** Forwarded to the inner element (e.g. textarea). */
  disabled?: boolean;
};

export const ScrollableOverlay = React.forwardRef<HTMLElement, ScrollableOverlayProps>(
  ({
    className,
    outerClassName,
    as: Component = "div",
    disableHorizontal = false,
    observeMutations = true,
    fillContainer = true,
    preventOverscroll = false,
    useScrollShadow = false,
    scrollShadowSize,
    hideTopScrollShadow = false,
    userIntentOnly = false,
    ...rest
  }, ref) => {
    const containerRef = React.useRef<HTMLElement | null>(null);
    React.useImperativeHandle(ref, () => containerRef.current as HTMLElement, []);

    const scroller = {
      ...rest,
      ref: containerRef,
      className: cn(
        "overlay-scrollbar-target overlay-scrollbar-container",
        preventOverscroll && "overscroll-none",
        fillContainer ? "flex-1 min-h-0 w-full" : "flex-none w-full h-auto",
        disableHorizontal ? "overflow-y-auto overflow-x-hidden" : "overflow-auto",
        className
      ),
    };

    return (
      <div
        className={cn(
          "relative flex flex-col min-h-0 w-full overflow-hidden",
          preventOverscroll && "overscroll-none",
          outerClassName
        )}
      >
        {useScrollShadow
          ? <ScrollShadow as={Component} size={scrollShadowSize} hideTopShadow={hideTopScrollShadow} observeMutations={observeMutations} {...scroller} />
          : <Component {...scroller} />}
        <OverlayScrollbar
          containerRef={containerRef}
          disableHorizontal={disableHorizontal}
          observeMutations={observeMutations}
          userIntentOnly={userIntentOnly}
        />
      </div>
    );
  }
);

ScrollableOverlay.displayName = "ScrollableOverlay";
