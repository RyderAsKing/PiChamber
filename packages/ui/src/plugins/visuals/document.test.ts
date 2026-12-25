import { describe, expect, test } from 'bun:test';

import {
  buildVisualDocument,
  canOpenLink,
  pageUserActive,
  parseVisualDetails,
  visualContentSecurityPolicy,
  visualFileName,
  type VisualTheme,
} from './document';

const theme: VisualTheme = {
  colorScheme: 'dark',
  bg: '#111',
  surface: '#222',
  fg: '#eee',
  muted: '#999',
  border: '#333',
  accent: 'oklch(0.7 0.1 250)',
  font: '"Inter", sans-serif',
  mono: 'ui-monospace',
  series: ['#1', '#2', '#3', '#4', '#5'],
  good: 'green',
  warn: 'orange',
  bad: 'red',
};

const innerOf = (doc: string): string => {
  const match = /<iframe id="p" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="([^"]*)"><\/iframe>/.exec(doc);
  if (!match) throw new Error('no inner frame');
  return match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
};

describe('an extension page', () => {
  const build = (data: unknown, item: string | null = null) => buildVisualDocument({ html: '<p>Board</p>', theme, allowNetwork: false, extension: { data, item } });

  // Runs the page's `window.pichamber` script against a stand-in window.
  const runBridge = (doc: string) => {
    const scripts = [...innerOf(doc).matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
    const bridge = scripts.find((script) => script.includes('window.pichamber'));
    if (!bridge) throw new Error('no bridge');
    const sent: Record<string, unknown>[] = [];
    const parent = { postMessage: (message: Record<string, unknown>) => sent.push(message) };
    let onMessage: ((event: { source: unknown; data: unknown }) => void) | null = null;
    const window: { pichamber?: {
      data: unknown;
      item: string | null;
      onData: (cb: (data: unknown) => void) => () => void;
      onItem: (cb: (item: string | null) => void) => () => void;
      run: (command: string, args?: string) => Promise<void>;
      open: (panel: string, item?: string) => void;
    } } = {};
    new Function('window', 'parent', 'addEventListener', bridge)(
      window,
      parent,
      (type: string, listener: typeof onMessage) => { if (type === 'message') onMessage = listener; },
    );
    const deliver = (data: Record<string, unknown>, source: unknown = parent) => onMessage?.({ source, data: { ...data, __pichamberVisual: true } });
    return { api: window.pichamber!, sent, deliver };
  };

  test('only an extension page gets the bridge, and the relay answers the app only for it', () => {
    const plain = buildVisualDocument({ html: '<p>x</p>', theme, allowNetwork: false });
    expect(innerOf(plain)).not.toContain('window.pichamber');
    expect(plain).not.toContain('e.source===parent');
    const doc = build({ n: 1 });
    expect(innerOf(doc)).toContain('window.pichamber');
    expect(doc).toContain('e.source===parent');
  });

  test('seeds the data so it cannot end the script', () => {
    const { api } = runBridge(build({ text: '</script><script>alert(1)</script>' }, 'run-1'));
    expect(api.data).toEqual({ text: '</script><script>alert(1)</script>' });
    expect(api.item).toBe('run-1');
  });

  test('says ready, takes new data and items from its parent only, and settles run calls', async () => {
    const { api, sent, deliver } = runBridge(build({ n: 1 }));
    expect(sent).toEqual([{ type: 'ready', __pichamberVisual: true }]);
    const seen: unknown[] = [];
    const stop = api.onData((data) => seen.push(data));
    deliver({ type: 'data', data: { n: 2 } });
    deliver({ type: 'data', data: { n: 3 } }, {});
    stop();
    deliver({ type: 'data', data: { n: 4 } });
    expect(seen).toEqual([{ n: 1 }, { n: 2 }]);
    expect(api.data).toEqual({ n: 4 });

    const items: unknown[] = [];
    api.onItem((item) => items.push(item));
    deliver({ type: 'item', item: 'run-2' });
    expect(items).toEqual([null, 'run-2']);

    const ran = api.run('crew-rerun', 'run-2');
    const failed = api.run('crew-stop');
    expect(sent.slice(1)).toEqual([
      { type: 'run', id: 1, command: 'crew-rerun', args: 'run-2', __pichamberVisual: true },
      { type: 'run', id: 2, command: 'crew-stop', args: undefined, __pichamberVisual: true },
    ]);
    deliver({ type: 'result', id: 1, ok: true });
    deliver({ type: 'result', id: 2, ok: false, error: 'No click' });
    expect(await ran).toBeUndefined();
    const error = await failed.then(() => null, (reason: unknown) => reason);
    expect(error instanceof Error ? error.message : null).toBe('No click');

    api.open('crew', 'run-1');
    expect(sent.at(-1)).toEqual({ type: 'open-panel', panel: 'crew', item: 'run-1', __pichamberVisual: true });
  });
});

describe('<pc-working> in an extension page', () => {
  interface FakeNode {
    tag: string;
    className: string;
    attrs: Record<string, string>;
    style: Record<string, string>;
    textContent: string;
    children: FakeNode[];
    setAttribute: (name: string, value: string) => void;
    append: (...nodes: FakeNode[]) => void;
  }
  const node = (tag: string): FakeNode => {
    const n: FakeNode = {
      tag, className: '', attrs: {}, style: {}, textContent: '', children: [],
      setAttribute: (name, value) => { n.attrs[name] = value; },
      append: (...nodes) => { n.children.push(...nodes); },
    };
    return n;
  };

  // Defines the element against stand-ins for the DOM and returns a drawn one.
  const drawWorking = (label?: string) => {
    const doc = buildVisualDocument({ html: '<p>x</p>', theme, allowNetwork: false, extension: { data: null, item: null } });
    const script = [...innerOf(doc).matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]).find((s) => s.includes("'pc-working'"));
    if (!script) throw new Error('no pc-working script');
    const defined: Record<string, new () => FakeNode & { connectedCallback: () => void }> = {};
    class HTMLElement {
      attrs: Record<string, string> = {};
      children: FakeNode[] = [];
      getAttribute(name: string) { return this.attrs[name] ?? null; }
      setAttribute(name: string, value: string) { this.attrs[name] = value; }
      removeAttribute(name: string) { delete this.attrs[name]; }
      replaceChildren(...nodes: FakeNode[]) { this.children = nodes; }
    }
    const customElements = {
      get: (name: string) => defined[name],
      define: (name: string, ctor: new () => FakeNode & { connectedCallback: () => void }) => { defined[name] = ctor; },
    };
    new Function('window', 'parent', 'addEventListener', 'customElements', 'HTMLElement', 'document', script)(
      {}, { postMessage: () => {} }, () => {}, customElements, HTMLElement, { createElement: node },
    );
    const el = new defined['pc-working']() as unknown as HTMLElement & { connectedCallback: () => void };
    if (label) el.setAttribute('label', label);
    el.connectedCallback();
    return el;
  };

  test('draws the working grid, named for screen readers when it has no label', () => {
    const el = drawWorking();
    const [grid] = el.children;
    expect(grid.className).toBe('pcw-grid');
    expect(grid.children).toHaveLength(9);
    expect(grid.children.map((cell) => cell.style.animationDelay)).toEqual(['90ms', '180ms', '270ms', '0ms', '90ms', '180ms', '90ms', '180ms', '270ms']);
    expect(el.attrs).toEqual({ role: 'img', 'aria-label': 'Working' });
  });

  test('a label is read as text and shimmers', () => {
    const el = drawWorking('Reviewing');
    const label = el.children[1];
    expect(label.textContent).toBe('Reviewing');
    const band = label.children[0].children[0];
    expect(band.className).toBe('pcw-band');
    expect(band.attrs['data-text']).toBe('Reviewing');
    expect(el.attrs.role).toBeUndefined();
  });

  test('only extension pages get it, and reduced motion stills it', () => {
    expect(innerOf(buildVisualDocument({ html: '<p>x</p>', theme, allowNetwork: false }))).not.toContain('pc-working');
    const inner = innerOf(buildVisualDocument({ html: '<p>x</p>', theme, allowNetwork: false, extension: { data: null, item: null } }));
    expect(inner).toContain('@media (prefers-reduced-motion:reduce){pc-working>.pcw-grid>i{animation:none}pc-working .pcw-clip{display:none}}');
    expect(/pc-working[^}]*rotate/.test(inner)).toBe(false);
  });
});

