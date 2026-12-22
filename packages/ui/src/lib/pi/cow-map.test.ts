import { expect, test } from 'bun:test';

import { CowMap } from './cow-map';

test('a fork sees what was there, keeps its own writes, and never gets slow to read', () => {
  let map = CowMap.from([['kept', 0], ['live', -1]]);
  const forks = [map];
  for (let index = 0; index < 60; index += 1) {
    map = map.fork();
    map.set('live', index);
    forks.push(map);
  }
  expect(forks.map((fork) => fork.get('live'))).toEqual(Array.from({ length: 61 }, (_, index) => index - 1));
  expect([map.has('kept'), map.has('gone'), map.get('kept'), map.size]).toEqual([true, false, 0, 2]);
  expect([...map].sort()).toEqual([['kept', 0], ['live', 59]]);
  // Each level is one more lookup.
  expect(Math.max(...forks.map((fork) => fork.depth)) < 30).toBe(true);
});
