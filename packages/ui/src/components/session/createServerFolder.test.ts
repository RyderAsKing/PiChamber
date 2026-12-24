import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Reply = { status: number; error?: string };

let generation = 0;
let answer: (workspace: string) => Reply = () => ({ status: 200 });
const workspaces: string[] = [];

mock.module('@/lib/runtime-switch', () => ({ getRuntimeEndpointGeneration: () => generation }));
mock.module('@/lib/runtime-fetch', () => ({
  runtimeFetch: async (_path: string, init: { query: { directory: string } }) => {
    workspaces.push(init.query.directory);
    const reply = answer(init.query.directory);
    return new Response(JSON.stringify({ error: reply.error }), { status: reply.status });
  },
}));

const { createServerFolder } = await import('./createServerFolder');

beforeEach(() => {
  generation = 0;
  workspaces.length = 0;
});

describe('createServerFolder', () => {
  test('creates inside the chosen folder when it exists', async () => {
    answer = () => ({ status: 200 });
    await createServerFolder('/home/u/code/app', '/home/u/code');
    expect(workspaces).toEqual(['/home/u/code']);
  });

  test('steps up past folders that do not exist yet', async () => {
    answer = (workspace) => (workspace === '/home/u' ? { status: 200 } : { status: 400, error: 'Directory not found' });
    await createServerFolder('/home/u/code/web/app', '/home/u/code/web/');
    expect(workspaces).toEqual(['/home/u/code/web/', '/home/u/code', '/home/u']);
  });

  test('steps up past a linked folder, which the server resolves elsewhere', async () => {
    answer = (workspace) =>
      workspace === '/home/u' ? { status: 200 } : { status: 400, error: 'Path is outside of active workspace' };
    await createServerFolder('/home/u/code/app', '/home/u/code');
    expect(workspaces).toEqual(['/home/u/code', '/home/u']);
  });

  test('stops at any other failure, and at the root', async () => {
    answer = () => ({ status: 403, error: 'Access denied' });
    await expect(createServerFolder('/srv/app', '/srv')).rejects.toThrow('Access denied');
    expect(workspaces).toEqual(['/srv']);

    workspaces.length = 0;
    answer = () => ({ status: 400, error: 'Directory not found' });
    await expect(createServerFolder('/srv/app', '/srv')).rejects.toThrow('Directory not found');
    expect(workspaces).toEqual(['/srv', '/']);
  });

  test('never continues on another server', async () => {
    answer = () => {
      generation += 1;
      return { status: 400, error: 'Directory not found' };
    };
    await expect(createServerFolder('/home/u/code/app', '/home/u/code')).rejects.toThrow('You switched servers');
    expect(workspaces).toEqual(['/home/u/code']);
  });
});
