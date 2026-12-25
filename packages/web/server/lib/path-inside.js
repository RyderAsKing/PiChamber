import path from 'node:path';

/** Whether `target` is `root` itself or below it. Compares names only: resolve links first where they matter. */
export const isPathInside = (root, target) => {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
