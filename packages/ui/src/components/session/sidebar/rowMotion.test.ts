import { describe, expect, test } from 'bun:test';
import { keysInOrder } from './rowMotion';

const moved = (before: string, after: string) => {
  const stayed = keysInOrder([...before], [...after]);
  return [...after].filter((key) => !stayed.has(key)).join('');
};

describe('keysInOrder', () => {
  test('moves only the row that jumped', () => {
    expect(moved('abcde', 'eabcd')).toBe('e');
    expect(moved('abcde', 'bcdea')).toBe('a');
    expect(moved('abcde', 'acdbe')).toBe('b');
  });

  test('counts new rows as moved, and leaves the rest alone when some are gone', () => {
    expect(moved('abc', 'axbyc')).toBe('xy');
    expect(moved('abcde', 'ace')).toBe('');
    expect(moved('', 'ab')).toBe('ab');
  });

  test('keeps the longest run of a shuffled list', () => {
    expect(moved('abcdef', 'dabcfe')).toHaveLength(2);
    expect(moved('abc', 'cba')).toHaveLength(2);
  });
});
