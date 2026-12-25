import React from "react";

type ScrollShadowProps = React.HTMLAttributes<HTMLElement> & {
  as?: React.ElementType;
  /** Height of the fade in pixels. */
  size?: number;
  hideTopShadow?: boolean;
  /** Also look again when the content changes. Off for content that streams. */
  observeMutations?: boolean;
};

/** A scroll area whose top and bottom edges fade while there is more to scroll to. The fades are CSS (`data-scroll-shadow`). */
export const ScrollShadow = React.forwardRef<HTMLElement, ScrollShadowProps>(
  ({ as: Component = "div", size = 48, hideTopShadow = false, observeMutations = true, style, ...rest }, ref) => {
    const innerRef = React.useRef<HTMLElement | null>(null);
    const setRefs = React.useCallback((element: HTMLElement | null) => {
      innerRef.current = element;
      if (typeof ref === "function") ref(element);
      else if (ref) ref.current = element;
    }, [ref]);

    React.useEffect(() => {
      const element = innerRef.current;
      if (!element) return;

      // On fractional pixels the end of the scroll can fall just short of the full height.
      const update = () => {
        const below = element.scrollHeight - element.scrollTop - element.clientHeight;
        element.toggleAttribute("data-top-scroll", !hideTopShadow && element.scrollTop > 1);
        element.toggleAttribute("data-bottom-scroll", below > 1);
      };
      let frame = 0;
      const updateSoon = () => {
        frame ||= requestAnimationFrame(() => {
          frame = 0;
          update();
        });
      };

      update();
      element.addEventListener("scroll", update, { passive: true });
      const resizeObserver = new ResizeObserver(updateSoon);
      resizeObserver.observe(element);
      const mutationObserver = observeMutations ? new MutationObserver(updateSoon) : null;
      mutationObserver?.observe(element, { childList: true, subtree: true, characterData: true });

      return () => {
        cancelAnimationFrame(frame);
        element.removeEventListener("scroll", update);
        resizeObserver.disconnect();
        mutationObserver?.disconnect();
      };
    }, [hideTopShadow, observeMutations]);

    return (
      <Component
        {...rest}
        ref={setRefs}
        data-scroll-shadow="true"
        style={{ ...style, "--scroll-shadow-size": `${size}px` } as React.CSSProperties}
      />
    );
  },
);

ScrollShadow.displayName = "ScrollShadow";
