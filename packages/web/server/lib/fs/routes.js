import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import nodeFsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isPathInside } from '../path-inside.js';
import { resolvePiChamberDataDir as defaultPiChamberDataDir } from '../pichamber-data-dir.js';
import { createFsSearchRuntime } from './search.js';
import { pickHostDirectory } from './pick-directory.js';
import { createProjectIconResolver } from './project-icon.js';

const OUTSIDE_FILE_GRANT_TTL_MS = 10 * 60 * 1000;

const outsideFileGrants = new Map();

const pruneOutsideFileGrants = () => {
  for (const [token, grant] of outsideFileGrants) {
    if (grant.expiresAt <= Date.now()) outsideFileGrants.delete(token);
  }
};

/** An answer other than success, thrown from a route. `extra` joins `error` in the body. */
const refusal = (status, error, extra = {}) => Object.assign(new Error(error), { status, body: { error, ...extra } });

/** The path as it was sent: a space at its end is part of a name. */
const requirePath = (value, message = 'Path is required') => {
  if (typeof value !== 'string' || !value.trim()) throw refusal(400, message);
  return value;
};

// File-save revision protocol (finding #8).
//
// Cooperating PiChamber writers attach the opaque `expectedRevision` they read
// to every save. The server serializes compare+atomic-replace per canonical
// file so two writers with the same base revision cannot both win: the first
// commits, the second receives a typed 409 `file-revision-conflict` with the
// current revision and re-reads before retrying.
//
// Revision format is opaque to clients (exact string compare only):
//   `v1:<size>:<mtimeMs>:<sha256hex>` for hashed text, or
//   `v1:<size>:<mtimeMs>` when content exceeds the hash ceiling.
// A missing file has revision `null` on the wire; `expectedRevision: null`
// (or the literal `'missing'`) means "create only". `overwrite: true` is
// the explicit force path that bypasses the check. Omitting
// `expectedRevision` preserves legacy unconditional writes for older clients
// and non-editor callers.
//
// External processes that write without this protocol are non-cooperating:
// check and replace cannot be atomic against them. Last writer still wins on
// disk; the next cooperating save observes a revision mismatch and conflicts
// instead of silently overwriting. See DOCUMENTATION.md.
const FILE_REVISION_HASH_MAX_BYTES = 5 * 1024 * 1024;

/** `content` is the file's text or bytes, or null when they are unknown. */
const fileRevision = (content, { size, mtimeMs }) => {
  const metadata = `v1:${size}:${mtimeMs}`;
  if (content === null || size > FILE_REVISION_HASH_MAX_BYTES) return metadata;
  return `${metadata}:${createHash('sha256').update(content).digest('hex')}`;
};

// Cheap-path for change polling: when the client sends the exact revision it
// already holds and size+mtime are unchanged, skip the full read+hash a fresh
// revision would require. A same-size, same-mtime external write is already
// undetectable to metadata polling, so this preserves the polling contract.
// The hash-ceiling category must match too; a size that crossed the ceiling
// means the content changed and the real revision must be computed.
const isCurrentRevision = (known, stats) => {
  if (typeof known !== 'string') return false;
  const metadata = fileRevision(null, stats);
  if (stats.size > FILE_REVISION_HASH_MAX_BYTES) return known === metadata;
  return known.startsWith(`${metadata}:`) && /^[0-9a-f]{64}$/.test(known.slice(metadata.length + 1));
};

const fileWriteLocks = new Map();

const withFileWriteLock = (key, fn) => {
  const previous = fileWriteLocks.get(key) || Promise.resolve();
  const next = previous.then(fn, fn);
  const tracked = next.catch(() => {});
  fileWriteLocks.set(key, tracked);
  void tracked.finally(() => {
    if (fileWriteLocks.get(key) === tracked) fileWriteLocks.delete(key);
  });
  return next;
};

