import fs from 'node:fs';
import path from 'node:path';

export const PACKAGE_NAME = '@pi-chamber/web';
/** The folder of the copy that runs. */
export const PACKAGE_PATH = path.resolve(import.meta.dirname, '..', '..', '..');

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export const isVersion = (value) => typeof value === 'string' && VERSION.test(value);
export const isStableVersion = (value) => isVersion(value) && !value.includes('-');
export const isReleaseCandidate = (value) => typeof value === 'string' && /^\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(value);

/** The version in a copy of this package, or null when the folder holds none. */
export const readPackageVersion = (packagePath) => {
  try {
    const { name, version } = JSON.parse(fs.readFileSync(path.join(packagePath, 'package.json'), 'utf8'));
    return name === PACKAGE_NAME && typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
};

export const getCurrentVersion = () => readPackageVersion(PACKAGE_PATH) ?? 'unknown';

/** A prerelease comes before its release. Its parts compare as numbers where both are numbers, and a number comes before a word. */
const comparePrerelease = (left, right) => {
  if (!left || !right) return Number(Boolean(right)) - Number(Boolean(left));
  const [a, b] = [left.split('.'), right.split('.')];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if (a[index] === undefined) return -1;
    if (b[index] === undefined) return 1;
    const [isNumber, isOtherNumber] = [a[index], b[index]].map((part) => /^\d+$/.test(part));
    if (isNumber !== isOtherNumber) return isNumber ? -1 : 1;
    const difference = isNumber ? Number(a[index]) - Number(b[index]) : a[index].localeCompare(b[index]);
    if (difference !== 0) return difference;
  }
  return 0;
};

export const compareVersions = (left, right) => {
  const [a, b] = [left, right].map((value) => VERSION.exec(value.replace(/^v/, '')));
  if (!a || !b) return left.localeCompare(right, undefined, { numeric: true });
  for (const part of [1, 2, 3]) {
    if (a[part] !== b[part]) return Number(a[part]) - Number(b[part]);
  }
  return comparePrerelease(a[4], b[4]);
};
