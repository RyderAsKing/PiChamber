import { expect, test } from 'bun:test';
import type { GitWorktree } from '@/lib/api/types';
import type { Session } from '@/lib/chat/types';
import { buildSections, createSessionOwner, scopeSections, searchSections, worktreeLabel } from './sidebarSections';

const project = (id: string, normalizedPath: string) => ({ id, normalizedPath, label: id });
const session = (directory: string, fields: Partial<Session> = {}) => ({ id: directory, title: 'x', directory, time: { created: 1 }, ...fields }) as Session;
const worktree = (path: string, branch = '') => ({ path, branch, name: path }) as GitWorktree;
const worktrees = new Map([['/work/app', [worktree('/trees/app-login', 'login'), worktree('/work/app/admin')]]]);

test.each([
  ['its folder', '/work/app', 'app', 'app'],
  ['a folder inside another, before that one\'s worktree', '/work/app/admin', 'admin', 'admin'],
  ['a worktree of a folder', '/trees/app-login', 'app', 'app'],
  ['a place below a folder that was not opened', '/work/app/src', null, 'app'],
  ['a place no folder holds', '/elsewhere', null, null],
  ['a drive', 'c:\\Users\\me', null, 'drive'],
  ['home', '~', '__home__', '__home__'],
  ['home by its path, though a folder lies above it', '/home/me', '__home__', '__home__'],
])('%s: who owns a session there, open and archived', (_, directory, open, archived) => {
  const projects = [project('app', '/work/app'), project('admin', '/work/app/admin'), project('drive', 'C:'), project('homes', '/home')];
  const ownerOf = createSessionOwner(projects, worktrees, '/home/me');
  expect([ownerOf(session(directory)), ownerOf(session(directory, { time: { created: 1, archived: 2 } }))]).toEqual([open, archived]);
});

test('a folder opened at home owns the home sessions', () => {
  const ownerOf = createSessionOwner([project('home', '/home/me')], new Map(), '/home/me');
  expect(['~', '/home/me'].map((directory) => ownerOf(session(directory)))).toEqual(['home', 'home']);
});

test.each([
  ['its branch', { branch: 'login', detached: false }, 'login'],
  ['its name when detached', { branch: null, detached: true }, 'review'],
])('a worktree is labeled by %s', (_, fields, label) => {
  expect(worktreeLabel({ ...worktree('/trees/review'), name: 'review', ...fields })).toBe(label);
});

test('fifteen thousand sessions are sorted into folders quickly', () => {
  const projects = Array.from({ length: 15 }, (_, index) => project(`p${index}`, `/p/${index}`));
  const sessions = Array.from({ length: 15_000 }, (_, index) => session(`/p/${index % 15}`, { id: `s${index}` }));
  const start = performance.now();
  const sections = buildSections(sessions, projects, { worktreesByProject: new Map(), ownerOf: createSessionOwner(projects, new Map(), null), compare: () => 0 });
  expect(performance.now() - start).toBeLessThan(1000);
  expect(sections.map((section) => section.sessions.length)).toEqual(Array(15).fill(1000));
});

test('sections are searched by title, folder, branch and path, and narrowed to a checkout', () => {
  const projects = [project('app', '/work/app'), project('empty', '/work/empty')];
  const sections = buildSections(
    [session('/work/app', { id: 'main', title: 'Fix Checkout' }), session('/trees/app-login', { id: 'linked' })],
    projects,
    { worktreesByProject: worktrees, ownerOf: createSessionOwner(projects, worktrees, null), compare: () => 0 },
  );
  const ids = (list: ReturnType<typeof scopeSections>) => list.map((section) => section.sessions.map((node) => node.session.id));
  expect(['checkout', 'login', 'app', 'trees', 'nothing'].map((query) => ids(searchSections(sections, query))))
    .toEqual([[['main']], [['linked']], [['main', 'linked']], [['linked']], []]);
  expect([undefined, null, '/trees/app-login'].map((path) => ids(scopeSections(sections, 'app', path))))
    .toEqual([[['main', 'linked']], [['main']], [['linked']]]);
  expect(ids(scopeSections(sections, null, null))).toEqual([['main', 'linked'], []]);
  expect(ids(scopeSections(sections, ['app', 'empty']))).toEqual([['main', 'linked'], []]);
});
