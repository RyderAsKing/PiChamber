/**
 * The height each page last reported, so a frame that mounts again (the chat
 * remounts rows after scrolling back or switching sessions) opens at it
 * instead of a placeholder that then grows and moves the transcript. Keyed by
 * the page's HTML; the page still reports its height when it loads, and that
 * wins. Bounded: the oldest page is forgotten first.
 */

const MAX_REMEMBERED = 200;

const heights = new Map<string, number>();

/** A short key for a page: its length and an FNV-1a hash of its HTML. */
export const pageHeightKey = (html: string): string => {
    let hash = 0x811c9dc5;
    for (let index = 0; index < html.length; index += 1) {
        hash ^= html.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return `${html.length}:${(hash >>> 0).toString(36)}`;
};

export const rememberedPageHeight = (key: string): number | undefined => heights.get(key);

export const rememberPageHeight = (key: string, height: number): void => {
    heights.delete(key);
    heights.set(key, height);
    if (heights.size > MAX_REMEMBERED) {
        const oldest = heights.keys().next().value;
        if (oldest !== undefined) heights.delete(oldest);
    }
};
