import React from 'react';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import { cn } from '@/lib/utils';
import {
  SETTINGS_DESCRIPTION_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
} from '@/components/sections/shared/SettingsSection';

interface SettingsPageLayoutProps {
  /** Page content */
  children: React.ReactNode;
  /** Optional page title shown above settings content. */
  title?: React.ReactNode;
  /** Optional line above the title: a link back to the page this one opened from. */
  titleAbove?: React.ReactNode;
  /** Optional content rendered before a string/number page title. */
  titleLeading?: React.ReactNode;
  /** Optional content rendered after a string/number page title. */
  titleAccessory?: React.ReactNode;
  /** Optional supporting description under the page title. */
  description?: React.ReactNode;
  /** Optional content rendered at the end of the header row (before save status). */
  headerEnd?: React.ReactNode;
  /** Additional className for the content container */
  className?: string;
  /** Additional className for the outer ScrollableOverlay */
  outerClassName?: string;
}

/**
 * Standard layout wrapper for settings page content.
 * UI Kit: max-width 840px, padding 32px vertical / 48px horizontal.
 */
export const SettingsPageLayout: React.FC<SettingsPageLayoutProps> = ({
  children,
  className,
  outerClassName,
  title,
  titleAbove,
  titleLeading,
  titleAccessory,
  description,
  headerEnd,
}) => {
  // Only render chrome when there is visible header content; an empty row
  // would read as excess top padding (e.g. mobile pages whose title lives in
  // the app header).
  const hasHeader = title != null || description != null || headerEnd != null;
  const isPlainTitle = typeof title === 'string' || typeof title === 'number';
  const hasTitleChrome = titleLeading != null || titleAccessory != null;

  return (
    // The edge fade says a long page continues past the fold.
    <ScrollableOverlay
      useScrollShadow
      scrollShadowSize={16}
      outerClassName={cn('h-full', outerClassName)}
      className="w-full @container"
    >
      <div
        className={cn(
          'mx-auto max-w-[840px] space-y-0 px-6 py-5 @3xl:px-10 @3xl:py-7',
          // The window's close button lies over the page, so where the page
          // fills the pane, everything in it stays left of that button.
          '@max-[54rem]:in-data-[settings-window]:pr-13!',
          // The first visible section never needs the top divider, no matter
          // which platform-conditional sections above it rendered null.
          '[&>section:first-of-type]:border-t-0 [&>section:first-of-type]:pt-0',
          className
        )}
      >
        {hasHeader && (
          // Wraps rather than squeezes. The action cluster never shrinks, so on
          // a narrow pane it used to starve the title until the name was a
          // single letter and an ellipsis; giving the title block a basis lets
          // the actions drop to their own line instead.
          <div className="mb-2 flex flex-wrap items-start justify-between gap-x-4 gap-y-3 pb-6">
            {/* Mobile pages carry their title in the app header; an empty title
                block would still claim the first line and push the actions down. */}
            {title != null || description != null ? (
            <div className="min-w-0 flex-1 basis-64 space-y-1">
              {titleAbove != null ? <div className="mb-3">{titleAbove}</div> : null}
              {title != null ? (
                isPlainTitle ? (
                  hasTitleChrome ? (
                    <div className="flex min-w-0 items-center gap-2">
                      {titleLeading}
                      <h1 className={cn(SETTINGS_PAGE_TITLE_CLASS, 'min-w-0 truncate')}>{title}</h1>
                      {/* A status badge carries a fixed word; compressing it
                          wraps the text inside its own pill. */}
                      <span className="shrink-0">{titleAccessory}</span>
                    </div>
                  ) : (
                    <h1 className={SETTINGS_PAGE_TITLE_CLASS}>{title}</h1>
                  )
                ) : (
                  title
                )
              ) : null}
              {description != null ? (
                typeof description === 'string' || typeof description === 'number' ? (
                  <p className={SETTINGS_DESCRIPTION_CLASS}>{description}</p>
                ) : (
                  description
                )
              ) : null}
            </div>
            ) : null}
            {/* Never wider than the pane: an action cluster sized to its content
                ran off narrow (phone) panes instead of wrapping its buttons. Its
                children may shrink too, so a page toolbar wraps inside the pane. */}
            {headerEnd != null ? (
              <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center justify-end gap-3 [&>*]:min-w-0 [&>*]:max-w-full">
                {headerEnd}
              </div>
            ) : null}
          </div>
        )}
        {children}
      </div>
    </ScrollableOverlay>
  );
};
