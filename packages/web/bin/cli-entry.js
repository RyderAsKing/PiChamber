import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/** Whether `moduleUrl` is the program being run, directly, through a link, or as the installed command `binName`. */
export function isModuleCliExecution(entryPath, moduleUrl, realpath = fs.realpathSync, binName) {
  if (!entryPath || !moduleUrl) return false;
  const resolve = (filePath) => {
    const resolved = path.resolve(filePath);
    try {
      return realpath(resolved);
    } catch {
      return resolved;
    }
  };
  const entry = resolve(entryPath);
  return entry === resolve(fileURLToPath(moduleUrl)) || (Boolean(binName) && path.parse(entry).name.toLowerCase() === binName);
}
