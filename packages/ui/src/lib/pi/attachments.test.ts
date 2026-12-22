import { expect, test } from 'bun:test';

import { sanitizeFilename } from './attachments';

test.each([
  ['report final.pdf', 'report final.pdf'],
  ['../../etc/passwd', '____etc_passwd'],
  ['C:\\Users\\test\\file.txt', 'C:_Users_test_file.txt'],
  ['file\u0000na\u0007me.txt', 'filename.txt'],
  ['.env', 'env'],
  ['...', '_'],
  ['\u0000', 'attachment'],
  ['', 'attachment'],
  ['a'.repeat(500), 'a'.repeat(200)],
])('the file name %j is sent as %j', (name, sent) => {
  expect(sanitizeFilename(name)).toBe(sent);
});
