import { isRecord } from '@/lib/isRecord';

export type PreviewElementMetadata = {
  frame: 'top';
  tag: string;
  text: string;
  selector: string;
  path: string;
  bounds: { x: number; y: number; width: number; height: number };
  center: { x: number; y: number };
  attributes: Record<string, string>;
  computedStyle: Record<string, string>;
  ancestry: Array<{ tag: string; id?: string; className?: string; selectorPart: string }>;
};

const hasEach = (value: unknown, type: 'string' | 'number', keys: string[]): boolean =>
  isRecord(value) && keys.every((key) => typeof value[key] === type);

const isStringRecord = (value: unknown): boolean =>
  isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');

/**
 * The message comes from the previewed page, which may be anything, so every
 * part that is read later is checked here.
 */
export const isPreviewElementMetadata = (value: unknown): value is PreviewElementMetadata =>
  isRecord(value)
  && hasEach(value, 'string', ['tag', 'text', 'selector', 'path'])
  && hasEach(value.bounds, 'number', ['x', 'y', 'width', 'height'])
  && hasEach(value.center, 'number', ['x', 'y'])
  && isStringRecord(value.attributes)
  && isStringRecord(value.computedStyle)
  && Array.isArray(value.ancestry)
  && value.ancestry.every((entry) => hasEach(entry, 'string', ['selectorPart']));

export const formatPreviewAnnotationMarkdown = ({
  pageUrl,
  viewport,
  devicePixelRatio,
  target,
  screenshotAttached,
  intro,
}: {
  pageUrl: string;
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  target: PreviewElementMetadata;
  screenshotAttached: boolean;
  intro: string;
}): string => {
  const { bounds, center, computedStyle: styles } = target;
  const text = target.text.trim();
  const attributes = Object.entries(target.attributes)
    .map(([key, value]) => `${key}="${value}"`)
    .join(' ');
  const ancestry = target.ancestry.map((entry) => entry.selectorPart).join(' > ');

  return [
    `${intro.replace(/[.:]+$/g, '')}:`,
    `Page: ${pageUrl || 'preview'}`,
    `Viewport: ${viewport.width}x${viewport.height}, DPR ${devicePixelRatio}`,
    `Screenshot: ${screenshotAttached ? 'attached' : 'not attached'}`,
    `Element: ${target.tag}`,
    text && `Text: ${text}`,
    `- Selector: ${target.selector}`,
    `- Path: ${target.path}`,
    ancestry && `- Ancestry: ${ancestry}`,
    attributes && `- Attributes: ${attributes}`,
    `- Bounds: x=${Math.round(bounds.x)}, y=${Math.round(bounds.y)}, width=${Math.round(bounds.width)}, height=${Math.round(bounds.height)}`,
    `- Center: x=${Math.round(center.x)}, y=${Math.round(center.y)}`,
    `Styles: display=${styles.display}; position=${styles.position}; font=${styles.fontWeight} ${styles.fontSize} / ${styles.lineHeight} ${styles.fontFamily}; color=${styles.color}; background=${styles.backgroundColor}; z-index=${styles.zIndex}`,
  ].filter(Boolean).join('\n');
};

type CachedProxyTarget = { proxyBasePath: string; previewToken?: string; expiresAt: number };
export const previewProxyTargetCache = new Map<string, CachedProxyTarget>();
const PREVIEW_PROXY_CACHE_SAFETY_MS = 30_000;

export const getCachedProxyTarget = (url: string): CachedProxyTarget | null => {
  const entry = previewProxyTargetCache.get(url);
  if (entry && entry.expiresAt - Date.now() > PREVIEW_PROXY_CACHE_SAFETY_MS) return entry;
  previewProxyTargetCache.delete(url);
  return null;
};
