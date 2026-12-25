/** A short name for a text (FNV-1a, 32 bits). Good for caches and ids, not for security. */
export const hashText = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  return (hash >>> 0).toString(36);
};

/** A name for a text whose length helps to tell it from others. */
export const contentKey = (text: string): string => `${text.length}:${hashText(text)}`;
