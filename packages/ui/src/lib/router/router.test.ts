import { beforeEach, describe, expect, test } from 'bun:test';

import { setGlobal } from '@/test-kit/dom';
import { parseRoute, updateBrowserURL } from './index';

const address = new URL('http://127.0.0.1/');
let written: string[] = [];
const write = (kind: string) => (_state: unknown, _title: string, url: string) => {
  written.push(`${kind} ${url}`);
  address.href = new URL(url, address).href;
};
setGlobal('window', { location: address, history: { pushState: write('push'), replaceState: write('replace') } });
beforeEach(() => { written = []; });

const at = (path: string) => { address.href = `http://127.0.0.1${path}`; };

describe('the address bar', () => {
  test.each([
    ['/', null, null],
    ['/?session=one', 'one', null],
    ['/?s=one', 'one', null],
    ['/session/a%20b?settings=Git', 'a b', 'git'],
    ['/s/one', 'one', null],
    ['/s/%E0%A4%A', '%E0%A4%A', null],
    ['/?settings=pichamber', null, 'home'],
    ['/?session=one&settings=preferences', 'one', 'home'],
    ['/?session=&settings=', null, null],
  ])('%s names session %p and settings page %p', (path, sessionId, settingsPage) => {
    at(path);
    expect(parseRoute()).toEqual({ sessionId, settingsPage });
  });

  test.each([
    ['/', { sessionId: 'one', settingsPage: null }, 'push /?session=one'],
    ['/app', { sessionId: 'one', settingsPage: 'git' }, 'push /app?session=one&settings=git'],
    ['/s/one', { sessionId: 'two', settingsPage: null }, 'push /?session=two'],
    ['/?settings=git', { sessionId: null, settingsPage: '' }, 'push /?settings=home'],
    ['/?session=one', { sessionId: null, settingsPage: null }, 'push /'],
    ['/?session=one', { sessionId: 'one', settingsPage: null }, undefined],
  ])('at %s, showing %p writes %p', (path, route, expected) => {
    at(path);
    updateBrowserURL(route);
    expect(written[0]).toBe(expected as string);
    expect(parseRoute()).toEqual({ ...route, settingsPage: route.settingsPage === '' ? 'home' : route.settingsPage });
  });

  test('a corrected address replaces the wrong one instead of adding a step back', () => {
    at('/s/old');
    updateBrowserURL({ sessionId: 'one', settingsPage: null }, { replace: true });
    expect(written).toEqual(['replace /?session=one']);
  });
});
