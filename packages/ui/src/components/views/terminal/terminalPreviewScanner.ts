import { extractTerminalPreviewUrl, isTerminalPreviewUrlAvailable } from '@/lib/terminalPreview';

/** Looks for the address of a development server in what a shell prints, and reports one that answers. */
export const createPreviewScanner = (onFound: (url: string) => void) => {
  const checking = new Set<string>();
  let rest = '';
  return (output: string): void => {
    const lines = `${rest}${output}`.split(/\r\n?|\n/);
    // The last line may go on in the next piece.
    rest = (lines.pop() ?? '').slice(-1024);
    const url = extractTerminalPreviewUrl(lines.join('\n'));
    if (!url || checking.has(url)) return;
    checking.add(url);
    void isTerminalPreviewUrlAvailable(url).then((isAvailable) => {
      checking.delete(url);
      if (isAvailable) onFound(url);
    });
  };
};
