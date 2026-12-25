/** `820 B`, `1.5 KB`, `12 MB`. Empty when the size is unknown. */
export const formatFileSize = (bytes?: number): string => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes / 1024;
  let unit = 'KB';
  for (const larger of ['MB', 'GB']) {
    if (value < 1024) break;
    value /= 1024;
    unit = larger;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${unit}`;
};
