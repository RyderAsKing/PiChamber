import { afterEach } from 'vitest';

// Shared by route tests: an Express app served for one test, and cleanup that
// runs after it, last added first.

const cleanups = [];
/** Runs after the current test. */
export const afterTest = (cleanup) => cleanups.push(cleanup);
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Serves an Express app until the test ends and returns its origin. */
export const serve = async (app) => {
  const server = await new Promise((resolve, reject) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    listening.once('error', reject);
  });
  afterTest(() => new Promise((resolve) => {
    // Event streams stay open on purpose, so closing alone would wait forever.
    server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
};

/**
 * Sends one request, with `body` as JSON. `headers` reads a response header by
 * name; `body` is parsed JSON, or text when the answer is not JSON.
 */
export const request = async (url, { method = 'GET', body, headers } = {}) => {
  const response = await fetch(url, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const json = (response.headers.get('content-type') ?? '').includes('json');
  return { status: response.status, body: json ? JSON.parse(text) : text || undefined, header: (name) => response.headers.get(name) };
};
