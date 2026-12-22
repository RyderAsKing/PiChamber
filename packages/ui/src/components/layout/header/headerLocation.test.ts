import { expect, test } from 'bun:test';
import { useProjectInView } from '@/hooks/useProjectForDirectory';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useWorktreeStore } from '@/stores/useWorktreeStore';
import { mountHook } from '@/test-kit/page';
import { getHeaderLocationLabel } from './headerLocation';

const HOME = '/home/ryder';
const project = { path: '/projects/khula-policy', label: 'KhulaPolicy' };
const homeProject = { path: HOME, label: 'Home' };

test.each([
  ['a draft in the home folder', project, '~', null],
  ['a session in the home folder', project, HOME, null],
  ['a home session when home is a project', homeProject, HOME, 'Home'],
  ['a home draft when home is a project', homeProject, '~', 'Home'],
  ['a project session', project, '/projects/khula-policy', 'KhulaPolicy'],
  ['no project', null, '/projects/khula-policy', null],
])('names the project of %s', (_case, activeProject, directory, label) => {
  expect(getHeaderLocationLabel(activeProject, directory, HOME)).toBe(label);
});

test.each([
  ['a folder in a project nobody chose, as when a link opens a session there', '/projects/api/src', 'api'],
  ['a worktree of that project', '/worktrees/fix-login', 'api'],
  ['a folder outside every project', '/tmp/notes', 'khula'],
  ['no folder yet', '', 'khula'],
])('in %s, the project in view is the right one', async (_case, directory, id) => {
  useProjectsStore.setState({ activeProjectId: 'khula', projects: [{ id: 'khula', path: '/projects/khula-policy' }, { id: 'api', path: '/projects/api' }] });
  useWorktreeStore.setState({ projects: new Map([['/projects/api', { status: 'ready', worktrees: [{ path: '/worktrees/fix-login', branch: 'fix-login' }] }]]) as never });
  const view = await mountHook(useProjectInView, directory);
  expect(view.current?.id).toBe(id);
});
