import { mount } from '@/test-kit/page';
import { expect, test } from 'bun:test';
import { UploadProgressIcon } from './UploadProgressIcon';

test.each([[null, null], [42, '42'], [-5, '0'], [140, '100']])('an upload at %p says %p', async (progress, value) => {
  const page = await mount(<UploadProgressIcon filename="notes.zip" progress={progress}>icon</UploadProgressIcon>);
  const [bar] = page.select('[role=progressbar]');
  expect([bar!.getAttribute('aria-label'), bar!.getAttribute('aria-valuenow')]).toEqual(['Uploading notes.zip', value]);
});
