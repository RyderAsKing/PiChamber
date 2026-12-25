import { expect, it } from 'vitest';

import { createSkillReadClassifier } from './skill-read-classifier.js';

const linux = createSkillReadClassifier({ cwd: '/work', platform: 'linux', skills: [{ name: 'review', filePath: '/work/skills/folder-name/SKILL.md' }] });
const windows = createSkillReadClassifier({ cwd: 'C:\\Work', platform: 'win32', skills: [{ name: 'review', filePath: 'C:\\Work\\skills\\review\\SKILL.md' }] });

it.each([
  ['the skill\'s file', linux, 'read', { path: '/work/skills/folder-name/SKILL.md' }, 'review'],
  ['a path from the working folder', linux, 'read', { path: 'skills/folder-name/SKILL.md' }, 'review'],
  ['other letter case on Windows', windows, 'READ', { file_path: 'c:\\work\\SKILLS\\review\\skill.md' }, 'review'],
  ['a SKILL.md Pi did not load', linux, 'read', { path: '/work/notes/SKILL.md' }, undefined],
  ['another tool', linux, 'write', { path: '/work/skills/folder-name/SKILL.md' }, undefined],
  ['no path', linux, 'read', {}, undefined],
])('names the skill a read loads: %s', (_case, classify, tool, args, name) => {
  expect(classify(tool, args)?.name).toBe(name);
});
