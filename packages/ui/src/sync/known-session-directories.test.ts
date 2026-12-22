import { afterEach, expect, test } from 'bun:test';

import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { listKnownSessionDirectories } from './known-session-directories';

const initialProjects = useProjectsStore.getState();
const initialDirectories = useDirectoryStore.getState();
afterEach(() => {
  useProjectsStore.setState(initialProjects, true);
  useDirectoryStore.setState(initialDirectories, true);
});

test('spellings of one path are one folder, under the first spelling', () => {
  useProjectsStore.setState({
    projects: ['/home/me/Dev/App/', '/home/me/dev/app', '/home/me'].map((path, index) => ({ id: `${index}`, path })),
  });
  useDirectoryStore.setState({ homeDirectory: '/home/me/' });
  expect(listKnownSessionDirectories()).toEqual(['/home/me/Dev/App', '/home/me']);
});
