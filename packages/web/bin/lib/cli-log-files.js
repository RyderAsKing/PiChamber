import fs from 'fs';
import path from 'path';

const LOG_ROTATE_MAX_BYTES = 10 * 1024 * 1024;
const LOG_ROTATE_KEEP = 5;

const fileSize = (filePath) => fs.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;

/** Opens a log for appending, after moving a large one aside. */
function openLogFile(logPath) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  if (fileSize(logPath) >= LOG_ROTATE_MAX_BYTES) {
    for (let index = LOG_ROTATE_KEEP - 1; index >= 0; index -= 1) {
      try {
        fs.renameSync(index ? `${logPath}.${index}` : logPath, `${logPath}.${index + 1}`);
      } catch {
        // Not that many rotated files yet.
      }
    }
  }
  return fs.openSync(logPath, 'a');
}

function readTailLines(filePath, lineCount) {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines.slice(-lineCount);
}

/** Calls `onLine` for each line added to a file from now on. Returns what stops it. */
function followFile(filePath, onLine) {
  let position = fileSize(filePath);
  let remainder = '';
  const interval = setInterval(() => {
    try {
      const size = fileSize(filePath);
      if (size < position) position = 0;
      if (size === position) return;
      const buffer = Buffer.alloc(size - position);
      const fd = fs.openSync(filePath, 'r');
      try {
        fs.readSync(fd, buffer, 0, buffer.length, position);
      } finally {
        fs.closeSync(fd);
      }
      position = size;
      const lines = (remainder + buffer.toString('utf8')).split(/\r?\n/);
      remainder = lines.pop();
      lines.forEach(onLine);
    } catch {
      // Being rotated: the next round reads it.
    }
  }, 400);
  return () => clearInterval(interval);
}

export { openLogFile, readTailLines, followFile };
