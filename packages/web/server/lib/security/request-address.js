/** The first value of a header that proxies may append to: the client's own. */
const firstValue = (header) => (typeof header === 'string' ? header.split(',')[0].trim() : '');

/** The origin of an http(s) URL, or null for anything else. */
export const httpOrigin = (value) => {
  const url = typeof value === 'string' ? URL.parse(value.trim()) : null;
  return url && ['http:', 'https:'].includes(url.protocol) ? url.origin : null;
};

/**
 * The origin the client used to reach the server, or null when its headers
 * name none. A reverse proxy that rewrites Host to its upstream (nginx without
 * `proxy_set_header Host $host`) still names the public host in
 * X-Forwarded-Host, so that one goes first.
 */
export const requestOrigin = (req) => {
  const protocol = firstValue(req.headers['x-forwarded-proto']) || (req.socket?.encrypted ? 'https' : 'http');
  const host = firstValue(req.headers['x-forwarded-host']) || firstValue(req.headers.host);
  return host ? httpOrigin(`${protocol}://${host}`) : null;
};
