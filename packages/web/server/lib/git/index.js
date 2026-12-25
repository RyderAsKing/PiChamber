// PiChamber never writes git config for identity or credentials.

export { isGitRepository, initRepository } from './repository.js';
export { getStatus } from './status.js';
export { getDiff, getFileDiff, getRangeDiff, resolveDiffSource } from './diff.js';
export * from './changes.js';
export * from './branches.js';
export * from './history.js';
export { getWorktreeBootstrapStatus } from './worktree-setup.js';
export { createWorktree, getWorktrees, removeWorktree, validateWorktreeCreate } from './worktrees.js';
