import { constants } from 'node:fs';
import { mkdir, open, readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

/**
 * Encode a resolved cwd the same way Pi's SessionManager names
 * `~/.pi/agent/sessions/<encoded-cwd>`. Drive letters and both slash styles
 * become hyphens so Windows `C:\Users\name\project` matches Pi CLI sessions.
 */
export const encodePiSessionCwd = (cwd) => `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;

/**
 * Convert Git Bash, MSYS, Cygwin, and WSL drive paths to a native Windows
 * path. Mirrors Pi's `normalizeWindowsShellPath` so a folder picked as
 * `/c/Users/name/project` still lands in the same session directory as Pi.
 */
const normalizeWindowsShellPath = (filePath) => {
  if (!filePath.startsWith('/') || filePath.startsWith('//') || filePath.includes('\\')) return filePath;
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll('/', '\\');
  return `${match[1].toUpperCase()}:\\${suffix ?? ''}`;
};

/** Where Pi keeps the transcripts of a folder. */
export const getPiSessionDirectory = ({ cwd, agentDir, platform = process.platform, resolvePath = resolve }) => {
  const nativeCwd = platform === 'win32' ? normalizeWindowsShellPath(cwd) : cwd;
  return join(resolvePath(agentDir), 'sessions', encodePiSessionCwd(resolvePath(nativeCwd)));
};

class SessionJsonlError extends Error {
  constructor(code) {
    super('A Pi session JSONL file could not be read.');
    this.code = code;
  }
}

const malformed = () => new SessionJsonlError('MALFORMED_SESSION_JSONL');
const unreadable = () => new SessionJsonlError('SESSION_JSONL_UNREADABLE');
/** File system errors carry paths, so callers only learn that the file could not be read. */
const asJsonlError = (error) => (error instanceof SessionJsonlError ? error : unreadable());

const isEntry = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isSessionHeader = (entry) => isEntry(entry) && entry.type === 'session'
  && typeof entry.id === 'string' && entry.id.length > 0 && typeof entry.cwd === 'string';

// Session folders of a sandboxed project are writable by code in the sandbox,
// and the server and main daemon read them. A FIFO planted under a transcript
// name would hold a thread of Node's file pool for as long as nothing writes
// to it, so transcripts are opened without blocking and anything that is not
// a regular file is refused.
const openTranscript = async (filePath) => {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw unreadable();
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  return handle;
};

/**
 * Lines of a transcript read as text, split on "\n" only, as Pi's own
 * `loadEntriesFromFile` does. Node's readline also breaks at U+2028, U+2029
 * and U+0085, which JSON allows unescaped inside strings, so it would cut a
 * valid entry in two. A trailing "\r" stays on the line; `JSON.parse`
 * ignores it.
 */
async function* readTranscriptLines(input) {
  let parts = [];
  for await (const chunk of input) {
    let start = 0;
    let index;
    while ((index = chunk.indexOf('\n', start)) !== -1) {
      parts.push(chunk.slice(start, index));
      yield parts.join('');
      parts = [];
      start = index + 1;
    }
    if (start < chunk.length) parts.push(chunk.slice(start));
  }
  if (parts.length > 0) yield parts.join('');
}

/** Every entry of a transcript, header first. Throws at the first line that is not one. */
async function* readEntries(filePath) {
  let input;
  let hasHeader = false;
  try {
    input = (await openTranscript(filePath)).createReadStream({ encoding: 'utf8' });
    for await (const line of readTranscriptLines(input)) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        throw malformed();
      }
      if (!(hasHeader ? isEntry(entry) : isSessionHeader(entry))) throw malformed();
      hasHeader = true;
      yield entry;
    }
    if (!hasHeader) throw malformed();
  } catch (error) {
    throw asJsonlError(error);
  } finally {
    input?.destroy();
  }
}

/** The session header, without reading the rest of a transcript that can be many megabytes. */
export async function readPiSessionJsonlHeader(filePath) {
  const { value } = await readFirst(readEntries(filePath));
  return value;
}

/** Check a whole transcript, as opening it needs. Lists, startup and create check only headers. */
export async function validatePiSessionJsonlFile(filePath) {
  for await (const _entry of readEntries(filePath)) { /* Reading it is the check. */ }
}

const readFirst = async (generator) => {
  const first = await generator.next();
  await generator.return();
  return first;
};

/**
 * The transcripts under `agentDir` whose name (`<timestamp>_<id>.jsonl` or
 * `<id>.jsonl`) and header both hold `sessionId`. Files that cannot be read
 * are passed over.
 */
async function* searchTranscripts({ sessionId, agentDir }) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  const sessionsRoot = join(resolve(agentDir), 'sessions');
  const readFolder = (folder) => readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const folder of await readFolder(sessionsRoot)) {
    if (!folder.isDirectory()) continue;
    for (const file of await readFolder(join(sessionsRoot, folder.name))) {
      if (file.isDirectory() || !(file.name === `${sessionId}.jsonl` || file.name.endsWith(`_${sessionId}.jsonl`))) continue;
      const path = join(sessionsRoot, folder.name, file.name);
      const header = await readPiSessionJsonlHeader(path).catch(() => null);
      if (header?.id === sessionId) yield { id: sessionId, path, cwd: header.cwd };
    }
  }
}

/**
 * Every transcript of a session. Ids are unique, so more than one means
 * something other than Pi wrote a file; callers that route by transcript
 * choose among them (see the project sandbox manager).
 */
export const findPiSessionJsonlsById = (query) => Array.fromAsync(searchTranscripts(query));

/** The first transcript of a session, or null. */
export const findPiSessionJsonlById = async (query) => (await readFirst(searchTranscripts(query))).value ?? null;

/** The transcripts in a folder's session directory, which is created when missing. */
const openSessionDirectory = async ({ cwd, agentDir }) => {
  const directory = getPiSessionDirectory({ cwd, agentDir });
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const entries = await readdir(directory, { withFileTypes: true });
    return {
      directory,
      files: entries.filter((entry) => entry.name.endsWith('.jsonl') && !entry.isDirectory()).map(({ name }) => join(directory, name)),
    };
  } catch {
    throw unreadable();
  }
};

/** Pi skips transcripts it cannot read; the daemon reports the first one instead. */
export async function validatePiSessionJsonlDirectory(target) {
  for (const filePath of (await openSessionDirectory(target)).files) await readPiSessionJsonlHeader(filePath);
}

// Listing: header, first user prompt and latest name of each transcript.

const LIST_PREVIEW_CHARS = 500;
const LIST_FILE_CONCURRENCY = 8;
/** Bounds the memory a scan takes, however long the transcript is. */
const LIST_SCAN_CHUNK_BYTES = 256 * 1024;
const NEWLINE = 0x0a;
const SESSION_INFO_TOKEN = Buffer.from('"session_info"');
const USER_TOKEN = Buffer.from('"user"');

/** What a list needs of each file by path, valid while its dev, ino, size and mtime are the same. */
export const createPiSessionJsonlListCache = () => ({ entries: new Map() });

const readPreview = ({ content }) => {
  const text = Array.isArray(content)
    ? content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join(' ')
    : content;
  return typeof text === 'string' ? text.trim().slice(0, LIST_PREVIEW_CHARS) || undefined : undefined;
};

/**
 * Apply the lines in `buffer` to `state`. Only lines that can matter are
 * parsed: the first, those with a `"user"` token until a prompt is found, and
 * those with a `"session_info"` token. The last `session_info` wins, also
 * when it clears the name.
 */
const applyLines = (state, buffer) => {
  let start = 0;
  while (start < buffer.length) {
    if (state.header && state.firstMessage) {
      // Jump straight to the next rename.
      const token = buffer.indexOf(SESSION_INFO_TOKEN, start);
      if (token === -1) return;
      start = buffer.lastIndexOf(NEWLINE, token) + 1;
    }
    const newline = buffer.indexOf(NEWLINE, start);
    const line = buffer.subarray(start, newline === -1 ? buffer.length : newline);
    start += line.length + 1;
    const canMatter = !state.header || line.includes(SESSION_INFO_TOKEN) || (!state.firstMessage && line.includes(USER_TOKEN));
    if (!canMatter) continue;
    const text = line.toString('utf8');
    if (!text.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(text);
    } catch { /* Not an entry: only the header has to be one here. */ }
    if (!state.header) {
      if (!isSessionHeader(entry)) throw malformed();
      state.header = entry;
    } else if (entry?.type === 'session_info') {
      state.name = typeof entry.name === 'string' ? entry.name.trim() || undefined : undefined;
    } else if (!state.firstMessage && entry?.type === 'message' && entry.message?.role === 'user') {
      state.firstMessage = readPreview(entry.message);
    }
  }
};

/**
 * Read `[state.offset, size)` in chunks and move `state.offset` past the last
 * complete line. A line still being written is left for the next scan, except
 * that a file with nothing but a header may lack its newline.
 */
const scan = async (filePath, state, size) => {
  const handle = await openTranscript(filePath);
  try {
    let position = state.offset;
    let rest = [];
    while (position < size) {
      const chunk = Buffer.allocUnsafe(Math.min(LIST_SCAN_CHUNK_BYTES, size - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const data = chunk.subarray(0, bytesRead);
      const end = data.lastIndexOf(NEWLINE) + 1;
      if (end === 0) {
        rest.push(data);
        continue;
      }
      const lines = Buffer.concat([...rest, data.subarray(0, end)]);
      applyLines(state, lines);
      state.offset += lines.length;
      rest = [data.subarray(end)];
    }
    if (!state.header) applyLines(state, Buffer.concat(rest));
  } finally {
    await handle.close().catch(() => {});
  }
  if (!state.header) throw malformed();
};

/** The list fields of one file: from the cache when it is unchanged, reading only what was added when it grew, and from the start otherwise. */
const readListState = async (filePath, { dev, ino, size, mtimeMs }, cache) => {
  const cached = cache.entries.get(filePath);
  const isSameFile = cached?.dev === dev && cached.ino === ino;
  if (isSameFile && cached.size === size && cached.mtimeMs === mtimeMs) return cached.state;
  const state = isSameFile && size > cached.size ? { ...cached.state } : { offset: 0 };
  await scan(filePath, state, size);
  cache.entries.set(filePath, { dev, ino, size, mtimeMs, state });
  return state;
};

const readListRow = async (filePath, cache) => {
  try {
    const fileStat = await stat(filePath);
    const { header, name, firstMessage } = await readListState(filePath, fileStat, cache);
    const createdAt = Date.parse(header.timestamp);
    return {
      path: filePath,
      id: header.id,
      cwd: header.cwd,
      ...(name ? { name } : {}),
      ...(typeof header.parentSession === 'string' ? { parentSessionPath: header.parentSession } : {}),
      created: Number.isFinite(createdAt) ? new Date(createdAt) : fileStat.mtime,
      modified: fileStat.mtime,
      ...(firstMessage ? { firstMessage } : {}),
    };
  } catch (error) {
    cache.entries.delete(filePath);
    throw asJsonlError(error);
  }
};

/** The sessions of a folder, most recent first. One that cannot be read fails the whole list. */
export async function listPiSessionJsonlDirectory({ cwd, agentDir, cache }) {
  const { directory, files } = await openSessionDirectory({ cwd, agentDir });
  const present = new Set(files);
  for (const path of cache.entries.keys()) if (dirname(path) === directory && !present.has(path)) cache.entries.delete(path);
  const sessions = [];
  const queue = files.entries();
  await Promise.all(Array.from({ length: LIST_FILE_CONCURRENCY }, async () => {
    for (const [index, filePath] of queue) sessions[index] = await readListRow(filePath, cache);
  }));
  return sessions.sort((left, right) => right.modified - left.modified);
}