export const mintOutsideFileGrant = async (targetPath, { scopes = ['stat', 'read', 'raw'] } = {}) => {
  const canonicalPath = await nodeFsPromises.realpath(requirePath(targetPath));
  if (!(await nodeFsPromises.stat(canonicalPath)).isFile()) {
    throw new Error('Outside file grants require a file path');
  }
  pruneOutsideFileGrants();
  const token = randomUUID();
  const expiresAt = Date.now() + OUTSIDE_FILE_GRANT_TTL_MS;
  outsideFileGrants.set(token, { canonicalPath, scopes: new Set(scopes), expiresAt });
  return { path: canonicalPath, outsideFileGrant: token, expiresAt };
};

/** The grant's file, when the token is good for this use. The caller checks that it is the file asked for. */
const grantedPath = (token, scope) => {
  pruneOutsideFileGrants();
  if (typeof token !== 'string' || !token.trim()) {
    throw refusal(400, 'Outside workspace file access requires a grant');
  }
  const grant = outsideFileGrants.get(token.trim());
  if (!grant) throw refusal(400, 'Outside workspace file grant is invalid or expired');
  if (!grant.scopes.has(scope)) throw refusal(400, 'Outside workspace file grant does not allow this operation');
  return grant.canonicalPath;
};

const FILE_MIME_MAP = Object.freeze({
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
});

const MAX_SERVE_BYTES = 100 * 1024 * 1024;

