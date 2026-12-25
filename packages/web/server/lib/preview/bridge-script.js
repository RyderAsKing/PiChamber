// The script the preview proxy adds to each previewed page. It reports what
// happens there to PiChamber (messages in packages/ui previewTypes.ts), sends
// the page's own requests through the proxy, and picks elements for the
// composer. It runs in the page, so it uses nothing from outside itself.
const BRIDGE_SCRIPT = String.raw`((targetOrigin) => {
  if (window.__pichamberPreviewBridgeInstalled) return;
  window.__pichamberPreviewBridgeInstalled = true;

  const VERSION = 1;
  const location = window.location;
  const pageUrl = new URL(location.href);
  const proxyBase = (/^\/api\/preview\/proxy\/[a-f0-9]{16,64}(?=\/|$)/i.exec(pageUrl.pathname) || [''])[0];
  const tokens = ['oc_preview_token', 'oc_url_token']
    .map((name) => [name, pageUrl.searchParams.get(name)])
    .filter((token) => token[1]);

  // --- Messages to PiChamber, which framed this page ---

  const parentOrigin = (() => {
    try {
      const ancestor = location.ancestorOrigins && location.ancestorOrigins[0];
      const origin = ancestor && ancestor !== 'null' ? ancestor : new URL(document.referrer).origin;
      return origin === 'null' ? '' : origin;
    } catch {
      return '';
    }
  })();

  const post = (message) => {
    if (!parentOrigin) return;
    try {
      window.parent.postMessage({ source: 'pichamber-preview-bridge', version: VERSION, ts: Date.now(), ...message }, parentOrigin);
    } catch {}
  };

  const clip = (value, max = 500) => {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return text.length > max ? text.slice(0, max) + '...' : text;
  };

  const stringifyArg = (value) => {
    if (typeof value === 'string') return clip(value, 1000);
    if (value instanceof Error) return clip(value.stack || value.message, 1000);
    try {
      return clip(JSON.stringify(value), 1000);
    } catch {
      return clip(value, 1000);
    }
  };

  // --- Colour scheme: the page follows PiChamber's, not the system's ---

  let colorScheme = null;
  const schemeListeners = new Set();
  const nativeMatchMedia = window.matchMedia.bind(window);
  window.matchMedia = (query) => {
    const native = nativeMatchMedia(query);
    const asked = /^\s*\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)\s*$/i.exec(query);
    if (!asked) return native;
    const list = Object.create(native);
    Object.defineProperty(list, 'matches', { get: () => (colorScheme ? colorScheme === asked[1].toLowerCase() : native.matches) });
    Object.defineProperty(list, 'media', { get: () => native.media });
    list.addEventListener = (type, callback, options) => {
      if (type !== 'change' || typeof callback !== 'function') native.addEventListener(type, callback, options);
      else schemeListeners.add({ list, callback });
    };
    list.removeEventListener = (type, callback, options) => {
      if (type !== 'change' || typeof callback !== 'function') native.removeEventListener(type, callback, options);
      for (const listener of schemeListeners) {
        if (listener.list === list && listener.callback === callback) schemeListeners.delete(listener);
      }
    };
    list.addListener = (callback) => list.addEventListener('change', callback);
    list.removeListener = (callback) => list.removeEventListener('change', callback);
    return list;
  };

  // Themes that read data-theme instead of the media query, such as Starlight's.
  const usesDataTheme = (root) => {
    if (root.hasAttribute('data-theme')) return true;
    if (document.querySelector('starlight-theme-select, starlight-menu-button, meta[name="generator"][content*="starlight" i]')) return true;
    const styles = window.getComputedStyle(root);
    return ['--sl-color-bg', '--sl-color-text', '--sl-color-accent'].some((name) => styles.getPropertyValue(name).trim());
  };

  const setColorScheme = (scheme) => {
    if ((scheme !== 'dark' && scheme !== 'light') || scheme === colorScheme) return;
    colorScheme = scheme;
    const root = document.documentElement;
    root.style.colorScheme = scheme;
    root.dataset.pichamberPreviewColorScheme = scheme;
    if (usesDataTheme(root)) root.dataset.theme = scheme;
    for (const { list, callback } of [...schemeListeners]) {
      try {
        callback.call(list, { type: 'change', matches: list.matches, media: list.media, target: list, currentTarget: list });
      } catch {}
    }
  };

  // --- The page's own requests go through the proxy ---

  const isLoopback = (hostname) => ['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].includes(hostname);

  const isInProxy = (url) => url.pathname === proxyBase || url.pathname.startsWith(proxyBase + '/');

  const moveIntoProxy = (url) => {
    if (!isInProxy(url)) url.pathname = proxyBase + url.pathname;
    url.searchParams.delete('oc_client_token');
    for (const [name, value] of tokens) url.searchParams.set(name, value);
    return url;
  };

  /** The address to load instead of value: unchanged when it is another site's. */
  const proxied = (value, isOwn = (url) => url.origin === location.origin) => {
    let url;
    try {
      url = new URL(value, location.href);
    } catch {
      return value;
    }
    // Blob addresses have the page's origin too, but load from the page itself.
    if (!/^https?:$/.test(url.protocol) || !isOwn(url)) return value;
    moveIntoProxy(url);
    return url.pathname + url.search + url.hash;
  };

  const proxiedPage = (value) => proxied(value, (url) => url.origin === location.origin || isLoopback(url.hostname));

  const proxiedSocket = (value) => {
    try {
      const url = new URL(value, location.href);
      return url.host === location.host ? moveIntoProxy(url).toString() : value;
    } catch {
      return value;
    }
  };

  const replaceConstructor = (name, construct) => {
    const Native = window[name];
    const Replacement = function(...args) { return construct(Native, args); };
    Replacement.prototype = Native.prototype;
    Object.setPrototypeOf(Replacement, Native);
    Object.defineProperty(Replacement, 'name', { value: name });
    window[name] = Replacement;
  };

  // Vite applies updates over a socket whose modules the proxy has rewritten,
  // so the page is loaded again instead.
  let reloadTimer = 0;
  const reloadOnViteUpdate = (event) => {
    try {
      const { type } = JSON.parse(event.data);
      if ((type === 'update' || type === 'full-reload') && !reloadTimer) reloadTimer = window.setTimeout(() => location.reload(), 80);
    } catch {}
  };

  if (proxyBase) {
    for (const name of ['pushState', 'replaceState']) {
      const native = window.history[name].bind(window.history);
      window.history[name] = (state, unused, url) => native(state, unused, url == null ? url : proxiedPage(String(url)));
    }

    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (!(input instanceof Request)) return nativeFetch(proxied(String(input)), init);
      const url = proxied(input.url);
      return nativeFetch(url === input.url ? input : new Request(url, input), init);
    };

    const nativeOpen = window.XMLHttpRequest.prototype.open;
    window.XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      return nativeOpen.call(this, method, proxied(String(url)), ...rest);
    };

    replaceConstructor('EventSource', (Native, [url, options]) => new Native(proxied(String(url)), options));
    replaceConstructor('WebSocket', (Native, [url, ...protocols]) => {
      const socket = new Native(proxiedSocket(String(url)), ...protocols);
      if (protocols.flat().includes('vite-hmr')) socket.addEventListener('message', reloadOnViteUpdate);
      return socket;
    });
  }

  // --- Failures and console output, without what the page's dev tooling causes ---

  const TOOLING = [
    '/@vite/client', '/@react-refresh', '/@id/__x00__vite/', '/@id/astro:', '/node_modules/.vite/', '/vite/dist/client/',
    '/astro/dist/runtime/client/dev-toolbar/',
  ];
  const TOOLING_SCRIPTS = [
    '/@id/', '/.svelte-kit/generated/', '/@remix-run/dev/', '/__manifest', '/__hmr',
    '/_next/webpack-hmr', '/_next/static/webpack/', '/_next/static/chunks/webpack', '/_next/static/chunks/react-refresh', '/_next/static/development/',
    '/__nuxt_error', '/__nuxt_vite_node__',
    '/sockjs-node/info', '/webpack-dev-server/', '/webpack/hot/', '/__webpack_hmr',
  ];
  const STYLES_AS_SCRIPTS = /\.css(\?|$)|type=style|lang\.css/;

  const addressOnServer = (value) => {
    try {
      const url = new URL(value, location.href);
      const path = isInProxy(url) ? url.pathname.slice(proxyBase.length) || '/' : url.pathname;
      return (path + url.search).toLowerCase();
    } catch {
      return String(value).toLowerCase();
    }
  };
  const namesAny = (address, parts) => parts.some((part) => address.includes(part));

  const isToolingResource = (element, tag, value) => {
    if (tag !== 'script' && tag !== 'link') return false;
    const address = addressOnServer(value);
    if (namesAny(address, TOOLING)) return true;
    return tag === 'script' && (
      element.hasAttribute('data-cf-beacon')
      || namesAny(address, TOOLING_SCRIPTS)
      || STYLES_AS_SCRIPTS.test(address)
      || (address.includes('.astro?') && address.includes('type=script'))
      || (address.includes('/ws') && address.includes('webpack'))
    );
  };

  const isToolingError = (filename) => {
    const address = addressOnServer(filename || '');
    return namesAny(address, TOOLING) || STYLES_AS_SCRIPTS.test(address);
  };

  const isToolingOutput = (level, args) => {
    if (typeof args[0] !== 'string' || !args[0].startsWith('[vite]')) return false;
    if (level === 'debug') return true;
    return level === 'error' && /failed to connect to websocket|Cannot read properties of undefined \(reading ['"]send['"]\)/.test(args.map(stringifyArg).join(' '));
  };

  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const native = console[level].bind(console);
    console[level] = (...args) => {
      if (!isToolingOutput(level, args)) post({ type: 'console', level, args: args.map(stringifyArg) });
      return native(...args);
    };
  }

  window.addEventListener('error', (event) => {
    const element = event.target;
    if (element && element !== window && element.nodeType === Node.ELEMENT_NODE) {
      const url = element.currentSrc || element.src || element.href || element.action || '';
      const tag = element.tagName.toLowerCase();
      if (isToolingResource(element, tag, url)) return;
      post({ type: 'resource-error', tag, url: clip(url, 1000), outerHTML: clip(element.outerHTML, 1000) });
      return;
    }
    if (isToolingError(event.filename)) return;
    post({
      type: 'runtime-error',
      message: clip(event.message || 'Unknown error', 1000),
      stack: clip(event.error && event.error.stack, 2000) || undefined,
      filename: event.filename,
      line: event.lineno,
      column: event.colno,
    });
  }, true);

  window.addEventListener('unhandledrejection', ({ reason }) => {
    post({
      type: 'runtime-error',
      message: clip((reason && reason.message) || reason || 'Unhandled promise rejection', 1000),
      stack: clip(reason && reason.stack, 2000) || undefined,
    });
  });

  // --- Picking an element ---

  const TEST_IDS = ['data-testid', 'data-test', 'data-cy'];
  let inspecting = false;
  let lastHover = '';
  let hoverFrame = 0;
  let pointer = null;

  /** One step of a selector, and whether it names the element by itself among its siblings. */
  const describe = (element) => {
    const tag = element.tagName.toLowerCase();
    if (/^[A-Za-z][\w:.-]*$/.test(element.id)) return { text: tag + '#' + CSS.escape(element.id), byId: true, distinct: true };
    const testId = TEST_IDS.find((name) => element.getAttribute(name));
    if (testId) return { text: tag + '[' + testId + '="' + CSS.escape(element.getAttribute(testId)) + '"]', distinct: true };
    return { text: tag + Array.from(element.classList).slice(0, 3).map((name) => '.' + CSS.escape(name)).join('') };
  };

  const selectorFor = (element) => {
    const steps = [];
    for (let current = element; current && current !== document.documentElement; current = current.parentElement) {
      const { text, byId, distinct } = describe(current);
      const siblings = current.parentElement ? Array.from(current.parentElement.children).filter((child) => child.tagName === current.tagName) : [];
      steps.unshift(siblings.length > 1 && !distinct ? text + ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')' : text);
      if (byId) break;
    }
    return steps.join(' > ');
  };

  const metadataFor = (element) => {
    if (!element) return null;
    const { x, y, width, height } = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    const attributes = {};
    for (const name of ['id', 'class', 'role', 'aria-label', 'href', 'src', ...TEST_IDS]) {
      const value = element.getAttribute(name);
      if (value) attributes[name] = clip(value, 300);
    }
    const ancestry = [];
    for (let current = element; current && ancestry.length < 6; current = current.parentElement) {
      ancestry.unshift({
        tag: current.tagName.toLowerCase(),
        id: current.id || undefined,
        className: clip(current.className, 200) || undefined,
        selectorPart: describe(current).text,
      });
    }
    const computedStyle = {};
    for (const name of ['display', 'position', 'color', 'backgroundColor', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'zIndex']) computedStyle[name] = style[name];
    return {
      frame: 'top',
      tag: element.tagName.toLowerCase(),
      text: clip(element.innerText || element.textContent),
      selector: selectorFor(element),
      path: ancestry.map((entry) => entry.tag).join(' > '),
      bounds: { x, y, width, height },
      center: { x: x + width / 2, y: y + height / 2 },
      attributes,
      computedStyle,
      ancestry,
    };
  };

  const elementAt = ({ x, y }) => metadataFor(document.elementFromPoint(x, y));

  const clearHover = () => {
    lastHover = '';
    post({ type: 'hover', target: null, pointer: { x: 0, y: 0 } });
  };

  const reportHover = () => {
    hoverFrame = 0;
    if (!inspecting) return;
    const target = elementAt(pointer);
    const key = target ? [target.selector, ...Object.values(target.bounds).map(Math.round)].join('|') : '';
    if (key === lastHover) return;
    lastHover = key;
    post({ type: 'hover', target, pointer });
  };

  window.addEventListener('mousemove', (event) => {
    if (!inspecting) return;
    pointer = { x: event.clientX, y: event.clientY };
    hoverFrame = hoverFrame || window.requestAnimationFrame(reportHover);
  }, true);
  window.addEventListener('mouseleave', () => { if (inspecting) clearHover(); }, true);

  // --- Clicks and PiChamber's requests ---

  /** Where a link leads when the page cannot follow it inside the proxy, or null. */
  const leavesPreview = (href) => {
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(url.protocol)) return null;
    if (url.origin === location.origin) {
      if (url.pathname.startsWith('/api/preview/proxy/')) return null;
      return { navigation: 'proxy', url: new URL(url.pathname + url.search + url.hash, targetOrigin).toString() };
    }
    return { navigation: isLoopback(url.hostname) ? 'proxy' : 'external', url: url.toString() };
  };

  window.addEventListener('click', (event) => {
    const stop = () => { event.preventDefault(); event.stopPropagation(); };
    if (inspecting) {
      stop();
      const at = { x: event.clientX, y: event.clientY };
      const target = elementAt(at);
      if (target) post({ type: 'select', target, pointer: at });
      return;
    }
    const link = event.target && event.target.closest && event.target.closest('a[href]');
    const destination = link && leavesPreview(link.href);
    if (!destination) return;
    stop();
    post({ type: 'navigate-preview', ...destination });
  }, true);

  window.addEventListener('message', ({ source, data }) => {
    if (source !== window.parent || !data || data.source !== 'pichamber-preview-parent' || data.version !== VERSION) return;
    if (data.type === 'set-color-scheme') setColorScheme(data.scheme);
    if (data.type === 'set-inspect-mode') {
      inspecting = data.enabled === true;
      document.documentElement.style.cursor = inspecting ? 'crosshair' : '';
      lastHover = '';
      if (!inspecting) clearHover();
    }
  });

  const announce = () => post({ type: 'ready', url: location.href, title: document.title });
  window.addEventListener('DOMContentLoaded', announce);
  announce();
})`;

/** The page with the bridge as its first script. `nonce` lets it run under the page's CSP. */
export const injectPreviewBridge = (html, { targetOrigin, nonce }) => {
  const script = `<script nonce="${nonce}">${BRIDGE_SCRIPT}(${JSON.stringify(targetOrigin)});</script>`;
  const head = /<head(?:\s[^>]*)?>/i;
  // A page can leave its <head> out; the script then follows what may come before one.
  const start = head.test(html) ? head : /^(?:\s|<!--[\s\S]*?-->|<!doctype[^>]*>|<html(?:\s[^>]*)?>)*/i;
  return html.replace(start, (before) => `${before}${script}`);
};
