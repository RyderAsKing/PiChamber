/** Sanitize a filename so the server can hand it to `path.join` safely. */
export const sanitizeFilename = (input: string): string => {
  if (typeof input !== 'string') return 'attachment';
  // Strip directory separators and parent references first.
  const withoutSeparators = input.replace(/[\\/]/g, '_').replace(/\.\.+/g, '_');
  const cleaned = withoutSeparators
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/^\.+/, '')
    .trim();
  if (cleaned.length === 0) return 'attachment';
  // Trim to a reasonable maximum so the temp-file name stays short.
  return cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
};
