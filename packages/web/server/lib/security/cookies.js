/**
 * The value of a request cookie, or '' when it is not there. A value whose
 * percent-encoding is broken counts as not there. The last of several
 * cookies with this name wins.
 */
export const readCookie = (req, name) => {
  const header = req?.headers?.cookie;
  if (typeof header !== 'string') return '';
  let found = '';
  for (const segment of header.split(';')) {
    const [key, ...rest] = segment.split('=');
    if (key.trim() !== name) continue;
    try {
      found = decodeURIComponent(rest.join('=').trim());
    } catch {
      // Not a value PiChamber set.
    }
  }
  return found;
};

export const isSecureRequest = (req) => {
  if (req.secure) return true;
  const forwardedProto = req.headers['x-forwarded-proto'];
  return typeof forwardedProto === 'string' && forwardedProto.split(',')[0].trim().toLowerCase() === 'https';
};

/** A `Set-Cookie` value page scripts cannot read. A `maxAge` of 0 removes the cookie. */
export const buildCookie = ({ name, value, path = '/', maxAge, sameSite = 'Lax', secure }) => {
  const seconds = Math.max(0, Math.floor(maxAge));
  const expires = seconds === 0 ? new Date(0) : new Date(Date.now() + seconds * 1000);
  return [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${path}`,
    `Max-Age=${seconds}`,
    'HttpOnly',
    `SameSite=${sameSite}`,
    `Expires=${expires.toUTCString()}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
};
