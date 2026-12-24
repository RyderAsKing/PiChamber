import * as React from "react"

import { isIMECompositionEvent } from "@/lib/ime"
import { cn } from "@/lib/utils"

function Input({ className, type, onKeyDown, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "text-foreground file:text-foreground placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground bg-[var(--surface-elevated)] appearance-none flex h-9 w-full min-w-0 rounded-lg px-3 py-1 typography-markdown outline-none file:inline-flex file:h-7 file:border-0 file:bg-transparent file:typography-ui-label file:font-medium disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:typography-ui-label",
        // AlignUI-style ring border + transitions
        "ring-1 ring-inset ring-border/60 transition duration-200 ease-out",
        "hover:[&:not(:focus)]:bg-[var(--surface-subtle)] hover:[&:not(:focus)]:ring-transparent",
        "focus:ring-2 focus:ring-[var(--interactive-focus-ring)] focus-visible:outline-none",
        "aria-invalid:ring-[var(--status-error)] aria-invalid:focus:ring-[var(--status-error)]",
        className
      )}
      spellCheck={false}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      {...props}
      onKeyDown={(event) => {
        // The input method takes this key: Enter picks a word, Escape drops it.
        if (isIMECompositionEvent(event)) event.stopPropagation()
        else onKeyDown?.(event)
      }}
    />
  )
}

export { Input }
