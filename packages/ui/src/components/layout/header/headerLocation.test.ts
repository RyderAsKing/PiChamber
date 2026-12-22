import { expect, test } from 'bun:test';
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
