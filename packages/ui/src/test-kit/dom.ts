// A small browser page for tests: enough DOM for React to render into, with
// events that really travel through React's handlers. Importing this file
// installs it on globalThis for the whole test file (each file runs isolated),
// so import it, or `./page`, before anything that touches the DOM.
//
// It has no layout: every measured size is 0 unless a test sets it.

type Listener = ((event: Event) => void) | { handleEvent(event: Event): void };
type Registered = { listener: Listener; capture: boolean; once: boolean };

const setOwn = (event: Event, name: string, value: unknown) =>
  Object.defineProperty(event, name, { configurable: true, value });

export class PageNode {
  parentNode: PageNode | null = null;
  childNodes: PageNode[] = [];
  nodeType: number;
  nodeName: string;
  nodeValue: string | null = null;
  oninput = null; // React looks for this to choose real input events.
  #listeners = new Map<string, Registered[]>();

  constructor(nodeType: number, nodeName: string) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }

  get ownerDocument() { return page; }
  getRootNode(): PageNode { return this.parentNode?.getRootNode() ?? this; }
  get parentElement(): PageElement | null { return this.parentNode instanceof PageElement ? this.parentNode : null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): PageNode | null { return this.#sibling(1); }
  get previousSibling(): PageNode | null { return this.#sibling(-1); }
  get isConnected(): boolean { return page.contains(this); }
  get data() { return this.nodeValue; }
  set data(value) { this.nodeValue = value; }
  get textContent(): string {
    return this.nodeType === 3 ? this.nodeValue ?? '' : this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    if (this.nodeType !== 1) { this.nodeValue = value; return; }
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value) this.appendChild(page.createTextNode(value));
  }

  #sibling(step: number) {
    const list = this.parentNode?.childNodes ?? [];
    return list[list.indexOf(this) + step] ?? null;
  }

  appendChild<T extends PageNode>(child: T): T { return this.insertBefore(child, null); }
  append(...children: PageNode[]) { children.forEach((child) => this.appendChild(child)); }
  insertBefore<T extends PageNode>(child: T, before: PageNode | null): T {
    child.parentNode?.removeChild(child);
    const at = before ? this.childNodes.indexOf(before) : -1;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild<T extends PageNode>(child: T): T {
    const at = this.childNodes.indexOf(child);
    if (at < 0) throw new Error(`${child.nodeName} is not a child of ${this.nodeName}`);
    this.childNodes.splice(at, 1);
    child.parentNode = null;
    // What held the focus is gone, so nothing does.
    if (child.contains(page.activeElement)) page.activeElement = page.body;
    return child;
  }
  replaceChildren(...children: PageNode[]) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    this.append(...children);
  }
  remove() { this.parentNode?.removeChild(this); }
  contains(other: PageNode | null): boolean {
    for (let node = other; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  compareDocumentPosition(other: PageNode) {
    const order = page.descendants();
    return order.indexOf(this as unknown as PageElement) < order.indexOf(other as unknown as PageElement) ? 4 : 2;
  }
  descendants(): PageElement[] {
    return this.childNodes.flatMap((child) => (child instanceof PageElement ? [child, ...child.descendants()] : []));
  }

  addEventListener(type: string, listener: Listener | null, options?: boolean | AddEventListenerOptions) {
    if (!listener) return;
    const { capture = false, once = false, signal } = typeof options === 'object' ? options : { capture: options };
    const list = this.#listeners.get(type) ?? [];
    if (list.some((entry) => entry.listener === listener && entry.capture === capture)) return;
    this.#listeners.set(type, [...list, { listener, capture, once }]);
    signal?.addEventListener('abort', () => this.removeEventListener(type, listener, { capture }));
  }
  removeEventListener(type: string, listener: Listener | null, options?: boolean | EventListenerOptions) {
    const capture = typeof options === 'object' ? options.capture ?? false : options ?? false;
    const list = this.#listeners.get(type) ?? [];
    this.#listeners.set(type, list.filter((entry) => entry.listener !== listener || entry.capture !== capture));
  }
  /** How many listeners this node holds, to prove that cleanup removed them. */
  listenerCount(type: string) { return this.#listeners.get(type)?.length ?? 0; }

  dispatchEvent(event: Event): boolean {
    let stopped = false;
    let stoppedNow = false;
    setOwn(event, 'target', this);
    setOwn(event, 'stopPropagation', () => { stopped = true; });
    setOwn(event, 'stopImmediatePropagation', () => { stopped = true; stoppedNow = true; });
    const path: PageNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    for (let node: PageNode | null = this; node; node = node.parentNode) path.push(node);
    setOwn(event, 'composedPath', () => [...path, globalThis]);
    const run = (node: PageNode, capture: boolean) => {
      setOwn(event, 'currentTarget', node);
      for (const entry of node.#listeners.get(event.type) ?? []) {
        if (stoppedNow || entry.capture !== capture) continue;
        if (entry.once) node.removeEventListener(event.type, entry.listener, { capture });
        if (typeof entry.listener === 'function') entry.listener.call(node, event);
        else entry.listener.handleEvent(event);
      }
    };
    for (const node of [...path].reverse()) if (!stopped) run(node, true);
    for (const node of event.bubbles ? path : [this]) if (!stopped) run(node, false);
    if (!stopped && event.bubbles && this.isConnected) globalThis.dispatchEvent(event);
    return !event.defaultPrevented;
  }
}

const matchesSimple = (element: PageElement, selector: string) =>
  (selector.match(/^\*|^[\w-]+|#[\w-]+|\.[\w-]+|\[[^\]]+\]/g) ?? [selector]).every((part) => {
    if (part === '*') return true;
    if (part[0] === '#') return element.id === part.slice(1);
    if (part[0] === '.') return element.classList.contains(part.slice(1));
    if (part[0] !== '[') return element.nodeName.toLowerCase() === part.toLowerCase();
    const [, name, op, value] = /^\[([\w:-]+)(?:([~|]?)=["']?(.*?)["']?)?\]$/.exec(part) ?? [];
    if (!name) throw new Error(`Unsupported selector: ${selector}`);
    if (value === undefined) return element.hasAttribute(name);
    const attr = element.getAttribute(name);
    if (op === '~') return attr !== null && attr.split(/\s+/).includes(value);
    return attr === value;
  });

class PageText extends PageNode {
  constructor(text: string) { super(3, '#text'); this.nodeValue = text; }
}

export class PageElement extends PageNode {
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attributes = new Map<string, string>();
  style: Record<string, unknown>;
  dataset: Record<string, string | undefined>;
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight = 0;
  scrollWidth = 0;
  clientHeight = 0;
  clientWidth = 0;
  offsetHeight = 0;
  offsetWidth = 0;
  offsetTop = 0;
  offsetLeft = 0;
  selectionStart = 0;
  selectionEnd = 0;
  #value: string | null = null;
  #checked: boolean | null = null;
  #html = '';

  constructor(tag: string) {
    super(1, tag.toUpperCase());
    const properties: Record<string, string> = {};
    const priorities: Record<string, string> = {};
    this.style = Object.assign(Object.create({
      setProperty(name: string, value: string, priority = '') { properties[name] = value; priorities[name] = priority; },
      getPropertyPriority: (name: string) => priorities[name] ?? '',
      getPropertyValue: (name: string) => properties[name] ?? String(this.style[name] ?? ''),
      removeProperty(name: string) { delete properties[name]; },
    }), {});
    const attribute = (key: string | symbol) =>
      `data-${String(key).replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
    this.dataset = new Proxy({}, {
      get: (_, key) => this.attributes.get(attribute(key)),
      has: (_, key) => this.attributes.has(attribute(key)),
      set: (_, key, value) => { this.setAttribute(attribute(key), value); return true; },
      deleteProperty: (_, key) => { this.removeAttribute(attribute(key)); return true; },
    });
  }

  get tagName() { return this.nodeName; }
  get localName() { return this.nodeName.toLowerCase(); }
  get children() { return this.childNodes.filter((child): child is PageElement => child instanceof PageElement); }
  get id() { return this.getAttribute('id') ?? ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(value) { this.setAttribute('class', value); }
  get disabled() { return this.hasAttribute('disabled'); }
  get contentEditable() { return this.getAttribute('contenteditable') ?? 'inherit'; }
  set contentEditable(value: string) { this.setAttribute('contenteditable', value); }
  get isContentEditable() { return ['', 'true'].includes(this.getAttribute('contenteditable') ?? 'false'); }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const write = (list: string[]) => { this.className = [...new Set(list)].join(' '); };
    return {
      contains: (name: string) => names().includes(name),
      add: (...added: string[]) => write([...names(), ...added]),
      remove: (...removed: string[]) => write(names().filter((name) => !removed.includes(name))),
      toggle: (name: string, on = !names().includes(name)) => {
        write(on ? [...names(), name] : names().filter((entry) => entry !== name));
        return on;
      },
    };
  }

  get type() { return this.getAttribute('type') ?? (this.nodeName === 'INPUT' ? 'text' : ''); }
  set type(value) { this.setAttribute('type', value); }
  /** Of a select. */
  get options() { return this.querySelectorAll('option'); }
  get value() { return this.#value ?? this.getAttribute('value') ?? ''; }
  set value(value) { this.#value = String(value); }
  get checked() { return this.#checked ?? this.hasAttribute('checked'); }
  set checked(value) { this.#checked = value; }

  get innerHTML() { return this.#html; }
  set innerHTML(value) { this.replaceChildren(); this.#html = value; }
  override get textContent() { return this.#html ? this.#html.replace(/<[^>]*>/g, '') : super.textContent; }
  override set textContent(value) { this.#html = ''; super.textContent = value; }

  #attr(name: string) { return this.namespaceURI === 'http://www.w3.org/1999/xhtml' ? name.toLowerCase() : name; }
  setAttribute(name: string, value: unknown) { this.attributes.set(this.#attr(name), String(value)); }
  setAttributeNS(_: string, name: string, value: unknown) { this.setAttribute(name, value); }
  removeAttribute(name: string) { this.attributes.delete(this.#attr(name)); }
  toggleAttribute(name: string, on = !this.hasAttribute(name)) { if (on) this.attributes.set(this.#attr(name), ''); else this.removeAttribute(name); return on; }
  getAttribute(name: string) { return this.attributes.get(this.#attr(name)) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(this.#attr(name)); }
  getAttributeNames() { return [...this.attributes.keys()]; }

  matches(selector: string): boolean {
    return selector.split(',').some((alternative) => {
      const parts = alternative.trim().replace(/\s*>\s*/g, ' ').split(/\s+(?![^[]*\])/);
      if (!matchesSimple(this, parts.pop() ?? '')) return false;
      let ancestor = this.parentElement;
      for (const part of parts.reverse()) {
        while (ancestor && !matchesSimple(ancestor, part)) ancestor = ancestor.parentElement;
        if (!ancestor) return false;
        ancestor = ancestor.parentElement;
      }
      return true;
    });
  }
  closest(selector: string): PageElement | null {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    for (let node: PageElement | null = this; node; node = node.parentElement) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector: string): PageElement[] {
    if (!selector.startsWith(':scope > ')) return this.descendants().filter((element) => element.matches(selector));
    const own = selector.slice(':scope > '.length);
    return this.childNodes.filter((child): child is PageElement => child instanceof PageElement && child.matches(own));
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }

  focus() {
    const previous = page.activeElement;
    if (previous === this || this.disabled) return;
    previous.blur();
    page.activeElement = this;
    this.dispatchEvent(new Event('focus'));
    this.dispatchEvent(new Event('focusin', { bubbles: true }));
  }
  blur() {
    if (page.activeElement !== this || this === page.body) return;
    page.activeElement = page.body;
    this.dispatchEvent(new Event('blur'));
    this.dispatchEvent(new Event('focusout', { bubbles: true }));
  }
  click() {
    if (this.disabled || !this.dispatchEvent(new PageMouseEvent('click', { bubbles: true, cancelable: true }))) return;
    if (this.nodeName !== 'BUTTON' || this.getAttribute('type') !== 'submit') return;
    this.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }
  select() { this.setSelectionRange(0, this.value.length); }
  setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; }
  scrollTo(position: { top?: number } | number, top?: number) {
    this.scrollTop = typeof position === 'number' ? top ?? 0 : position.top ?? this.scrollTop;
  }
  /** Newer Chrome answers with a promise, which an effect must not return. */
  scrollIntoView(): unknown { return Promise.resolve(); }
  insertAdjacentHTML() {} // Nothing here parses HTML.
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() { return false; }
  getAnimations() { return []; }
  getBoundingClientRect() {
    const { offsetWidth: width, offsetHeight: height } = this;
    return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height };
  }
  getClientRects() { return [this.getBoundingClientRect()]; }
}

class PageInputElement extends PageElement {
  dispatchEvent(event: Event): boolean {
    // A tick box has changed by the time anyone hears of the click, unless one of them refuses it.
    const ticks = event.type === 'click' && ['checkbox', 'radio'].includes(this.getAttribute('type') ?? '');
    const before = this.checked;
    if (ticks) this.checked = this.getAttribute('type') === 'radio' || !before;
    const wasAccepted = super.dispatchEvent(event);
    if (ticks && !wasAccepted) this.checked = before;
    return wasAccepted;
  }
}
class PageTextAreaElement extends PageElement {}
class PageIFrameElement extends PageElement {}
/** Nothing is drawn, as in a browser that has run out of contexts. */
class PageCanvasElement extends PageElement {
  getContext() { return null; }
}
const tagClasses: Record<string, typeof PageElement> = {
  input: PageInputElement, textarea: PageTextAreaElement, iframe: PageIFrameElement,
  canvas: PageCanvasElement,
};

class PageMouseEvent extends Event {
  constructor(type: string, init: EventInit & Record<string, unknown> = {}) {
    super(type, init);
    const defaults = { button: 0, buttons: 0, clientX: 0, clientY: 0, detail: 0, key: '', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false };
    for (const [name, value] of Object.entries({ ...defaults, ...init })) {
      if (!['bubbles', 'cancelable', 'composed'].includes(name)) setOwn(this, name, value);
    }
  }
  getModifierState() { return false; }
}

class PageDocument extends PageNode {
  documentElement = new PageElement('html');
  head = new PageElement('head');
  body = new PageElement('body');
  activeElement: PageElement = this.body;
  defaultView = globalThis;
  visibilityState = 'visible';
  referrer = '';
  hidden = false;
  readyState = 'complete';
  title = '';
  cookie = '';

  constructor() {
    super(9, '#document');
    this.appendChild(this.documentElement);
    this.documentElement.append(this.head, this.body);
  }
  createElement(tag: string) { return new (tagClasses[tag.toLowerCase()] ?? PageElement)(tag); }
  createElementNS(namespace: string, tag: string) {
    const element = this.createElement(tag);
    element.namespaceURI = namespace;
    return element;
  }
  createTextNode(text: string) { return new PageText(text); }
  createComment(text: string) { return Object.assign(new PageNode(8, '#comment'), { nodeValue: text }); }
  createDocumentFragment() { return new PageNode(11, '#document-fragment'); }
  getElementById(id: string) { return this.descendants().find((element) => element.id === id) ?? null; }
  querySelectorAll(selector: string) { return this.descendants().filter((element) => element.matches(selector)); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  hasFocus() { return true; }
  getSelection() { return null; }
  execCommand() { return false; }
}

const page = new PageDocument();
export { page };

class NullObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }

class PageFileReader {
  result = '';
  onload?: () => void;
  readAsDataURL(file: Blob) {
    void file.arrayBuffer().then((bytes) => {
      this.result = `data:${file.type};base64,${Buffer.from(bytes).toString('base64')}`;
      this.onload?.();
    });
  }
}

class PageStorage {
  #items = new Map<string, string>();
  get length() { return this.#items.size; }
  key(index: number) { return [...this.#items.keys()][index] ?? null; }
  getItem(key: string) { return this.#items.get(key) ?? null; }
  setItem(key: string, value: string) { this.#items.set(key, String(value)); }
  removeItem(key: string) { this.#items.delete(key); }
  clear() { this.#items.clear(); }
}

/** Replaces a global for the rest of the test file, even a read-only one. */
export const setGlobal = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

for (const [name, value] of Object.entries({
  window: globalThis,
  document: page,
  location: { href: 'http://localhost/', origin: 'http://localhost', protocol: 'http:', host: 'localhost', hostname: 'localhost', port: '', pathname: '/', search: '', hash: '', reload() {} },
  history: { state: null, length: 1, pushState() {}, replaceState() {}, back() {} },
  localStorage: new PageStorage(),
  sessionStorage: new PageStorage(),
  Node: PageNode,
  Text: PageText,
  Document: PageDocument,
  Element: PageElement,
  HTMLElement: PageElement,
  SVGElement: class {},
  FileReader: PageFileReader,
  HTMLInputElement: PageInputElement,
  HTMLTextAreaElement: PageTextAreaElement,
  HTMLIFrameElement: PageIFrameElement,
  MouseEvent: PageMouseEvent,
  PointerEvent: PageMouseEvent,
  KeyboardEvent: PageMouseEvent,
  DOMRect: class { static fromRect(rect: object) { return rect; } },
  ResizeObserver: NullObserver,
  MutationObserver: NullObserver,
  IntersectionObserver: NullObserver,
  innerWidth: 1280,
  innerHeight: 800,
  devicePixelRatio: 1,
  matchMedia: (media: string) => ({ media, matches: false, addEventListener() {}, removeEventListener() {} }),
  getComputedStyle: (element: PageElement) =>
    new Proxy(element.style, { get: (style, name) => Reflect.get(style, name) ?? '' }),
  CSS: { escape: (name: string) => name },
  getSelection: () => null,
  scrollTo: () => {},
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  customElements: { get: () => class {}, define() {} },
  // Nothing answers: a test that needs a server says what it returns.
  fetch: () => new Promise(() => {}),
  IS_REACT_ACT_ENVIRONMENT: true,
})) setGlobal(name, value);
