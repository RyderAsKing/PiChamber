import '@/test-kit/page';
import { describe, expect, test } from 'bun:test';

import { handleComposerKey } from './composerKeys';

const makeHarness = ({
  text = '/',
  selection = { start: 1, end: 1 },
  menuKind = 'command' as 'command' | null,
} = {}) => {
  const pickerKeys: string[] = [];
  const enterCalls: boolean[] = [];
  let prevented = false;
  let stopped = false;

  const run = (key: string, mods: Partial<KeyboardEvent> = {}) => {
    prevented = false;
    stopped = false;
    const ev = {
      key,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
      ...mods,
    } as unknown as KeyboardEvent;

    const consumed = handleComposerKey(ev, {
      box: {
        textRef: { current: text },
        marks: '',
        editorRef: {
          current: {
            getSelection: () => selection,
            setSelection: () => {},
            replaceRange: () => {},
          },
        },
      } as never,
      menu: {
        kind: menuKind,
        pickerRef: {
          current: {
            handleKeyDown: (k: string) => {
              pickerKeys.push(k);
              return true;
            },
          },
        },
      } as never,
      history: {
        older: () => null,
        newer: () => null,
      } as never,
      mode: 'normal',
      setMode: () => {},
      showMessage: () => {},
      isMobile: false,
      onEnter: (now: boolean) => { enterCalls.push(now); },
    });
    return { consumed, prevented, stopped };
  };

  return { run, pickerKeys, enterCalls };
};

describe('handleComposerKey', () => {
  test('lets Ctrl+Tab bypass an open picker while keeping plain Tab and modified Enter in the picker', () => {
    const picker = makeHarness({ text: '/comp', selection: { start: 5, end: 5 }, menuKind: 'command' });
    expect(picker.run('Tab', { ctrlKey: true })).toEqual({ consumed: false, prevented: false, stopped: false });
    expect(picker.run('Tab', { ctrlKey: true, shiftKey: true })).toEqual({ consumed: false, prevented: false, stopped: false });
    expect(picker.run('Tab')).toEqual({ consumed: true, prevented: true, stopped: true });
    expect(picker.run('Enter', { ctrlKey: true })).toEqual({ consumed: true, prevented: true, stopped: true });
    expect(picker.run('Enter', { metaKey: true })).toEqual({ consumed: true, prevented: true, stopped: true });
    expect(picker.run('Enter', { altKey: true })).toEqual({ consumed: true, prevented: true, stopped: true });
    expect(picker.pickerKeys).toEqual(['Tab', 'Enter', 'Enter', 'Enter']);
    expect(picker.enterCalls).toEqual([]);
  });
});
