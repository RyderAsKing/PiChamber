import { toast } from '@/components/ui';
import { saveOrShareFile } from '@/lib/nativeFileSave';

const PADDING_PX = 24;

export async function shareMessageAsImage(messageId: string, source: HTMLElement | null | undefined): Promise<void> {
  if (!source) return;

  const wrapper = document.createElement('div');
  try {
    const { toPng } = await import('html-to-image');
    const sourceStyle = window.getComputedStyle(source);
    const backgroundColor = window.getComputedStyle(document.documentElement).getPropertyValue('--surface-background').trim()
      || sourceStyle.backgroundColor;
    wrapper.setAttribute('data-message-image-export', 'true');
    wrapper.style.cssText = `padding: ${PADDING_PX}px; background-color: ${backgroundColor}; display: inline-block;`;

    const clone = source.cloneNode(true) as HTMLElement;
    clone.style.cssText = `${sourceStyle.cssText} transform: none; contain: none;`;
    wrapper.appendChild(clone);
    document.body.appendChild(wrapper);

    const result = await saveOrShareFile({
      filename: `message-${messageId}.png`,
      mimeType: 'image/png',
      data: await toPng(wrapper, { quality: 1, pixelRatio: 2, backgroundColor }),
      intent: 'share',
    });
    if (result === 'downloaded') toast.success('Image saved');
    else if (result === 'shared') toast.success('Image shared');
  } catch (error) {
    console.error('Failed to generate image:', error);
    toast.error('Failed to generate image');
  } finally {
    wrapper.remove();
  }
}
