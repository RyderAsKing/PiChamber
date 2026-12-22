import assert from 'node:assert/strict';
import test from 'node:test';

import { sanitizeRuntimeRequestHeaders } from './runtime-request-headers.mjs';

test('preserves safe custom headers', () => {
  assert.deepEqual(sanitizeRuntimeRequestHeaders({
    ' CF-Access-Client-Id ': ' client-id ',
    'X-Custom-Header': 'value',
  }), {
    'CF-Access-Client-Id': 'client-id',
    'X-Custom-Header': 'value',
  });
});

test('drops invalid and reserved headers', () => {
  assert.deepEqual(sanitizeRuntimeRequestHeaders({
    Authorization: 'Bearer proxy-token',
    'authorization': 'Bearer lower-token',
    'Bad:Name': 'value',
    'Bad\nName': 'value',
    'Bad-Value': 'line\nbreak',
    Empty: '',
    Good: 'ok',
  }), { Good: 'ok' });
});