describe('buildVisualDocument', () => {

  test('puts the page in a sandboxed inner frame, policy first, in standards mode', () => {
    const doc = buildVisualDocument({ html: '<!DOCTYPE html><html><body>Hi</body></html>', theme, allowNetwork: false });
    expect(doc.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true);
    const inner = innerOf(doc);
    expect(inner.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(inner.match(/<!doctype/gi)?.length).toBe(1);
    expect(inner).toContain('<html><body>Hi</body></html>');
  });

  test('keeps the page inside the srcdoc attribute whatever it contains', () => {
    const html = '<p title="a&quot;b">"x" &amp; </iframe><script>top.x=1</script></p>';
    const doc = buildVisualDocument({ html, theme, allowNetwork: false });
    expect(innerOf(doc).endsWith(html)).toBe(true);
    expect(doc.match(/<iframe /g)?.length).toBe(1);
  });

  test('the outer document blocks the page navigating away while network is off', () => {
    expect(visualContentSecurityPolicy(false)).toContain("frame-src 'none'");
    expect(visualContentSecurityPolicy(false)).toContain("default-src 'none'");
    expect(visualContentSecurityPolicy(true)).not.toContain("frame-src 'none'");
    // The srcdoc page inherits this policy too, so it must let the page's data: images through.
    expect(visualContentSecurityPolicy(false)).toContain('img-src data: blob:');
    expect(buildVisualDocument({ html: '', theme, allowNetwork: false })).toContain(`content="${visualContentSecurityPolicy(false)}"`);
  });

  test('blocks the network unless allowed', () => {
    expect(visualContentSecurityPolicy(false)).toContain("connect-src 'none'");
    expect(visualContentSecurityPolicy(false)).toContain("default-src 'none'");
    expect(visualContentSecurityPolicy(true)).not.toContain("connect-src 'none'");
    expect(visualContentSecurityPolicy(true)).toContain("form-action 'none'");
  });

  test('passes the theme as CSS variables and strips declaration breakers', () => {
    const doc = buildVisualDocument({ html: '', theme: { ...theme, bg: 'red;}</style><script>x()</script>' }, allowNetwork: false });
    expect(doc).toContain('color-scheme:dark');
    expect(doc).toContain('--pc-accent:oklch(0.7 0.1 250)');
    expect(doc).toContain('--pc-c1:#1');
    expect(doc).toContain('--pc-c5:#5');
    expect(doc).toContain('--pc-bad:red');
    expect(doc).not.toContain('</style><script>x()');
  });

  test('offers shades of the first series colour for ordered values, strongest first', () => {
    const doc = buildVisualDocument({ html: '', theme, allowNetwork: false });
    expect(doc).toContain('--pc-shade-1:var(--pc-c1)');
    expect(doc).toContain('--pc-shade-2:color-mix(in oklab, var(--pc-c1) 72%, var(--pc-bg))');
    expect(doc).toContain('--pc-shade-4:color-mix(in oklab, var(--pc-c1) 28%, var(--pc-bg))');
    expect(doc).toContain('--pc-radius:10px');
  });

  test('sits on the chat background with a gutter and small muted SVG labels the page can override', () => {
    const doc = buildVisualDocument({ html: '', theme, allowNetwork: false });
    expect(doc).toContain(':where(html){background:transparent;padding:8px;');
    // On the svg itself, so text inherits it and any fill on the text or a
    // group (attribute, style, or page rule) wins.
    // An svg's own fill or font-size attribute (an icon's fill="none") is
    // left alone: a page rule would beat it.
    expect(doc).toContain(':where(svg:not([fill])){fill:var(--pc-muted)}');
    expect(doc).toContain(':where(svg:not([font-size])){font-size:12px}');
    expect(/:where\(svg\)\{[^}]*(fill|font-size)/.test(doc)).toBe(false);
    expect(/svg text[^{]*\{fill/.test(doc)).toBe(false);
  });
});

describe('the outer relay', () => {
  // Runs the outer document's relay against stand-in frames.
  const runRelay = (doc: string, userActivation: { isActive: boolean } | undefined) => {
    const relay = /<\/iframe><script>([\s\S]*?)<\/script>$/.exec(doc)?.[1];
    if (!relay) throw new Error('no relay');
    const sent: Record<string, unknown>[] = [];
    const page = {};
    let onMessage: ((event: { source: unknown; data: unknown }) => void) | null = null;
    new Function('document', 'parent', 'navigator', 'addEventListener', relay)(
      { getElementById: () => ({ contentWindow: page }) },
      { postMessage: (message: Record<string, unknown>) => sent.push(message) },
      { userActivation },
      (type: string, listener: typeof onMessage) => { if (type === 'message') onMessage = listener; },
    );
    const fromPage = (data: Record<string, unknown>) => onMessage?.({ source: page, data: { ...data, __pichamberVisual: true } });
    return { sent, fromPage };
  };
  const doc = buildVisualDocument({ html: '<p>x</p>', theme, allowNetwork: false });

  test('marks each forwarded message with whether the user acted in the page', () => {
    const activation = { isActive: false };
    const { sent, fromPage } = runRelay(doc, activation);
    fromPage({ type: 'open', url: 'https://example.com' });
    activation.isActive = true;
    fromPage({ type: 'open', url: 'https://example.com' });
    expect(sent.map(pageUserActive)).toEqual([false, true]);
  });

  test('the page cannot mark its own messages', () => {
    const idle = runRelay(doc, { isActive: false });
    idle.fromPage({ type: 'run', __pichamberActive: true });
    expect(pageUserActive(idle.sent[0])).toBe(false);
    // A browser that cannot tell: the mark is removed, not trusted.
    const unknown = runRelay(doc, undefined);
    unknown.fromPage({ type: 'run', __pichamberActive: true });
    expect(pageUserActive(unknown.sent[0])).toBeUndefined();
  });
});

describe('canOpenLink', () => {
  const base = { frameFocused: true, userActive: true, now: 10_000, lastOpenAt: 0 };

  test('opens right after a click in the frame', () => {
    expect(canOpenLink(base)).toBe(true);
    expect(canOpenLink({ ...base, userActive: undefined })).toBe(true);
  });

  test('refuses without a click in the frame', () => {
    expect(canOpenLink({ ...base, frameFocused: false })).toBe(false);
    expect(canOpenLink({ ...base, userActive: false })).toBe(false);
  });

  test('opens at most once a second', () => {
    expect(canOpenLink({ ...base, lastOpenAt: 9_500 })).toBe(false);
    expect(canOpenLink({ ...base, lastOpenAt: 9_000 })).toBe(true);
  });
});

describe('parseVisualDetails', () => {
  test('reads the render_html details', () => {
    expect(parseVisualDetails({ title: ' Chart ', html: '<p>x</p>', height: 300 })).toEqual({ title: 'Chart', html: '<p>x</p>', height: 300 });
    expect(parseVisualDetails({ html: '<p>x</p>' })).toEqual({ title: 'Untitled page', html: '<p>x</p>' });
  });

  test('ignores other shapes', () => {
    expect(parseVisualDetails(undefined)).toBeNull();
    expect(parseVisualDetails({ title: 'x' })).toBeNull();
    expect(parseVisualDetails({ html: '' })).toBeNull();
  });
});

test('visualFileName makes a safe file name', () => {
  expect(visualFileName('Q3 revenue: by region!')).toBe('q3-revenue-by-region.html');
  expect(visualFileName('???')).toBe('page.html');
});
