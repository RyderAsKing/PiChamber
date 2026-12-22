import { isLoopbackHost } from './target-url.js';

export const PREVIEW_PROXY_PATH = '/api/preview/proxy/';
export const PREVIEW_TOKEN_PARAM = 'oc_preview_token';
export const URL_AUTH_TOKEN_PARAM = 'oc_url_token';
const CLIENT_TOKEN_PARAM = 'oc_client_token';
/** Query parameters of PiChamber's own, which the previewed server never sees. */
export const PICHAMBER_PARAMS = [PREVIEW_TOKEN_PARAM, URL_AUTH_TOKEN_PARAM, CLIENT_TOKEN_PARAM, 'ocPreview'];

/** What `src`, `srcset`, `import` and the like may name: a path on the same server, not `//host`. */
const isServerPath = (value) => value.startsWith('/') && !value.startsWith('//');

/**
 * Points the addresses in a previewed server's answers at the proxy, so the
 * page keeps loading through it. `basePath` is this preview's proxy path and
 * `targetOrigin` the previewed server. Addresses elsewhere stay as they are.
 */
export const createPreviewRewriter = ({ basePath, targetOrigin, previewToken, urlAuthToken }) => {
  const target = new URL(targetOrigin);

  const throughProxy = (path) => {
    const url = new URL(path, target);
    url.searchParams.delete(CLIENT_TOKEN_PARAM);
    url.searchParams.delete(URL_AUTH_TOKEN_PARAM);
    url.searchParams.set(PREVIEW_TOKEN_PARAM, previewToken);
    if (urlAuthToken) url.searchParams.set(URL_AUTH_TOKEN_PARAM, urlAuthToken);
    return `${url.pathname}${url.search}${url.hash}`;
  };

  // A dev server may call itself by any loopback name, whichever one was opened.
  const isTarget = (url) => url.origin === target.origin
    || (/^https?:$/.test(url.protocol) && isLoopbackHost(url.hostname) && url.port === target.port);

  const absolute = (value, base) => {
    if (!URL.canParse(value, base)) return value;
    const url = new URL(value, base);
    return isTarget(url) ? throughProxy(`${basePath}${url.pathname}${url.search}${url.hash}`) : value;
  };

  const resource = (value) => {
    if (!isServerPath(value)) return absolute(value);
    return throughProxy(value.startsWith(PREVIEW_PROXY_PATH) ? value : `${basePath}${value}`);
  };

  const css = (text) => text
    .replace(/url\((['"]?)([^)'"]*)\1\)/gi, (_match, quote, value) => `url(${quote}${resource(value)}${quote})`)
    .replace(/@import\s+(['"])(\/(?!\/)[^'"]*)\1/gi, (_match, quote, path) => `@import ${quote}${resource(path)}${quote}`);

  const javascript = (text) => text.replace(
    /\b(from\s+|import\s+|import\(\s*)(['"])(\/(?!\/)[^'"]*)\2/gi,
    (_match, keyword, quote, path) => `${keyword}${quote}${resource(path)}${quote}`,
  );

  const srcset = (value) => value.split(',').map((candidate) => {
    const [url, ...descriptors] = candidate.trim().split(/\s+/);
    return [resource(url), ...descriptors].join(' ');
  }).join(', ');

  const html = (text) => text
    .replace(/<meta\b(?=[^>]*\bhttp-equiv\s*=\s*(['"]?)content-security-policy\1)[^>]*>/gi, '')
    .replace(/\b(src|href|action)=(['"])([^'"]*)\2/gi, (_match, name, quote, value) => `${name}=${quote}${resource(value)}${quote}`)
    .replace(/\bsrcset=(['"])([^'"]*)\1/gi, (_match, quote, value) => `srcset=${quote}${srcset(value)}${quote}`)
    .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (match, attributes, code) => (
      /\btype\s*=\s*(['"]?)\s*module\s*\1(?=[\s>]|$)/i.test(attributes) && !/\bsrc\s*=/i.test(attributes)
        ? `<script${attributes}>${javascript(code)}</script>`
        : match
    ));

  // Vite's client builds its live-reload address from these constants.
  const viteClient = (text) => {
    if (!text.includes('vite-hmr')) return text;
    const base = JSON.stringify(`${basePath}/`);
    const socketHost = `\`\${importMetaUrl.hostname}\${importMetaUrl.port ? ':' + importMetaUrl.port : ''}${base.slice(1, -1)}\``;
    return text
      .replace(/const (base(?:\$1)?) = [^;]+;/g, (_match, name) => `const ${name} = ${base};`)
      .replace(/const hmrPort = [^;]+;/, 'const hmrPort = importMetaUrl.port;')
      .replace(/const socketHost = [^;]+;/, () => `const socketHost = ${socketHost};`)
      .replace(/const directSocketHost = [^;]+;/, 'const directSocketHost = socketHost;');
  };

  return { css, html, javascript, viteClient, redirect: (location) => absolute(location, target) };
};

/**
 * A previewed server's Content-Security-Policy, changed so the page can be
 * framed and the bridge script (which carries `nonce`) may run. The server's
 * other restrictions stay. Null when nothing is left.
 */
export const rewritePreviewCsp = (policy, nonce) => {
  const allowed = `'nonce-${nonce}'`;
  const directives = policy.split(';').map((part) => part.trim().split(/\s+/))
    // The first blocks framing, the second can block the bridge's DOM use.
    .filter(([name]) => name && !['frame-ancestors', 'require-trusted-types-for'].includes(name.toLowerCase()));
  // 'none' only counts alone, so it goes where the nonce is added.
  const withNonce = ([name, ...sources]) => [name, ...sources.filter((source) => source.toLowerCase() !== "'none'"), allowed];
  const isScriptRule = ([name]) => ['script-src', 'script-src-elem'].includes(name.toLowerCase());
  const fallback = directives.find(([name]) => name.toLowerCase() === 'default-src');
  const rewritten = directives.map((directive) => (isScriptRule(directive) ? withNonce(directive) : directive));
  if (fallback && !directives.some(isScriptRule)) rewritten.push(withNonce(['script-src', ...fallback.slice(1)]));
  return rewritten.map((directive) => directive.join(' ')).join('; ') || null;
};
