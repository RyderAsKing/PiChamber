import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { PageElement } from '@/test-kit/dom';
import { mount, settle } from '@/test-kit/page';

import { Text } from '@/components/ui/text';
import { setMotionPaused } from '@/lib/motionPause';

beforeEach(() => {
  setMotionPaused(false);
});

afterEach(() => {
  setMotionPaused(false);
});

/**
 * How the text is drawn: one entry per span, in order, naming what each span
 * holds — the text of a text node, or the tag of a child element.
 */
const drawn = (root: PageElement) =>
  root.querySelectorAll('span').map((span) => ({
    text: span.textContent,
    holds: span.childNodes.map((node) => (node.nodeType === 3 ? node.nodeValue : `<${node.nodeName}>`)),
  }));

test('while motion is paused, generate-effect text is drawn as plain static text', async () => {
  setMotionPaused(true);
  const view = await mount(<Text variant="generate-effect">Abc</Text>);

  // One span holding the whole string: no span per character is left to animate in.
  expect(drawn(view.container)).toEqual([{ text: 'Abc', holds: ['Abc'] }]);
  expect(view.container.querySelectorAll('span')[0].style.opacity).toBeUndefined();

  await view.unmount();
});

test('while motion is running, generate-effect text still draws one span per character', async () => {
  setMotionPaused(false);
  const view = await mount(<Text variant="generate-effect">Abc</Text>);

  expect(drawn(view.container)).toEqual([
    { text: 'Abc', holds: ['<SPAN>', '<SPAN>', '<SPAN>'] },
    { text: 'A', holds: ['A'] },
    { text: 'b', holds: ['b'] },
    { text: 'c', holds: ['c'] },
  ]);

  await view.unmount();
});

test('generate-effect text returns to per-character spans after motion pauses and resumes', async () => {
  const animated = [
    { text: 'Abc', holds: ['<SPAN>', '<SPAN>', '<SPAN>'] },
    { text: 'A', holds: ['A'] },
    { text: 'b', holds: ['b'] },
    { text: 'c', holds: ['c'] },
  ];
  const view = await mount(<Text variant="generate-effect">Abc</Text>);
  expect(drawn(view.container)).toEqual(animated);

  await settle(() => setMotionPaused(true));
  expect(drawn(view.container)).toEqual([{ text: 'Abc', holds: ['Abc'] }]);

  await settle(() => setMotionPaused(false));
  expect(drawn(view.container)).toEqual(animated);

  await view.unmount();
});
