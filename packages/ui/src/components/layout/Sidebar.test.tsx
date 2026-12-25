import { mount, settle } from '@/test-kit/page';
import { expect, test } from 'bun:test';
import { Sidebar } from './Sidebar';

test('an open sidebar is in place when the app loads, and slides only when it opens or closes', async () => {
  const view = (isOpen: boolean) => <Sidebar isOpen={isOpen} onClose={() => {}}>Sessions</Sidebar>;
  const page = await mount(view(true));
  const place = () => page.container.querySelector('aside')?.style.transform;
  expect(place()).toBe('translateX(0)');

  await page.render(view(false));
  expect(place()).toBe('translateX(-100%)');
  await page.render(view(true));
  expect(place()).toBe('translateX(-100%)');
  await settle(60);
  expect(place()).toBe('translateX(0)');
  await page.unmount();
});
