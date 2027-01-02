import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { holdWaitsFrom, pass, pendingWaits } from '@/test-kit/clock';
import type { PageElement } from '@/test-kit/dom';
import { mount, mountHook, settle } from '@/test-kit/page';

import { ToolDuration, ToolPath } from '@/components/chat/message/parts/ToolPartChrome';
import { useDurationTickerNow } from '@/hooks/useDurationTicker';
import type { ToolPart } from '@/lib/chat/types';
import { setMotionPaused } from '@/lib/motionPause';

// The row repaints every 250 ms while motion is not paused, so those waits step by hand too.
holdWaitsFrom(50);

const runningTool = (start: number): ToolPart => ({
  id: 't1',
  type: 'tool',
  tool: 'bash',
  state: { status: 'running', input: { command: 'sleep 10' }, time: { start } },
});

/** How the row writes a duration that has run this many milliseconds. */
const durationText = (ranMs: number) => `${(ranMs / 1000).toFixed(1)}s`;

const FILE_PATH = '/repo/src/file.tsx';
const FILE_NAME = 'file.tsx';

/** The element that draws the file name in a tool row, then whatever it draws it with. */
const fileNameSpans = (container: PageElement) => {
  const row = container.querySelector(`[title="${FILE_PATH}"]`);
  if (!row) throw new Error(`No tool row for ${FILE_PATH}. It says: ${container.textContent}`);
  const named = row.descendants().filter((element) => element.textContent === FILE_NAME);
  expect(named).toHaveLength(1);
  const [name] = named;
  return [name, ...name.descendants()];
};

beforeEach(() => {
  setMotionPaused(false);
});

afterEach(() => {
  setMotionPaused(false);
});

describe('a tool row path that arrives with animate', () => {
  test('while paused, draws its file name as plain static text', async () => {
    setMotionPaused(true);
    const view = await mount(<ToolPath path={FILE_PATH} animate />);

    const [name, ...animated] = fileNameSpans(view.container);
    // The whole name in one text node: nothing left to animate in behind the pause.
    expect([name.childNodes.length, name.textContent]).toEqual([1, FILE_NAME]);
    expect(animated).toHaveLength(0);

    await view.unmount();
  });

  test('while not paused, still draws one span per character', async () => {
    setMotionPaused(false);
    const view = await mount(<ToolPath path={FILE_PATH} animate />);

    const [name, ...animated] = fileNameSpans(view.container);
    expect(name.childNodes).toHaveLength(FILE_NAME.length);
    expect(animated.map((span) => span.textContent)).toEqual(FILE_NAME.split(''));

    await view.unmount();
  });
});

describe('a running tool row duration', () => {
  test('while paused, holds still through sub-second steps and updates on the one-second tick', async () => {
    const start = Date.now() - 2000;
    const view = await mount(<ToolDuration part={runningTool(start)} />);
    expect(view.text()).toBe(durationText(2000));

    await settle(() => setMotionPaused(true));
    const pausedAt = Date.now();

    for (const step of [250, 250, 250]) {
      await pass(step);
      expect(view.text()).toBe(durationText(pausedAt - start));
    }

    // The shared one-second tick lands a second after the pause.
    await pass(250);
    expect(view.text()).toBe(durationText(pausedAt + 1000 - start));

    // And the next second again, not sooner.
    await pass(250);
    expect(view.text()).toBe(durationText(pausedAt + 1000 - start));
    await pass(750);
    expect(view.text()).toBe(durationText(pausedAt + 2000 - start));

    await view.unmount();
    expect(pendingWaits()).toBe(0);
  });

  test('while paused, shares the one-second ticker with the other live duration counters', async () => {
    const start = Date.now() - 2000;
    await settle(() => setMotionPaused(true));
    const pausedAt = Date.now();

    const view = await mount(<ToolDuration part={runningTool(start)} />);
    expect(pendingWaits()).toBe(1);

    // A live counter already on the one-second channel costs no further timer.
    const counter = await mountHook(() => useDurationTickerNow(true, 1000), undefined);
    expect(pendingWaits()).toBe(1);
    expect(counter.current).toBe(pausedAt);

    await pass(1000);
    expect([counter.current, view.text()]).toEqual([pausedAt + 1000, durationText(pausedAt + 1000 - start)]);

    // The channel's timer lives until the last reader leaves.
    await view.unmount();
    expect(pendingWaits()).toBe(1);
    await counter.unmount();
    expect(pendingWaits()).toBe(0);
  });

  test('while not paused, still updates every 250 ms', async () => {
    const start = Date.now() - 2000;
    const view = await mount(<ToolDuration part={runningTool(start)} />);
    const mountedAt = Date.now();
    expect(view.text()).toBe(durationText(2000));

    await pass(250);
    expect(view.text()).toBe(durationText(mountedAt + 250 - start));

    await pass(250);
    expect(view.text()).toBe(durationText(mountedAt + 500 - start));

    await view.unmount();
    expect(pendingWaits()).toBe(0);
  });
});
