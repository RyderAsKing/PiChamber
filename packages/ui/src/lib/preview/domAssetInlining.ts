import { runtimeFetch } from '@/lib/runtime-fetch';
import { shareInFlight } from '@/lib/shareInFlight';
import { getCachedProxyTarget, previewProxyTargetCache } from './previewTypes';

const TRANSPARENT_IMAGE_PLACEHOLDER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

const blobToDataUrl = (blob: Blob): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result as string);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

const fetchAsDataUrl = async (url: string, credentials: RequestCredentials): Promise<string | null> => {
  try {
    const response = await fetch(url, { credentials });
    return response.ok ? await blobToDataUrl(await response.blob()) : null;
  } catch {
    return null;
  }
};

/** Another site's file through the preview proxy, for sites that refuse other origins. */
const getProxyUrl = async (url: URL): Promise<string | null> => {
  try {
    const target = getCachedProxyTarget(url.origin) ?? await shareInFlight(`preview-target:${url.origin}`, async () => {
      const response = await runtimeFetch('/api/preview/targets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ url: url.toString(), allowExternal: true }),
      });
      if (!response.ok) return null;
      const { proxyBasePath, expiresAt } = await response.json() as { proxyBasePath: string; expiresAt: number };
      previewProxyTargetCache.set(url.origin, { proxyBasePath, expiresAt });
      return { proxyBasePath };
    });
    return target && `${target.proxyBasePath}${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
};

const fetchPageFile = async (url: URL): Promise<string | null> => {
  const isOtherSite = url.origin !== window.location.origin && /^https?:$/.test(url.protocol);
  if (!isOtherSite) return fetchAsDataUrl(url.href, 'include');
  const proxyUrl = await getProxyUrl(url);
  return (proxyUrl && await fetchAsDataUrl(proxyUrl, 'include')) ?? fetchAsDataUrl(url.href, 'omit');
};

const inlineUrl = async (rawUrl: string, page: Document): Promise<string> => {
  if (rawUrl.startsWith('data:')) return rawUrl;
  try {
    return await fetchPageFile(new URL(rawUrl, page.baseURI)) ?? TRANSPARENT_IMAGE_PLACEHOLDER;
  } catch {
    return TRANSPARENT_IMAGE_PLACEHOLDER;
  }
};

const inlineCssUrls = async (value: string, page: Document): Promise<string> => {
  let next = value;
  for (const [reference, , rawUrl] of value.matchAll(/url\((['"]?)(.*?)\1\)/g)) {
    if (!rawUrl || rawUrl.startsWith('data:')) continue;
    next = next.replace(reference, `url("${await inlineUrl(rawUrl, page)}")`);
  }
  return next;
};

const waitForImage = (image: HTMLImageElement): Promise<void> => new Promise((resolve) => {
  if (image.complete) return resolve();
  image.addEventListener('load', () => resolve(), { once: true });
  image.addEventListener('error', () => resolve(), { once: true });
});

/** Sets attributes, or removes those given as null. Returns what puts them back. */
const changeAttributes = (element: Element, next: Record<string, string | null>): (() => void) => {
  const write = (values: Record<string, string | null>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === null) element.removeAttribute(name);
      else element.setAttribute(name, value);
    }
  };
  const before = Object.fromEntries(Object.keys(next).map((name) => [name, element.getAttribute(name)]));
  write(next);
  return () => write(before);
};

/**
 * Replaces the visible images and backgrounds of a page with their data, since
 * a page drawn to a canvas cannot load them. Returns what puts them back.
 */
export const inlineVisibleImages = async (page: Document): Promise<() => void> => {
  const undo: Array<() => void> = [];
  const view = page.defaultView!;
  const isVisible = (element: Element): boolean => {
    const { width, height, top, right, bottom, left } = element.getBoundingClientRect();
    return width > 0 && height > 0 && right >= 0 && bottom >= 0 && left <= view.innerWidth && top <= view.innerHeight;
  };
  const images = Array.from(page.images, (image) => ({ image, url: image.currentSrc || image.src }));

  // A <source> would win over the image's new address.
  for (const source of page.querySelectorAll('picture source')) {
    undo.push(changeAttributes(source, { srcset: null, sizes: null }));
  }

  await Promise.all(images.map(async ({ image, url }) => {
    if (!url || !isVisible(image)) return;
    await waitForImage(image);
    const src = await inlineUrl(url, page);
    undo.push(changeAttributes(image, { srcset: null, sizes: null, src }));
    await waitForImage(image);
  }));

  await Promise.all(Array.from(page.querySelectorAll<HTMLElement>('*'), async (element) => {
    if (!isVisible(element)) return;
    const { backgroundImage } = view.getComputedStyle(element);
    if (!backgroundImage.includes('url(')) return;
    const next = await inlineCssUrls(backgroundImage, page);
    const before = element.style.backgroundImage;
    element.style.backgroundImage = next;
    undo.push(() => { element.style.backgroundImage = before; });
  }));
  return () => undo.forEach((run) => run());
};
