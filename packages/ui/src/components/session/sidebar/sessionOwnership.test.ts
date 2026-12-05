import { describe, expect, test } from 'bun:test';
import type { Session } from '@/lib/chat/types';

import { createSessionOwnershipIndex, isKnownActiveSessionDirectory } from './sessionOwnership';

describe('isKnownActiveSessionDirectory', () => {
  test('keeps an expanded-home session visible alongside registered project directories', () => {
    const session = { id: 'global', directory: '/home/ryder' } as Session;

    expect(isKnownActiveSessionDirectory(
      session,
      new Set(['/projects/pichamber', '/projects/khula-policy']),
      { allowUnknownDirectory: true, allowEmptyDirectorySet: true, homeDirectory: '/home/ryder' },
    )).toBe(true);
  });
});

describe('createSessionOwnershipIndex', () => {
  test('assigns sessions to the deepest project and registered worktree', () => {
    const sessions = [
      { id: 'nested', directory: '/projects/app/packages/admin/src' },
      { id: 'external-worktree', directory: '/worktrees/app-feature/src' },
      { id: 'worktree-fallback', project: { worktree: '/worktrees/app-feature/src' } },
      { id: 'directory-wins', directory: '/projects/app/packages/admin', project: { worktree: '/projects/app' } },
      { id: 'windows', directory: 'c:\\Projects\\App\\src' },
      { id: 'unassigned', directory: '/elsewhere' },
    ] as unknown as Session[];
    const projects = [
      { id: 'app', normalizedPath: '/projects/app' },
      { id: 'admin', normalizedPath: '/projects/app/packages/admin' },
      { id: 'windows-app', normalizedPath: 'C:/Projects/App' },
    ];
    const worktrees = new Map([
      ['/projects/app', [{ path: '/worktrees/app-feature' }]],
    ]);

    const ownership = createSessionOwnershipIndex(sessions, projects, worktrees);

    expect(ownership.bySessionId.get('nested')?.projectId).toBe('admin');
    expect(ownership.bySessionId.get('external-worktree')).toEqual({
      projectId: 'app',
      projectRoot: '/projects/app',
      scopeDirectory: '/worktrees/app-feature',
      kind: 'worktree',
    });
    expect(ownership.bySessionId.get('worktree-fallback')?.scopeDirectory).toBe('/worktrees/app-feature');
    expect(ownership.bySessionId.get('directory-wins')?.projectId).toBe('admin');
    expect(ownership.bySessionId.get('windows')?.projectId).toBe('windows-app');
    expect(ownership.bySessionId.has('unassigned')).toBe(false);
    expect(ownership.sessionsByProject.get('admin')?.map((session) => session.id)).toEqual([
      'nested',
      'directory-wins',
    ]);
    expect(ownership.sessionsByScope.get('/worktrees/app-feature')).toEqual(new Set([
      'external-worktree',
      'worktree-fallback',
    ]));
  });

  test('gives an exact project precedence over a colliding worktree', () => {
    const ownership = createSessionOwnershipIndex(
      [{ id: 'nested', directory: '/projects/app/packages/admin/src' } as Session],
      [
        { id: 'app', normalizedPath: '/projects/app' },
        { id: 'admin', normalizedPath: '/projects/app/packages/admin' },
      ],
      new Map([['/projects/app', [{ path: '/projects/app/packages/admin' }]]]),
    );

    expect(ownership.bySessionId.get('nested')?.projectId).toBe('admin');
    expect(ownership.bySessionId.get('nested')?.kind).toBe('project');
  });

  test('indexes archived sessions separately', () => {
    const ownership = createSessionOwnershipIndex(
      [],
      [{ id: 'app', normalizedPath: '/projects/app' }],
      new Map([['/projects/app', [{ path: '/worktrees/app-feature' }]]]),
      [
        { id: 'archived-child', directory: '/worktrees/app-feature/src', time: { archived: 1 } },
        { id: 'archived-fallback', project: { worktree: '/worktrees/app-feature' }, time: { archived: 1 } },
      ] as unknown as Session[],
    );

    expect(ownership.archivedSessionsByProject.get('app')?.map((session) => session.id)).toEqual([
      'archived-child',
      'archived-fallback',
    ]);
  });

  test('excludes home sessions from every project folder', () => {
    const ownership = createSessionOwnershipIndex(
      [
        { id: 'global', directory: '~' } as Session,
        { id: 'app-session', directory: '/projects/app' } as Session,
        { id: 'docs-session', directory: '/projects/docs' } as Session,
      ],
      [
        { id: 'app', normalizedPath: '/projects/app' },
        { id: 'docs', normalizedPath: '/projects/docs' },
      ],
      new Map(),
    );

    expect(ownership.bySessionId.has('global')).toBe(false);
    expect(ownership.sessionsByProject.get('app')?.map((session) => session.id)).toEqual(['app-session']);
    expect(ownership.sessionsByProject.get('docs')?.map((session) => session.id)).toEqual(['docs-session']);
  });

  test('gives home sessions to a project registered at home', () => {
    const ownership = createSessionOwnershipIndex(
      [
        { id: 'literal-home', directory: '~' } as Session,
        { id: 'expanded-home', directory: '/home/ryder' } as Session,
        { id: 'nested', directory: '/home/ryder/code/app' } as Session,
        { id: 'tmp-session', directory: '/tmp' } as Session,
      ],
      [
        { id: 'home', normalizedPath: '/home/ryder' },
        { id: 'app', normalizedPath: '/home/ryder/code/app' },
        { id: 'tmp', normalizedPath: '/tmp' },
      ],
      new Map(),
      [{ id: 'archived-home', directory: '/home/ryder', time: { archived: 1 } } as unknown as Session],
      { homeDirectory: '/home/ryder' },
    );

    expect(ownership.bySessionId.get('literal-home')).toEqual({
      projectId: 'home',
      projectRoot: '/home/ryder',
      scopeDirectory: '/home/ryder',
      kind: 'project',
    });
    expect(ownership.sessionsByProject.get('home')?.map((session) => session.id)).toEqual([
      'literal-home',
      'expanded-home',
    ]);
    expect(ownership.sessionsByProject.get('app')?.map((session) => session.id)).toEqual(['nested']);
    expect(ownership.sessionsByProject.get('tmp')?.map((session) => session.id)).toEqual(['tmp-session']);
    expect(ownership.archivedSessionsByProject.get('home')?.map((session) => session.id)).toEqual(['archived-home']);
  });

  test('keeps home sessions from a project above home', () => {
    const ownership = createSessionOwnershipIndex(
      [
        { id: 'expanded-home', directory: '/home/ryder' } as Session,
        { id: 'literal-home', directory: '~' } as Session,
      ],
      [{ id: 'all-homes', normalizedPath: '/home' }],
      new Map(),
      [{ id: 'archived-home', directory: '~', time: { archived: 1 } } as unknown as Session],
      { homeDirectory: '/home/ryder' },
    );

    expect(ownership.bySessionId.size).toBe(0);
    expect(ownership.archivedSessionsByProject.size).toBe(0);
  });

  test('supports a Windows drive root project', () => {
    const ownership = createSessionOwnershipIndex(
      [{ id: 'windows-root', directory: 'c:\\Users\\name\\project' } as Session],
      [{ id: 'drive', normalizedPath: 'C:/' }],
      new Map(),
    );

    expect(ownership.bySessionId.get('windows-root')?.projectId).toBe('drive');
  });

  test('resolves report-sized data once instead of once per project consumer', () => {
    const projects = Array.from({ length: 15 }, (_, index) => ({
      id: `project-${index}`,
      normalizedPath: `/projects/${index}`,
    }));
    const worktrees = new Map(projects.map((project, projectIndex) => [
      project.normalizedPath,
      Array.from({ length: projectIndex < 7 ? 5 : 4 }, (_, index) => ({
        path: `/worktrees/${projectIndex}/${index}`,
      })),
    ]));
    const sessions = Array.from({ length: 14_561 }, (_, index) => ({
      id: `session-${index}`,
      directory: `/worktrees/${index % 15}/${index % 4}/session/${index}`,
    })) as unknown as Session[];

    const ownership = createSessionOwnershipIndex(sessions, projects, worktrees);

    expect(ownership.bySessionId.size).toBe(14_561);
    expect(ownership.directoryResolutions).toBeLessThan(14_561 * 2);
    expect([...ownership.sessionsByProject.values()].reduce((total, bucket) => total + bucket.length, 0)).toBe(14_561);
  });
});