const mimeTypeOf = (file) => FILE_MIME_MAP[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

// An SVG opened as a page must not run scripts: they would have this origin's
// access, and could read the URL token from the page's own address.
const SCRIPTLESS_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const deriveCloneDirectoryName = (remote) => {
  const name = remote.split(/[?#]/, 1)[0].match(/([^/:]+?)(?:\.git)?\/?$/)?.[1].trim();
  if (!name || name === '.' || name === '..') {
    throw refusal(400, 'Could not infer repository directory name from URL');
  }
  return name;
};

export const registerFsRoutes = (app, {
  fsPromises = nodeFsPromises,
  spawn = nodeSpawn,
  platform = process.platform,
  normalizeDirectoryPath,
  resolveProjectDirectory,
  buildAugmentedPath,
  resolveGitBinaryForSpawn,
  configRoots,
  // The folders outside a sandboxed project its sessions may use:
  // `{ path (real), access: 'read' | 'readWrite' }` for a project directory.
  extraFoldersFor = async () => [],
  pickDirectory = pickHostDirectory,
  resolvePiChamberDataDir = defaultPiChamberDataDir,
}) => {
  const projectIcons = createProjectIconResolver();
  const search = createFsSearchRuntime({
    fsPromises,
    path,
    spawn,
    resolveGitBinaryForSpawn,
    gitCheckIgnoreTimeoutMs: Number(process.env.PICHAMBER_GIT_CHECK_IGNORE_TIMEOUT_MS),
  });

  /**
   * `run` returns the JSON body, or sends its own answer and returns nothing.
   * It throws a `refusal` for any other status. `missing` answers ENOENT and
   * `denied` answers a refusal by the operating system.
   */
  const route = (method, pattern, { failure, denied, missing }, run) => {
    app[method](pattern, async (req, res) => {
      try {
        const body = await run(req, res);
        if (body !== undefined) res.json(body);
      } catch (error) {
        if (error?.body) return res.status(error.status).json(error.body);
        if (missing && error?.code === 'ENOENT') return res.status(404).json(missing);
        if (denied && (error?.code === 'EACCES' || error?.code === 'EPERM')) {
          return res.status(403).json({ error: denied, reason: 'os-permission' });
        }
        console.error(`${failure}:`, error);
        return res.status(500).json({ error: error?.message || failure });
      }
    });
  };

  // The real path of a target that may not exist yet: its deepest existing
  // parent resolved, so every spelling of the same missing file agrees.
  const canonicalPath = async (target) => {
    const missing = [];
    for (let current = target; ; current = path.dirname(current)) {
      try {
        return path.join(await fsPromises.realpath(current), ...missing);
      } catch (error) {
        if (error?.code !== 'ENOENT' || path.dirname(current) === current) return path.resolve(target);
        missing.unshift(path.basename(current));
      }
    }
  };

  const worktreeRoots = async (directory) => {
    try {
      const { getWorktrees } = await import('../git/index.js');
      return (await getWorktrees(directory)).map((worktree) => path.resolve(worktree.path));
    } catch (error) {
      console.warn('Failed to resolve worktree roots:', error);
      return [];
    }
  };

  /** What the project's extra folders allow for a real path: 'readWrite', 'read', or null when it is in none. */
  const extraFolderAccess = async (directory, real) => {
    const holding = (await extraFoldersFor(directory)).filter((folder) => isPathInside(folder.path, real));
    if (holding.length === 0) return null;
    return holding.some(({ access }) => access === 'readWrite') ? 'readWrite' : 'read';
  };

  /**
   * The path asked for and the root that allows it: the project, PiChamber's config, or a worktree. With
   * `extraFolders`, `base` is null for a path only an extra folder holds.
   */
  const resolveInWorkspace = async (req, targetPath, { extraFolders = false } = {}) => {
    const project = await resolveProjectDirectory(req);
    if (!project.directory) throw refusal(400, project.error || 'Active workspace is required');
    const resolved = path.resolve(normalizeDirectoryPath(requirePath(targetPath)));
    const roots = [project.directory, ...configRoots].map((root) => path.resolve(root));
    const base = roots.find((root) => isPathInside(root, resolved))
      // The project's directory is its real one, and the page may know it by a link to it.
      ?? (isPathInside(roots[0], await canonicalPath(resolved)) ? roots[0] : null)
      ?? (await worktreeRoots(project.directory)).find((root) => isPathInside(root, resolved));
    if (!base && !(extraFolders && await extraFolderAccess(project.directory, await canonicalPath(resolved)))) {
      throw refusal(400, 'Path is outside of active workspace');
    }
    return { base: base ?? null, resolved, directory: project.directory };
  };

  /** Refuses a real path that is neither under its `base` nor in an extra folder; returns the latter's access. */
  const requireAccess = async ({ base, directory }, real, denied) => {
    if (base && isPathInside(await canonicalPath(base), real)) return null;
    const access = await extraFolderAccess(directory, real);
    if (!access) throw refusal(403, denied);
    return access;
  };

  // A linked folder inside the workspace can lead out of it, so changes check
  // the real location too. `entry` is for delete and rename, which act on a
  // link itself.
  const resolveForChange = async (req, targetPath, { entry = false } = {}) => {
    const { base, resolved } = await resolveInWorkspace(req, targetPath);
    if (entry && resolved === base) return { base, resolved };
    const real = entry
      ? path.join(await canonicalPath(path.dirname(resolved)), path.basename(resolved))
      : await canonicalPath(resolved);
    if (!isPathInside(await canonicalPath(base), real)) throw refusal(403, 'Access denied');
    return { base, resolved };
  };

  /**
   * A file inside the workspace or an extra folder of it, or the one an `allowOutsideWorkspace` request holds a
   * grant for. `extraFolder` is the access of the extra folder it is in, else null.
   */
  const openFile = async (req, targetPath, scope, { extraFolders = true } = {}) => {
    let file;
    let extraFolder = null;
    if (req.query.allowOutsideWorkspace === 'true') {
      try {
        const granted = grantedPath(req.query.outsideFileGrant, scope);
        file = await fsPromises.realpath(path.resolve(normalizeDirectoryPath(targetPath)));
        if (file !== granted) throw refusal(400, 'Outside workspace file grant does not match requested path');
      } catch (error) {
        if (error.body) console.warn(`Rejected outside-workspace ${scope}: ${error.message}`);
        throw error;
      }
    } else {
      const place = await resolveInWorkspace(req, targetPath, { extraFolders });
      file = await fsPromises.realpath(place.resolved);
      extraFolder = await requireAccess(place, file, 'Access to file denied');
      if (extraFolder && !extraFolders) throw refusal(403, 'Access to file denied');
    }
    const stats = await fsPromises.stat(file);
    if (!stats.isFile()) throw refusal(400, 'Specified path is not a file');
    return { file, stats, extraFolder };
  };

  route('get', '/api/fs/home', { failure: 'Failed to resolve home directory' }, () => {
    const home = os.homedir();
    if (!home) throw new Error('Failed to resolve home directory');
    return { home, pichamberDataDir: resolvePiChamberDataDir() };
  });

  route('post', '/api/fs/mkdir', { failure: 'Failed to create directory', denied: 'Access denied' }, async (req) => {
    const target = requirePath(req.body?.path);
    if (req.body.allowOutsideWorkspace) {
      console.warn('Rejected outside-workspace mkdir without trusted directory grant');
      throw refusal(403, 'Outside workspace directory creation requires a grant');
    }
    const { resolved } = await resolveForChange(req, target);
    await fsPromises.mkdir(resolved, { recursive: true });
    return { success: true, path: resolved };
  });

  route('post', '/api/fs/grant', { failure: 'Failed to grant file access' }, async (req) => {
    return mintOutsideFileGrant(requirePath(req.body?.path), { scopes: ['stat', 'read', 'raw', 'write'] });
  });

  const statIfPresent = (target) => fsPromises.stat(target).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });

  const runGitClone = (remote, target) => new Promise((resolve, reject) => {
    const child = spawn(resolveGitBinaryForSpawn(), ['clone', '--', remote, path.basename(target)], {
      cwd: path.dirname(target),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: buildAugmentedPath(process.env.PATH || ''), GIT_TERMINAL_PROMPT: '0' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout += data.toString(); });
    child.stderr.on('data', (data) => { stderr += data.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      const output = `${stdout}\n${stderr}`.trim();
      if (code === 0) resolve(output);
      else reject(new Error(output || `git clone failed with exit code ${code}`));
    });
  });

  route('post', '/api/fs/clone', { failure: 'Failed to clone repository' }, async (req) => {
    const remote = requirePath(req.body?.remoteUrl, 'Repository URL is required').trim();
    const destination = requirePath(req.body?.destinationPath, 'Destination path is required').trim();
    let target = path.resolve(normalizeDirectoryPath(destination));
    if (/[\\/]$/.test(destination) || (await statIfPresent(target))?.isDirectory()) {
      target = path.join(target, deriveCloneDirectoryName(remote));
    }
    await fsPromises.mkdir(path.dirname(target), { recursive: true });
    if (await statIfPresent(target)) throw refusal(409, 'Destination path already exists');
    return { success: true, path: target, output: await runGitClone(remote, target) };
  });

  const FILE_ERRORS = { denied: 'Access to file denied', missing: { error: 'File not found' } };

  /** `optional=true` answers a missing file with `whenMissing()` instead of a 404. */
  const orMissing = (req, promise, whenMissing) => promise.catch((error) => {
    if (error?.code === 'ENOENT' && req.query.optional === 'true') return whenMissing();
    throw error;
  });

  const statFile = async (req, requested) => {
    const { file, stats, extraFolder } = await openFile(req, requested, 'stat');
    const { size, mtimeMs } = stats;
    let revision = req.query.knownRevision;
    if (!isCurrentRevision(revision, stats)) {
      const content = size > FILE_REVISION_HASH_MAX_BYTES ? null : await fsPromises.readFile(file).catch(() => null);
      revision = fileRevision(content, stats);
    }
    return { path: file, isFile: true, size, mtimeMs, revision, exists: true, ...(extraFolder ? { extraFolder } : {}) };
  };

  route('get', '/api/fs/stat', { failure: 'Failed to stat file', ...FILE_ERRORS }, (req) => {
    const requested = requirePath(req.query.path);
    return orMissing(req, statFile(req, requested), () => ({ path: requested, exists: false }));
  });

  // A concurrent writer may have truncated the file between our stat and read
  // (O_TRUNC window), so an empty read of a file that had content is retried.
  const readSettledText = async (file, stats) => {
    let content = await fsPromises.readFile(file, 'utf8');
    for (let attempt = 1; attempt <= 3 && content.length === 0 && stats.size > 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      content = await fsPromises.readFile(file, 'utf8');
    }
    return content;
  };

  route('get', '/api/fs/read', { failure: 'Failed to read file', ...FILE_ERRORS }, async (req, res) => {
    const read = async () => {
      const { file, stats, extraFolder } = await openFile(req, requirePath(req.query.path), 'read');
      const content = await readSettledText(file, stats);
      res.setHeader('x-pichamber-file-revision', fileRevision(content, stats));
      if (extraFolder) res.setHeader('x-pichamber-extra-folder', extraFolder);
      return content;
    };
    const content = await orMissing(req, read(), () => {
      res.setHeader('x-pichamber-file-exists', 'false');
      return '';
    });
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/plain').send(content);
  });

  const sendBytes = async (res, file, type) => {
    const content = await fsPromises.readFile(file);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type(type).send(content);
  };

  route('get', '/api/fs/raw', { failure: 'Failed to read file', ...FILE_ERRORS }, async (req, res) => {
    const { file } = await openFile(req, requirePath(req.query.path), 'raw');
    const known = mimeTypeOf(file);
    const type = known.startsWith('image/') || known === 'application/pdf' ? known : 'application/octet-stream';
    if (req.query.download === 'true') {
      // RFC 5987: filename*= carries the exact name, with an ASCII-only
      // filename= as fallback for older clients.
      const name = path.basename(file);
      const fallback = name.replace(/[^\u0000-\u007F]/g, '') || 'file';
      res.setHeader('Content-Disposition', `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    }
    if (type === 'image/svg+xml') res.setHeader('Content-Security-Policy', SCRIPTLESS_CSP);
    if (req.query.allowOutsideWorkspace === 'true') res.setHeader('Referrer-Policy', 'no-referrer');
    await sendBytes(res, file, type);
  });

  // The icon a project already ships (favicon, app icon, logo), or 204 when it
  // has none. `directory` is required: this never falls back to the server cwd.
  route('get', '/api/fs/project-icon', { failure: 'Failed to read project icon', denied: 'Access to project icon denied' }, async (req, res) => {
    requirePath([req.query.directory].flat()[0], 'Directory is required');
    const project = await resolveProjectDirectory(req);
    if (!project.directory) throw refusal(404, project.error || 'Directory not found');
    const icon = await projectIcons.resolve(project.directory);
    if (!icon) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(204).send();
      return;
    }
    res.setHeader('Content-Security-Policy', SCRIPTLESS_CSP);
    await sendBytes(res, icon.path, icon.mime);
  });

  // A page to look at, by its project and its path in there. The project is in
  // the path, base64url, so the page's own relative links keep it. So is the
  // pass of a reader without a session cookie, which sign-in has checked.
  route('get', /^\/api\/fs\/serve\/([\w-]+)(?:\.[\w-]+)?\/(.+)$/, { failure: 'Failed to serve file', ...FILE_ERRORS }, async (req, res) => {
    if (req.query.allowOutsideWorkspace === 'true') {
      throw refusal(403, 'allowOutsideWorkspace is not permitted for this endpoint');
    }
    const directory = Buffer.from(req.params[0], 'base64url').toString();
    const target = path.resolve(directory, req.params[1]);
    // The page's own scripts can ask too, so not PiChamber's config, another worktree or an extra folder.
    if (!isPathInside(path.resolve(directory), target)) throw refusal(400, 'Path is outside of active workspace');
    const { file, stats } = await openFile({ query: { directory } }, target, 'raw', { extraFolders: false });
    if (stats.size > MAX_SERVE_BYTES) throw refusal(413, 'File too large to serve');
    await sendBytes(res, file, mimeTypeOf(file));
  });

  // Atomic: concurrent readers never see the empty file a direct write leaves
  // while it runs. Bytes are written exactly as received; line-ending
  // normalization stays in the editor serializer. `mode` carries the replaced
  // file's access mode, because rename creates a new inode.
  const replaceFile = async (file, content, mode) => {
    const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await fsPromises.writeFile(temporary, content, 'utf8');
      if (mode !== null) await fsPromises.chmod(temporary, mode).catch(() => {});
      await fsPromises.rename(temporary, file);
    } catch (error) {
      await fsPromises.unlink(temporary).catch(() => {});
      throw error;
    }
  };

  /** Compares and replaces the file at `writePath`; runs under its write lock. */
  const saveLocked = async (writePath, resolved, { content, expectedRevision, overwrite }) => {
    // A folder at this path has no content to compare, and is left to the
    // rename below, so the filesystem reports the real failure.
    const stats = await statIfPresent(writePath);
    const existing = stats?.isFile() ? await fsPromises.readFile(writePath, 'utf8').catch(() => null) : null;
    const currentRevision = stats ? fileRevision(existing, stats) : null;

    // Idempotent no-op: identical content never conflicts and never rewrites,
    // preserving mtime/mode and avoiding spurious 409s when two writers
    // converge on the same bytes.
    if (existing === content) return { success: true, path: resolved, revision: currentRevision, noop: true };

    if (!overwrite && expectedRevision !== undefined && expectedRevision !== currentRevision) {
      throw refusal(409, 'File has changed on disk', {
        reason: 'file-revision-conflict',
        path: resolved,
        exists: stats !== null,
        currentRevision,
      });
    }

    await fsPromises.mkdir(path.dirname(writePath), { recursive: true });
    await replaceFile(writePath, content, stats ? stats.mode & 0o777 : null);
    const saved = await fsPromises.stat(writePath)
      .catch(() => ({ size: Buffer.byteLength(content, 'utf8'), mtimeMs: Date.now() }));
    return { success: true, path: resolved, revision: fileRevision(content, saved) };
  };

  route('post', '/api/fs/write', { failure: 'Failed to write file', denied: 'Access denied' }, async (req) => {
    const target = requirePath(req.body?.path);
    const { content, overwrite } = req.body;
    if (typeof content !== 'string') throw refusal(400, 'Content is required');
    const expectedRevision = req.body.expectedRevision === 'missing' ? null : req.body.expectedRevision;
    if (expectedRevision === '' || !['undefined', 'string'].includes(typeof (expectedRevision ?? undefined))) {
      throw refusal(400, 'Invalid expectedRevision');
    }

    // Writers take turns per canonical path, so two saves with the same base
    // revision cannot interleave check+replace, also when they arrive through
    // different symlink spellings of the same file.
    const outsideGrant = req.body.allowOutsideWorkspace
      ? grantedPath(req.body.outsideFileGrant, 'write')
      : null;
    const place = outsideGrant
      ? { resolved: await fsPromises.realpath(path.resolve(normalizeDirectoryPath(target))), outsideGrant: true }
      : await resolveInWorkspace(req, target, { extraFolders: true });
    const { resolved } = place;
    if (outsideGrant && resolved !== outsideGrant) {
      throw refusal(400, 'Outside workspace file grant does not match requested path');
    }
    let lockKey = await canonicalPath(resolved);
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await withFileWriteLock(lockKey, async () => {
        const writePath = await fsPromises.realpath(resolved).catch((error) => {
          if (error?.code === 'ENOENT') return canonicalPath(resolved);
          throw error;
        });
        // The target may have been created or re-pointed before this turn
        // came. Take the lock other writers of that file use instead.
        if (writePath !== lockKey && attempt < 3) return { movedTo: writePath };
        const grantedWrite = place.outsideGrant && writePath === outsideGrant;
        if (!grantedWrite) {
          const accessPlace = place.outsideGrant
            ? await resolveInWorkspace(req, writePath, { extraFolders: true })
            : place;
          if (await requireAccess(accessPlace, writePath, 'Access denied') === 'read') {
            throw refusal(403, 'This file is in a read-only extra folder');
          }
        }
        return saveLocked(writePath, resolved, { content, expectedRevision, overwrite: overwrite === true });
      });
      if (!outcome.movedTo) return outcome;
      lockKey = outcome.movedTo;
    }
  });

  route('post', '/api/fs/delete', {
    failure: 'Failed to delete path',
    denied: 'Access denied',
    missing: { error: 'File or directory not found' },
  }, async (req) => {
    const { resolved } = await resolveForChange(req, requirePath(req.body?.path), { entry: true });
    await fsPromises.rm(resolved, { recursive: true, force: true });
    return { success: true, path: resolved };
  });

  route('post', '/api/fs/rename', {
    failure: 'Failed to rename path',
    denied: 'Access denied',
    missing: { error: 'Source path not found' },
  }, async (req) => {
    const oldPath = requirePath(req.body?.oldPath, 'oldPath is required');
    const newPath = requirePath(req.body?.newPath, 'newPath is required');
    const from = await resolveForChange(req, oldPath, { entry: true });
    const to = await resolveForChange(req, newPath, { entry: true });
    if (from.base !== to.base) throw refusal(400, 'Source and destination must share the same workspace root');
    const [source, taken] = await Promise.all([fsPromises.lstat(from.resolved), fsPromises.lstat(to.resolved).catch((error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    })]);
    // Where case does not count, a name that only changes its case finds itself.
    if (taken && (taken.ino !== source.ino || taken.dev !== source.dev)) {
      throw refusal(409, `${path.basename(to.resolved)} already exists`);
    }
    await fsPromises.rename(from.resolved, to.resolved);
    return { success: true, path: to.resolved };
  });

  const openInFileBrowser = (command, args) => new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore', detached: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  }).catch((cause) => {
    throw new Error('Failed to launch file browser', { cause });
  });

  const openInExplorer = (target, isDirectory) => new Promise((resolve, reject) => {
    const escapedPath = target.replace(/'/g, "''");
    const command = `Start-Process -FilePath explorer.exe -ArgumentList '${isDirectory ? '' : '/select,'}${escapedPath}'`;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true,
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Explorer launch failed with code ${code ?? 'unknown'}`));
    });
  });

  const HOST_PATH_ERRORS = { denied: 'Access to path denied', missing: { error: 'Path not found' } };

  route('post', '/api/fs/reveal', { failure: 'Failed to reveal path', ...HOST_PATH_ERRORS }, async (req) => {
    const target = path.resolve(requirePath(req.body?.path));
    const isDirectory = (await fsPromises.stat(target)).isDirectory();
    if (platform === 'darwin') await openInFileBrowser('open', isDirectory ? [target] : ['-R', target]);
    else if (platform === 'win32') await openInExplorer(target, isDirectory);
    else await openInFileBrowser('xdg-open', [isDirectory ? target : path.dirname(target)]);
    return { success: true, path: target };
  });

  route('post', '/api/fs/pick-directory', { failure: 'Failed to pick directory', ...HOST_PATH_ERRORS }, async (req) => {
    let defaultPath = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
    // macOS refuses to open its picker at a folder that does not exist, which
    // reads as the user cancelling, so it opens at its own default instead. The
    // other pickers cope, and under WSL the path may be one Linux can't stat.
    if (platform === 'darwin' && defaultPath && !(await linksToDirectory(defaultPath))) defaultPath = '';
    const picked = await pickDirectory({ platform, spawn, defaultPath });
    if (picked.status === 'cancelled') return { cancelled: true };
    if (picked.status === 'unavailable') throw refusal(501, 'Folder picker is not available on this host.');
    if (!picked.path?.trim()) throw refusal(500, picked.error || 'Failed to pick directory');
    const resolved = path.resolve(picked.path.trim());
    if (!(await fsPromises.stat(resolved)).isDirectory()) throw refusal(400, 'Selected path is not a directory');
    return { path: resolved };
  });

  const requireDirectory = async (target) => {
    if (!(await fsPromises.stat(target)).isDirectory()) {
      throw refusal(400, 'Specified path is not a directory', { reason: 'not-directory' });
    }
  };

  const linksToDirectory = (target) => fsPromises.stat(target).then((stats) => stats.isDirectory(), () => false);

  route('get', '/api/fs/list', {
    failure: 'Failed to list directory',
    denied: 'Access to directory denied',
    missing: { error: 'Directory not found', reason: 'not-found' },
  }, async (req) => {
    // Logical (requested) path stays in the caller's path space. Realpath is
    // only used to read directory contents — returning real paths for entries
    // breaks file-tree expansion when listing through a symlink, because the
    // UI rejects expanded paths that fall outside the workspace root.
    const { path: rawPath } = req.query;
    const isNamed = typeof rawPath === 'string' && rawPath.trim() !== '';
    const requestedPath = path.resolve(normalizeDirectoryPath(isNamed ? rawPath : os.homedir()));
    const realPath = await fsPromises.realpath(requestedPath);
    await requireDirectory(realPath);
    const dirents = await fsPromises.readdir(realPath, { withFileTypes: true });
    // A failed Git check shows every file here; search fails instead.
    const ignored = req.query.respectGitignore === 'true'
      ? await search.gitIgnoredNames(realPath, dirents.map((dirent) => dirent.name)).catch(() => new Set())
      : new Set();
    const entries = await Promise.all(dirents
      .filter((dirent) => !ignored.has(dirent.name))
      .map(async (dirent) => ({
        name: dirent.name,
        path: path.join(requestedPath, dirent.name),
        isDirectory: dirent.isDirectory()
          || (dirent.isSymbolicLink() && await linksToDirectory(path.join(realPath, dirent.name))),
        isFile: dirent.isFile(),
        isSymbolicLink: dirent.isSymbolicLink(),
      })));
    return { path: requestedPath, entries };
  });

  route('get', '/api/fs/find', { failure: 'Failed to search files', denied: 'Access to directory denied' }, async (req) => {
    const { directory, path: fallback, query, type, includeHidden, respectGitignore } = req.query;
    const requested = requirePath(typeof directory === 'string' ? directory : fallback, 'Directory path is required');
    const { base, resolved } = await resolveInWorkspace(req, requested);
    const realPath = await fsPromises.realpath(resolved);
    const realBase = await fsPromises.realpath(base).catch(() => base);
    if (!isPathInside(realBase, realPath)) throw refusal(403, 'Access to directory denied');
    await requireDirectory(realPath);

    const requestedLimit = Number(req.query.limit);
    const hits = await search.searchFilesystemFiles(realPath, {
      query: typeof query === 'string' ? query : '',
      limit: Number.isSafeInteger(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 500)) : 60,
      includeHidden: includeHidden === 'true',
      respectGitignore: respectGitignore !== 'false',
      type: type === 'directory' || type === 'file' ? type : undefined,
    });
    return {
      files: hits.map(({ name, relativePath, extension }) => ({
        name,
        path: path.join(resolved, relativePath).replace(/\\/g, '/'),
        relativePath: relativePath.replace(/\\/g, '/'),
        extension: extension || undefined,
      })),
    };
  });
};
