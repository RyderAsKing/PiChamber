/** What a failed request says went wrong. */
export const errorMessage = (error: unknown, fallback = 'Something went wrong'): string =>
  (error instanceof Error ? error.message : typeof error === 'string' ? error : '') || fallback;
