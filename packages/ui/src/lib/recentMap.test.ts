import { expect, test } from 'bun:test';

import { RecentMap } from './recentMap';

test('keeps what was read or written last, and makes what is missing once', () => {
  const map = new RecentMap<number>(2);
  let made = 0;
  const make = () => { made += 1; return made; };
  expect([map.getOrMake('a', make), map.getOrMake('b', make), map.getOrMake('a', make)]).toEqual([1, 2, 1]);
  map.set('c', 3);
  expect([...map.keys()]).toEqual(['a', 'c']);
  map.set('a', 4);
  map.set('d', 5);
  expect([...map]).toEqual([['a', 4], ['d', 5]]);
  expect(map.get('b')).toBeUndefined();
});
