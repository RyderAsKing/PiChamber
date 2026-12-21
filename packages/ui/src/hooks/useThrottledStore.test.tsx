import { afterEach, beforeEach, expect, test } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { create } from 'zustand';

import { useThrottledStore } from './useThrottledStore';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const GLOBALS = ['document', 'window', 'HTMLElement', 'HTMLIFrameElement', 'IS_REACT_ACT_ENVIRONMENT'] as const;

let root: Root;
let renders: number[] = [];
let restore: Array<() => void> = [];

beforeEach(() => {
  class ElementStub {}
  const listeners = { addEventListener: () => undefined, removeEventListener: () => undefined };
  const documentStub: Record<string, unknown> = { nodeType: 9, defaultView: globalThis, activeElement: null, ...listeners };
  const container = {
    nodeType: 1, tagName: 'DIV', nodeName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument: documentStub, ...listeners,
  };
  documentStub.documentElement = container;
  documentStub.body = container;
  const values = { document: documentStub, window: globalThis, HTMLElement: ElementStub, HTMLIFrameElement: ElementStub, IS_REACT_ACT_ENVIRONMENT: true };
  restore = GLOBALS.map((name) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: values[name] });
    return () => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    };
  });
  renders = [];
  root = createRoot(container as unknown as Element);
});

afterEach(async () => {
  await act(async () => root.unmount());
  restore.forEach((undo) => undo());
});

const useStore = create(() => ({ a: 0, b: 100, unrelated: 0 }));
const selectA = (state: { a: number }) => state.a;
const selectB = (state: { b: number }) => state.b;
const Probe = ({ selector }: { selector: (state: { a: number; b: number }) => number }) => {
  renders.push(useThrottledStore(useStore, selector, 30));
  return null;
};
const show = (selector: typeof selectA | typeof selectB) => act(async () => root.render(createElement(Probe, { selector: selector as never })));

test('shows the first change at once and the rest of a burst as one render', async () => {
  useStore.setState({ a: 0 });
  await show(selectA);
  renders = [];
  await act(async () => { for (let a = 1; a <= 5; a += 1) useStore.setState({ a }); });
  expect(renders).toEqual([1]);
  await act(async () => { await wait(45); });
  expect(renders).toEqual([1, 5]);
  await act(async () => { useStore.setState({ unrelated: 1 }); await wait(45); });
  expect(renders).toEqual([1, 5]);
});

test('a new selector reads the latest state without waiting', async () => {
  useStore.setState({ a: 0, b: 100 });
  await show(selectA);
  await act(async () => { useStore.setState({ a: 1 }); useStore.setState({ b: 101 }); });
  await show(selectB);
  expect(renders.at(-1)).toBe(101);
});
