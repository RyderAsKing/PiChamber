import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, test } from 'bun:test';

import { TITLE_SWAP_FADE_MS, useGeneratedTitleSwap } from './useGeneratedTitleSwap';

type Props = { sessionId: string; title: string; generating: boolean };
type Shown = ReturnType<typeof useGeneratedTitleSwap>;

const seen: Shown[] = [];
const Probe = ({ sessionId, title, generating }: Props) => {
  seen.push(useGeneratedTitleSwap(sessionId, title, generating));
  return null;
};
const latest = () => seen[seen.length - 1];

const installMinimalDom = (reducedMotion = false) => {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (name: string, value: unknown) => {
    descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  class ElementStub {}
  const documentStub: Record<string, unknown> = {
    nodeType: 9,
    defaultView: globalThis,
    activeElement: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  const container = {
    nodeType: 1,
    tagName: 'DIV',
    nodeName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: documentStub,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  documentStub.documentElement = container;
  documentStub.body = container;
  setGlobal('document', documentStub);
  setGlobal('window', globalThis);
  setGlobal('matchMedia', () => ({ matches: reducedMotion }));
  setGlobal('Element', ElementStub);
  setGlobal('HTMLElement', ElementStub);
  setGlobal('HTMLIFrameElement', ElementStub);
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return {
    container: container as unknown as Element,
    restore: () => {
      for (const [name, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
};

const roots: Root[] = [];
const restoreFns: Array<() => void> = [];

const mount = async (props: Props, { reducedMotion = false } = {}) => {
  const dom = installMinimalDom(reducedMotion);
  restoreFns.push(dom.restore);
  const root = createRoot(dom.container);
  roots.push(root);
  const render = async (next: Props) => {
    await act(async () => { root.render(<Probe {...next} />); });
  };
  await render(props);
  return render;
};

const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
  restoreFns.splice(0).forEach((restore) => restore());
  seen.length = 0;
});

describe('useGeneratedTitleSwap', () => {
  test('shows the first title at once', async () => {
    await mount({ sessionId: 's1', title: 'Fix the login redirect bug', generating: false });
    expect(latest()).toEqual({ text: 'Fix the login redirect bug', hidden: false });
  });

  test('fades the prompt title out, then shows the generated one', async () => {
    const render = await mount({ sessionId: 's1', title: 'Fix the login redirect bug', generating: true });
    await render({ sessionId: 's1', title: 'Login redirect fix', generating: true });
    expect(latest()).toEqual({ text: 'Fix the login redirect bug', hidden: true });
    await wait(TITLE_SWAP_FADE_MS + 20);
    expect(latest()).toEqual({ text: 'Login redirect fix', hidden: false });
  });

  // The daemon writes the title just before it announces the end, and both
  // can land in one update.
  test('fades when the title lands with the end of the run', async () => {
    const render = await mount({ sessionId: 's1', title: 'Fix the login redirect bug', generating: true });
    await render({ sessionId: 's1', title: 'Login redirect fix', generating: false });
    expect(latest()).toEqual({ text: 'Fix the login redirect bug', hidden: true });
    await wait(TITLE_SWAP_FADE_MS + 20);
    expect(latest()).toEqual({ text: 'Login redirect fix', hidden: false });
  });

  test('keeps the prompt title when the run ends without one', async () => {
    const render = await mount({ sessionId: 's1', title: 'Fix the login redirect bug', generating: true });
    await render({ sessionId: 's1', title: 'Fix the login redirect bug', generating: false });
    expect(latest()).toEqual({ text: 'Fix the login redirect bug', hidden: false });
    // A later rename is not a generated title and swaps at once.
    await render({ sessionId: 's1', title: 'My name', generating: false });
    expect(latest()).toEqual({ text: 'My name', hidden: false });
  });

  test('swaps a rename or another session at once', async () => {
    const render = await mount({ sessionId: 's1', title: 'First', generating: false });
    await render({ sessionId: 's1', title: 'Renamed', generating: false });
    expect(latest()).toEqual({ text: 'Renamed', hidden: false });
    await render({ sessionId: 's2', title: 'Other session', generating: true });
    expect(seen.every((shown) => shown.text !== 'Renamed' || !shown.hidden)).toBe(true);
    expect(latest()).toEqual({ text: 'Other session', hidden: false });
  });

  test('swaps at once when the user asked for less motion', async () => {
    const render = await mount({ sessionId: 's1', title: 'Fix the login redirect bug', generating: true }, { reducedMotion: true });
    await render({ sessionId: 's1', title: 'Login redirect fix', generating: true });
    expect(latest()).toEqual({ text: 'Login redirect fix', hidden: false });
  });
});
