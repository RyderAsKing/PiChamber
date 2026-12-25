const isSameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

const formatDateLabel = (value: string | number) => {
  const targetDate = new Date(value);
  const today = new Date();

  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);

  if (isSameDay(targetDate, today)) {
    return "Today";
  }
  if (isSameDay(targetDate, yesterday)) {
    return "Yesterday";
  }
  const formatted = targetDate.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  return formatted.replace(',', '');
};

export const formatSessionDateLabel = (updatedMs: number): string => {
  const today = new Date();
  const updatedDate = new Date(updatedMs);

  if (isSameDay(updatedDate, today)) {
    const diff = Date.now() - updatedMs;
    if (diff < 60_000) return "Just now";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}min ago`;
    return `${Math.floor(diff / 3_600_000)}h ago`;
  }

  return formatDateLabel(updatedMs);
};

export const formatSessionCompactDateLabel = (updatedMs: number): string => {
  const diff = Math.max(0, Date.now() - updatedMs);

  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const week = 7 * day;
  const month = 30 * day;
  const year = 365 * day;

  if (diff < hour) {
    return `${Math.max(1, Math.floor(diff / minute))}m`;
  }
  if (diff < day) {
    return `${Math.floor(diff / hour)}h`;
  }
  if (diff < week) {
    return `${Math.floor(diff / day)}d ago`;
  }
  if (diff < 5 * week) {
    return `${Math.floor(diff / week)}w ago`;
  }
  if (diff < year) {
    return `${Math.floor(diff / month)}mo`;
  }
  return `${Math.floor(diff / year)}y ago`;
};

/** Where sidebar content starts, from either edge: the shared column gutter (`px-2`) plus a row's own padding (`px-3`), following the user's padding scale like those classes do. The session scroller itself stays full-width so the overlay scrollbar can sit on the sidebar edge. */
export const sidebarContentInsetX = 'calc(1.25rem * var(--padding-scale, 1))';

/** Chrome shared by session rows and session-shaped actions (show more). */
export const sidebarRowIconClassName = 'size-4 shrink-0';
export const sidebarRowLabelClassName = 'min-w-0 truncate typography-ui-label font-normal';
export const sidebarSessionRowClassName =
  'group relative my-0.5 flex w-full cursor-pointer items-center gap-1.5 rounded-xl px-3 py-2 text-left transition-colors hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50';
