import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { mount, setGlobal, settle, until } from '@/test-kit/page';
import { holdWaitsFrom, pass } from '@/test-kit/clock';

const themeModule = await import('@/contexts/useThemeSystem');
mock.module('@/contexts/useThemeSystem', () => ({ ...themeModule, useThemeSystem: () => ({ currentTheme: { metadata: { variant: 'dark' } } }) }));
const { PreviewPane } = await import('./PreviewPane');

/** The preview proxy: its registrations, and what it answers for a page, in order. The last answer stays. */
const proxy = { registered: 0, refusal: '', answers: [] as Array<{ status: number; error?: string }>, asked: 0 };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

beforeEach(() => {
  holdWaitsFrom(200);
  Object.assign(proxy, { registered: 0, refusal: '', answers: [{ status: 200 }], asked: 0 });
  setGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/auth/url-token')) return json(200, { token: 'url-token', expiresAt: Date.now() + 600_000 });
    if (url.endsWith('/api/preview/targets')) {
      if (proxy.refusal) return json(400, { error: proxy.refusal });
      proxy.registered += 1;
      return json(200, { proxyBasePath: `/api/preview/proxy/${proxy.registered}`, previewToken: 'preview-token', expiresAt: Date.now() + 600_000 });
    }
    proxy.asked += 1;
    const answer = proxy.answers.length > 1 ? proxy.answers.shift()! : proxy.answers[0];
    return json(answer.status, { error: 'gone' }, answer.error ? { 'x-pichamber-preview-target-error': answer.error } : {});
  });
});

const later = async (seconds: number) => {
  for (let second = 0; second < seconds; second += 1) {
    await pass(1000);
    await settle(5);
  }
};

let port = 4000;
const open = (url = `http://localhost:${port += 1}/app?x=1`) => mount(<PreviewPane rawUrl={url} onNavigate={() => {}} />);
const frame = (page: Awaited<ReturnType<typeof open>>) => page.container.querySelector('iframe')?.getAttribute('src') ?? '';

describe('PreviewPane', () => {
  test('waits for a dev server that is starting, then shows its page through the proxy', async () => {
    proxy.answers = [{ status: 502 }, { status: 502 }, { status: 404 }];
    const page = await open();
    await until(() => page.has('Starting dev server...'));
    await later(3);
    expect(frame(page)).toMatch(/\/api\/preview\/proxy\/\d+\/app\?x=1&ocPreview=\d+&oc_preview_token=preview-token/);
  });

  test('says so when the dev server stays away, and tries again when asked', async () => {
    proxy.answers = [{ status: 502 }];
    const page = await open();
    await settle(5);
    await later(20);
    expect(page.has('Dev server is not responding.')).toBe(true);
    proxy.answers = [{ status: 200 }];
    await page.click('Retry');
    await until(() => frame(page) !== '');
    expect(frame(page)).not.toBe('');
  });

  test.each([
    ['once, when the proxy forgot the page', [{ status: 404, error: 'expired' }, { status: 200 }], 2, true],
    ['only once', [{ status: 404, error: 'expired' }], 2, false],
  ])('registers again %s', async (_name, answers, registrations, shown) => {
    proxy.answers = answers;
    const before = proxy.registered;
    const page = await open();
    await until(() => frame(page) !== '' || page.has('Could not start preview proxy.'));
    expect([proxy.registered - before >= registrations, frame(page) !== '']).toEqual([true, shown]);
    if (!shown) expect(page.has('gone')).toBe(true);
  });

  test('a refused registration gives the reason and can be tried again', async () => {
    proxy.refusal = 'Preview is off';
    const page = await open();
    await until(() => page.has('Preview is off'));
    expect(page.has('Preview is off')).toBe(true);
    proxy.refusal = '';
    await page.click('Reload preview');
    await until(() => frame(page) !== '');
    expect(frame(page)).not.toBe('');
  });

  test('loads another site as it is, and nothing for other addresses', async () => {
    const page = await open('https://example.com/a');
    expect([frame(page), page.has('Inspect preview element')]).toEqual(['https://example.com/a', false]);
    const other = await open('file:///etc/passwd');
    await settle();
    expect([frame(other), other.has('Preview needs a valid http(s) URL.'), proxy.asked]).toEqual(['', true, 0]);
  });
});
