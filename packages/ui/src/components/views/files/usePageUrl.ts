import React from 'react';

import { base64UrlEncode } from '@/lib/connectionPayload';
import { errorMessage } from '@/lib/errorMessage';
import { getRelativeFilePath } from '@/lib/path-utils';
import { getRuntimeBearerTokenSync } from '@/lib/runtime-auth';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeUrlResolver } from '@/lib/runtime-url';

/** What lets an `<iframe>` load the project's pages, or nothing when it needs no pass. */
const requestPass = async (directory: string): Promise<string> => {
  // A browser that signed in here sends its cookie.
  if (!getRuntimeBearerTokenSync()) return '';
  const response = await runtimeFetch('/auth/page-pass', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ directory }),
  });
  // An older server has no passes. Without a password it shows the page all the same.
  if (response.status === 404) return '';
  if (!response.ok) throw new Error(`The server refused to show this page (${response.status})`);
  return `.${(await response.json() as { pass: string }).pass}`;
};

/**
 * A page of a project as an address an `<iframe>` can load. The project is part of it, so the page's own
 * scripts, styles and images are found too. Those scripts can read the address, so the pass in it opens
 * only this project's files, and never is the token that images and PDFs are loaded with.
 */
export function usePageUrl(root: string, path: string, version: string) {
  const [page, setPage] = React.useState<{ url?: string; error?: string }>({});

  React.useEffect(() => {
    let current = true;
    const file = getRelativeFilePath(path, root).split('/').map(encodeURIComponent).join('/');
    requestPass(root).then(
      (pass) => {
        if (current) setPage({ url: getRuntimeUrlResolver().api(`/api/fs/serve/${base64UrlEncode(root)}${pass}/${file}`, { version }) });
      },
      (error: unknown) => {
        if (current) setPage({ error: errorMessage(error, 'Failed to show this page') });
      },
    );
    return () => { current = false; };
  }, [root, path, version]);

  return page;
}
