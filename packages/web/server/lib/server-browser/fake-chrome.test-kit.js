import { EventEmitter } from 'node:events';

/** Lets answers already on their way arrive. */
export const settle = async () => {
  for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * A Chrome as the server browser sees it through Playwright. Pages load
 * addresses, keep a history, and ask the browser-level session before every
 * document request, as the real one does.
 *
 * Tests may set `redirects` (address -> the address it sends to), `failures`
 * (address -> why Chrome cannot load it), `stalled` (addresses that never
 * answer), and `openPage` (how a new page opens).
 */
export const createFakeChrome = () => {
  const chrome = { pages: [], permissions: [], redirects: {}, failures: {}, stalled: new Set(), closed: false, openPage: async () => chrome.addPage() };
  const browserSession = new EventEmitter();
  const decisions = new Map();
  let requests = 0;

  browserSession.detach = async () => {};
  browserSession.send = async (method, params) => {
    if (method === 'Fetch.continueRequest') decisions.get(params.requestId)('loaded');
    if (method === 'Fetch.failRequest') decisions.get(params.requestId)(params.errorReason);
    if (method === 'Browser.setPermission') chrome.permissions.push(params.setting);
    if (method === 'Target.closeTarget') await chrome.pages.find((page) => page.id === params.targetId)?.close();
    return {};
  };

  /** A document request in `frameId`, with its redirects: 'loaded', or the reason it failed. */
  chrome.request = async (frameId, url) => {
    let redirectedRequestId;
    for (let address = url; address; address = chrome.redirects[address]) {
      requests += 1;
      const requestId = String(requests);
      const decision = new Promise((resolve) => decisions.set(requestId, resolve));
      browserSession.emit('Fetch.requestPaused', { requestId, frameId, request: { url: address }, redirectedRequestId });
      const answer = await decision.then((decided) => (decided === 'loaded' && chrome.failures[address]) || decided);
      if (answer !== 'loaded') return { answer };
      redirectedRequestId = requestId;
      url = address;
    }
    return { answer: 'loaded', url };
  };

  /** A frame in a process of its own, which only the browser reports. */
  chrome.addFrame = (targetId, parentFrameId) => browserSession.emit('Target.targetCreated', { targetInfo: { type: 'iframe', targetId, parentFrameId } });

  chrome.addPage = () => {
    const page = new EventEmitter();
    const session = new EventEmitter();
    const history = { currentIndex: 0, entries: [{ id: 0, url: 'about:blank' }] };
    Object.assign(page, {
      id: `page-${chrome.pages.length + 1}`,
      session,
      input: [],
      screencasts: [],
      frameAcks: [],
      // Commands Chrome never answers, as for a renderer killed mid-command.
      unanswered: new Set(),
      // What the page's scripts say: the element at a point, or copied text.
      element: null,
      copied: '',
      closed: false,
      isClosed: () => page.closed,
      url: () => history.entries[history.currentIndex].url,
      context: () => ({ newCDPSession: async () => session }),
      async close() {
        if (page.closed) return;
        page.closed = true;
        page.emit('close');
      },
      commit(url) {
        session.emit('Page.frameNavigated', { frame: { id: page.id, url } });
      },
      /** What a click on a link or a script's navigation does. */
      async follow(url, index) {
        if (chrome.stalled.has(url)) return new Promise(() => {});
        const { answer, url: landed } = await chrome.request(page.id, url);
        if (answer !== 'loaded') return answer;
        if (index === undefined) history.entries.length = history.currentIndex + 1;
        history.currentIndex = index ?? history.entries.length;
        history.entries[history.currentIndex] = { id: history.currentIndex, url: landed };
        page.commit(landed);
        return answer;
      },
      goto: (url) => page.follow(url).then((answer) => {
        if (answer !== 'loaded') throw new Error(`page.goto: net::ERR_${answer.replace(/(?!^)([A-Z])/g, '_$1').toUpperCase()} at ${url}`);
      }),
      reload: () => page.follow(page.url(), history.currentIndex),
      goBack: () => page.follow(history.entries[history.currentIndex - 1].url, history.currentIndex - 1),
      goForward: () => page.follow(history.entries[history.currentIndex + 1].url, history.currentIndex + 1),
      frame(bytes = '', size = {}) {
        const metadata = { deviceWidth: 640, deviceHeight: 480, ...size };
        session.emit('Page.screencastFrame', { sessionId: 1, data: Buffer.from(bytes).toString('base64'), metadata });
      },
      /** A script or link opens a new window on `url`. */
      popup(url) {
        const popup = chrome.addPage();
        browserSession.emit('Target.targetCreated', { targetInfo: { type: 'page', targetId: popup.id, openerId: page.id } });
        popup.loaded = url && popup.follow(url);
        page.emit('popup', popup);
        return popup;
      },
    });
    session.send = async (method, params) => {
      if (page.unanswered.has(method)) return new Promise(() => {});
      if (method.startsWith('Input.')) page.input.push(params);
      if (method === 'Page.startScreencast') page.screencasts.push(params);
      if (method === 'Page.screencastFrameAck') page.frameAcks.push(Date.now());
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: page.id, title: '' } };
      if (method === 'Page.getNavigationHistory') return structuredClone(history);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: page.id } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.evaluate') return { result: { value: params.expression.includes('takeCopy') ? page.copied : page.element } };
      return {};
    };
    chrome.pages.push(page);
    return page;
  };

  const context = new EventEmitter();
  chrome.context = Object.assign(context, {
    browser: () => ({ version: () => '156.0.8078.4', newBrowserCDPSession: async () => browserSession }),
    newPage: () => chrome.openPage(),
    async close() {
      chrome.closed = true;
      context.emit('close');
    },
  });
  /** Chrome died: Playwright closes the pages before it reports the browser gone. */
  chrome.exit = () => {
    for (const page of chrome.pages) void page.close();
    context.emit('close');
  };
  return chrome;
};

/** One device watching a tab, with everything it was sent. */
export const createViewer = () => {
  const viewer = {
    messages: [],
    frames: [],
    closedWith: [],
    sendJson: (message) => viewer.messages.push(message),
    sendFrame: (frame) => viewer.frames.push(frame),
    close: (reason) => viewer.closedWith.push(reason),
    all: (type) => viewer.messages.filter((message) => message.type === type),
    last: (type) => viewer.all(type).at(-1),
  };
  return viewer;
};
