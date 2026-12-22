import { hasDesktopInvoke, invokeDesktop } from '@/lib/desktop';
import { inlineVisibleImages } from './domAssetInlining';
import type { PreviewElementMetadata } from './previewTypes';

export type { PreviewElementMetadata } from './previewTypes';
export {
  formatPreviewAnnotationMarkdown,
  getCachedProxyTarget,
  isPreviewElementMetadata,
  previewProxyTargetCache,
} from './previewTypes';

const JPEG_QUALITY = 0.82;
const MAX_OUTPUT_WIDTH = 1200;

const getBackgroundColor = (page: Document): string =>
  [page.body, page.documentElement]
    .map((element) => page.defaultView!.getComputedStyle(element).backgroundColor)
    .find((color) => color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') ?? '#ffffff';

type Size = { width: number; height: number };

/** The picture as a file, with the picked element marked. `page` is the size the element's bounds were measured in. */
const annotate = async (
  picture: HTMLCanvasElement | string,
  page: Size,
  target: PreviewElementMetadata,
  look = { name: 'browser', fill: 0.14 },
): Promise<File | null> => {
  let image: CanvasImageSource & Size;
  if (typeof picture === 'string') {
    image = new Image();
    image.src = picture;
    await image.decode();
  } else {
    image = picture;
  }

  const { width, height } = image;
  const scale = Math.min(1, MAX_OUTPUT_WIDTH / width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(width * scale);
  canvas.height = Math.floor(height * scale);
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.scale(scale, scale);
  context.drawImage(image, 0, 0, width, height);

  const xScale = width / (page.width || width);
  const yScale = height / (page.height || height);
  const bounds = [target.bounds.x * xScale, target.bounds.y * yScale, target.bounds.width * xScale, target.bounds.height * yScale] as const;
  context.fillStyle = `rgba(37, 99, 235, ${look.fill})`;
  context.strokeStyle = 'rgb(37, 99, 235)';
  context.lineWidth = Math.max(2, 2 * xScale);
  context.fillRect(...bounds);
  context.strokeRect(...bounds);

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  return blob && new File([blob], `${look.name}-annotation-${Date.now()}.jpg`, { type: 'image/jpeg' });
};

export const desktopAnnotationToFile = async (
  base64: string,
  cssWidth: number,
  cssHeight: number,
  target: PreviewElementMetadata,
): Promise<File | null> => {
  if (!base64) return null;
  return annotate(`data:image/jpeg;base64,${base64}`, { width: cssWidth, height: cssHeight }, target).catch(() => null);
};

/** Photographs the visible part of the page in the frame, which the preview proxy serves from our own origin. */
const captureFrame = async (iframe: HTMLIFrameElement, target: PreviewElementMetadata): Promise<File | null> => {
  let putBack = () => {};
  try {
    const page = iframe.contentDocument;
    if (!page) return null;
    await page.fonts.ready;
    putBack = await inlineVisibleImages(page);
    const { snapdom } = await import('@zumer/snapdom');
    const root = page.documentElement;
    const capture = await snapdom(root, {
      backgroundColor: getBackgroundColor(page),
      cache: 'disabled',
      clip: 'viewport',
      dpr: Math.min(2, Math.max(1, window.devicePixelRatio)),
      embedFonts: true,
    });
    // The picture has no scrollbars.
    return await annotate(await capture.toCanvas(), { width: root.clientWidth, height: root.clientHeight }, target);
  } catch (error) {
    console.warn('[preview] failed to capture the page:', error);
    return null;
  } finally {
    putBack();
  }
};

export const renderPreviewScreenshot = async (
  iframe: HTMLIFrameElement,
  target: PreviewElementMetadata,
): Promise<File | null> => {
  // Only the desktop app can photograph its window. Elsewhere, and when that
  // fails, the page draws itself.
  if (hasDesktopInvoke()) {
    try {
      const { left: x, top: y, width, height } = iframe.getBoundingClientRect();
      const capture = await invokeDesktop<{ mime: string; base64: string }>('desktop_capture_page_rect', { x, y, width, height });
      if (!capture) throw new Error('Desktop screenshot capture is not available');
      return await annotate(`data:${capture.mime};base64,${capture.base64}`, { width, height }, target, { name: 'preview', fill: 0.28 });
    } catch (error) {
      console.warn('[preview] failed to capture annotation screenshot:', error);
    }
  }
  return captureFrame(iframe, target);
};
