import { setGlobal, settle } from '@/test-kit/page';
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import { getRuntimeKey, switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { clearSessionOutsideFileGrants } from '@/lib/outsideFileGrants';
import { useFilesViewTabsStore } from '@/stores/useFilesViewTabsStore';
import { FakeFiles } from './__tests__/fake-files';

mock.module('@/components/ui', () => ({
  toast: { success() {}, error() {}, info() {}, warning() {} },
}));

const { FileDocument } = await import('./fileDocument');

beforeEach(async () => {
  await settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'http://127.0.0.1:4020', runtimeKey: 'local' }));
  useFilesViewTabsStore.setState({ byRoot: {}, outsideWorkspaceByRoot: {}, activeRuntimeKey: getRuntimeKey() });
  clearSessionOutsideFileGrants();
  setGlobal('fetch', async () => Response.json({ token: 'pass', expiresAt: Date.now() + 600_000 }));
});

afterEach(() => {
  setSystemTime();
  clearSessionOutsideFileGrants();
  useFilesViewTabsStore.getState().clearOutsideWorkspace();
});

const enableOutsideWorkspace = () => useFilesViewTabsStore.getState().setOutsideWorkspace('/repo', true);
const grantAnswer = (path: string, grant: string) => Response.json({ path, outsideFileGrant: grant });

test('reload acquires a session grant before an asset preview', async () => {
  const files = new FakeFiles({ '/tmp/photo.png': 'png' });
  enableOutsideWorkspace();
  const grants: string[] = [];
  setGlobal('fetch', async (input: RequestInfo | URL) => {
    if (String(input).includes('/api/fs/grant')) {
      grants.push('grant');
      return grantAnswer('/tmp/photo.png', 'grant-image');
    }
    return Response.json({ token: 'pass' });
  });
  const document = FileDocument.of(files, '/repo', '/tmp/photo.png');
  await document.reload();
  expect(grants).toHaveLength(1);
  expect(document.getState().status).toBe('ready');
  expect(document.getState().version).toBe(1);
  expect(document.readOptions.outsideFileGrant).toBe('grant-image');
  expect(files.asked).not.toContain('readFile /tmp/photo.png');
});

test('save, check, and download renew an expired session grant', async () => {
  const files = new FakeFiles({ '/tmp/a.txt': 'one' });
  enableOutsideWorkspace();
  let grant = 0;
  const seen: Array<{ method: string; options: { outsideFileGrant?: string } | undefined }> = [];
  setGlobal('fetch', async (input: RequestInfo | URL) => {
    if (String(input).includes('/api/fs/grant')) {
      grant += 1;
      return grantAnswer('/tmp/a.txt', `grant-${grant}`);
    }
    return Response.json({ token: 'pass' });
  });
  const write = files.writeFile;
  files.writeFile = async (path, content, options) => {
    seen.push({ method: 'write', options });
    return write(path, content, options);
  };
  const stat = files.statFile;
  files.statFile = async (path, options) => {
    seen.push({ method: 'stat', options });
    return stat(path, options);
  };
  const download = files.downloadFile;
  files.downloadFile = async (path, options) => {
    seen.push({ method: 'download', options });
    return download(path, options);
  };
  const document = FileDocument.of(files, '/repo', '/tmp/a.txt');
  await document.reload();
  document.edit('two');
  const grantFor = (method: string) => seen.find((entry) => entry.method === method)?.options?.outsideFileGrant;

  setSystemTime(Date.now() + 600_001);
  await document.save();
  expect(grantFor('write')).toBe('grant-2');

  setSystemTime(Date.now() + 600_001);
  await document.check();
  expect(grantFor('stat')).toBe('grant-3');

  setSystemTime(Date.now() + 600_001);
  await document.download();
  expect(grantFor('download')).toBe('grant-4');
});

test('a dirty draft becomes ready again after access is restored', async () => {
  const files = new FakeFiles({ '/tmp/a.txt': 'one' });
  enableOutsideWorkspace();
  setGlobal('fetch', async (input: RequestInfo | URL) => String(input).includes('/api/fs/grant')
    ? grantAnswer('/tmp/a.txt', 'grant')
    : Response.json({ token: 'pass' }));
  const document = FileDocument.of(files, '/repo', '/tmp/a.txt');
  await document.reload();
  document.edit('mine');

  useFilesViewTabsStore.getState().setOutsideWorkspace('/repo', false);
  clearSessionOutsideFileGrants();
  files.failing.readFile = 'Path is outside of active workspace';
  await document.reload();
  expect(document.getState().status).toBe('failed');
  expect(document.getState().draft).toBe('mine');

  files.failing = {};
  enableOutsideWorkspace();
  await document.reload();
  expect(document.getState().status).toBe('ready');
  expect(document.getState().draft).toBe('mine');
  await document.save();
  expect(files.content('/tmp/a.txt')).toBe('mine');
});
