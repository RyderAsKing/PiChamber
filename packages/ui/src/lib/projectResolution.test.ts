import { describe, expect, test } from 'bun:test';

import type { ProjectEntry } from './api/types';
import { resolveProjectForSessionDirectory } from './projectResolution';

const projects: ProjectEntry[] = [
  { id: 'app', path: '/projects/app' },
  { id: 'nested', path: '/external/app-task/packages/admin' },
];

describe('resolveProjectForSessionDirectory', () => {
  test('resolves a sibling worktree to its registered owning project', () => {
    const worktrees = new Map([
      ['/projects/app', [{ path: '/external/app-task' }]],
    ]);
    expect(resolveProjectForSessionDirectory(projects, worktrees, '/external/app-task/src')?.id).toBe('app');
  });

  test('gives an explicitly registered nested project precedence over worktree ownership', () => {
    const worktrees = new Map([
      ['/projects/app', [{ path: '/external/app-task' }]],
    ]);
    expect(resolveProjectForSessionDirectory(projects, worktrees, '/external/app-task/packages/admin/src')?.id).toBe('nested');
  });

  test('preserves the legacy two-argument directory form', () => {
    expect(resolveProjectForSessionDirectory(projects, '/projects/app/src')?.id).toBe('app');
  });
});

describe('resolveProjectForSessionDirectory for home sessions', () => {
  const homeProjects: ProjectEntry[] = [
    { id: 'all-homes', path: '/home' },
    { id: 'app', path: '/home/ryder/app' },
    { id: 'home', path: '/home/ryder' },
  ];

  test('gives literal and expanded home sessions to the project registered at home', () => {
    expect(resolveProjectForSessionDirectory(homeProjects, new Map(), '~', '/home/ryder')?.id).toBe('home');
    expect(resolveProjectForSessionDirectory(homeProjects, new Map(), '/home/ryder', '/home/ryder')?.id).toBe('home');
    expect(resolveProjectForSessionDirectory(homeProjects, new Map(), '/home/ryder/app/src', '/home/ryder')?.id).toBe('app');
  });

  test('never lets a project above home claim a home session', () => {
    const aboveOnly = homeProjects.filter((project) => project.id === 'all-homes');
    expect(resolveProjectForSessionDirectory(aboveOnly, new Map(), '/home/ryder', '/home/ryder')).toBeNull();
    expect(resolveProjectForSessionDirectory(aboveOnly, new Map(), '~', '/home/ryder')).toBeNull();
  });
});
