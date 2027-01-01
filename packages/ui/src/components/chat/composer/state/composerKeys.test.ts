import '@/test-kit/page';
import { describe, expect, test } from 'bun:test';

import { handleComposerKey } from './composerKeys';

const makeHarness = ({
  text = '',
  selection = { start: 0, end: 0 },
  menuKind = null as 'command' | null,
} = {}) => {
  const recalled: string[] = [];
  const pickerKeys: string[] = [];
  let prevented = false;
  let stopped = false;

  const event = (key: string, mods: Partial<KeyboardEvent> = {}) => {
    prevented = false;
    stopped = false;
    return {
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
  };

  const run = (key: string, mods?: Partial<KeyboardEvent>) => {
    const ev = event(key, mods);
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
        older: () => 'previous prompt',
        newer: () => 'newer prompt',
      } as never,
      mode: 'normal',
      setMode: () => {},
      showMessage: (msg: string) => { recalled.push(msg); },
      isMobile: false,
      onEnter: () => {},
    });
    return { consumed, prevented, stopped };
  };

  return { run, recalled, pickerKeys };
};

describe('handleComposerKey', () => {
  test('leaves Alt+ArrowUp and Alt+ArrowDown alone instead of recalling history or driving the picker', () => {
    const empty = makeHarness({ text: '', selection: { start: 0, end: 0 } });
    expect(empty.run('ArrowUp', { altKey: true })).toEqual({ consumed: false, prevented: false, stopped: false });
    expect(empty.run('ArrowDown', { altKey: true })).toEqual({ consumed: false, prevented: false, stopped: false });
    expect(empty.recalled).toEqual([]);

    // Plain unmodified ArrowUp/ArrowDown still recall history.
    expect(empty.run('ArrowUp')).toEqual({ consumed: true, prevented: true, stopped: false });
    expect(empty.run('ArrowDown')).toEqual({ consumed: true, prevented: true, stopped: false });
    expect(empty.recalled).toEqual(['previous prompt', 'newer prompt']);

    // Open autocomplete picker also ignores Alt+ArrowUp/Down while keeping plain ArrowDown.
    const picker = makeHarness({ text: '/', selection: { start: 1, end: 1 }, menuKind: 'command' });
    expect(picker.run('ArrowDown', { altKey: true })).toEqual({ consumed: false, prevented: false, stopped: false });
    expect(picker.run('ArrowDown')).toEqual({ consumed: true, prevented: true, stopped: true });
    expect(picker.pickerKeys).toEqual(['ArrowDown']);
  });
});
