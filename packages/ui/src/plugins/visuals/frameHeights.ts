import { RecentMap } from '@/lib/recentMap';

/**
 * The height each page last reported, by its `contentKey`, so a frame that
 * mounts again (the chat remounts rows after scrolling back or switching
 * sessions) opens at it instead of a placeholder that then grows and moves the
 * transcript. The page still reports its height when it loads, and that wins.
 */
export const pageHeights = new RecentMap<number>(200);
