import { resolveGitBinary } from './binary.js';
import { execFileAsync, fsp, rawOrEmpty, runGitCommand, succeeds, trimmed } from './command.js';
import { createRepositoryGitContext, parseNumstat, resolveGitFileContext } from './repository.js';

const IMAGE_MAX_BYTES = 50 * 1024 * 1024;

const DIFF_SOURCES = new Set(['unstaged', 'staged', 'head']);

const EMPTY_TREE_BY_OBJECT_FORMAT = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
};

export function resolveDiffSource({ source, staged = false } = {}) {
  if (source === undefined || source === null || source === '') {
    return staged ? 'staged' : 'unstaged';
  }
  if (!DIFF_SOURCES.has(source)) {
    throw new Error(`Invalid diff source: ${source}`);
  }
  return source;
}

const resolveHeadDiffBase = async (git) => {
  if (await rawOrEmpty(git, ['rev-parse', '--verify', '--quiet', 'HEAD'])) return 'HEAD';
  const objectFormat = await rawOrEmpty(git, ['rev-parse', '--show-object-format']);
  return EMPTY_TREE_BY_OBJECT_FORMAT[objectFormat] ?? EMPTY_TREE_BY_OBJECT_FORMAT.sha1;
};

const diffArgs = (contextLines) => [
  'diff',
  '--no-color',
  ...(typeof contextLines === 'number' && !Number.isNaN(contextLines) ? [`-U${Math.max(0, contextLines)}`] : []),
];

export async function getDiff(directory, { path: filePath, staged = false, source, contextLines = 3 } = {}) {
  const diffSource = resolveDiffSource({ source, staged });
  const context = await createRepositoryGitContext(directory);
  const { git, repoRoot } = context;
  const file = filePath ? await resolveGitFileContext(context, filePath) : null;

  const diff = await git.raw([
    ...diffArgs(contextLines),
    ...(diffSource === 'staged' ? ['--cached'] : []),
    ...(diffSource === 'head' ? [await resolveHeadDiffBase(git)] : []),
    ...(file ? ['--', file.repoPath] : []),
  ]);
  if (diff.trim() || diffSource === 'staged' || !file) return diff;
  if (await succeeds(git, ['ls-files', '--error-unmatch', '--', file.repoPath])) return diff;

  if (file.isSymbolicLink) {
    return [
      `diff --git a/${file.repoPath} b/${file.repoPath}`,
      'new file mode 120000',
      '--- /dev/null',
      `+++ b/${file.repoPath}`,
      '@@ -0,0 +1 @@',
      `+${await fsp.readlink(file.absolutePath)}`,
      '\\ No newline at end of file',
      '',
    ].join('\n');
  }

  // Not simple-git: it rejects any non-zero exit that wrote to stderr (such
  // as a CRLF warning) and drops the exit code. `--no-index` exits 1 when
  // the files differ, which is always the case here, so read the exit code
  // and stdout directly. Anything above 1 is a real failure.
  const noIndex = await runGitCommand(repoRoot, [...diffArgs(contextLines), '--no-index', '--', '/dev/null', file.repoPath]);
  if (noIndex.exitCode === 0 || noIndex.exitCode === 1) return noIndex.stdout;
  throw new Error(noIndex.message || 'git diff --no-index failed');
}

const resolveRangeDiffBase = async (git, base) => {
  // Prefer remote-tracking base ref so merged commits don't reappear
  // when local base branch is stale (common when user stays on feature branch).
  if (await rawOrEmpty(git, ['rev-parse', '--verify', `refs/remotes/origin/${base}`])) return `origin/${base}`;

  // Not every repository has an `origin`. When the base names a branch that
  // exists only on another remote, a bare name does not resolve — git looks in
  // refs/heads, not across remotes — and the diff fails with "ambiguous
  // argument". Fall back to whichever remote actually carries it.
  if (/[*?[\]^~:\\]/.test(base) || await rawOrEmpty(git, ['rev-parse', '--verify', `refs/heads/${base}`])) return base;
  return await rawOrEmpty(git, ['for-each-ref', '--count=1', '--format=%(refname:short)', `refs/remotes/*/${base}`]) || base;
};

export async function getRangeDiff(directory, { base, head, path: filePath, contextLines = 3 } = {}) {
  const context = await createRepositoryGitContext(directory);
  const baseRef = trimmed(base);
  const headRef = trimmed(head);
  if (!baseRef || !headRef) {
    throw new Error('base and head are required');
  }

  return context.git.raw([
    ...diffArgs(contextLines),
    `${await resolveRangeDiffBase(context.git, baseRef)}...${headRef}`,
    ...(filePath ? ['--', (await resolveGitFileContext(context, filePath)).repoPath] : []),
  ]);
}

const IMAGE_MIME_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

const BINARY_SNIFF_BYTES = 8192;

const looksBinaryBySniff = async (absolutePath) => {
  const handle = await fsp.open(absolutePath, 'r').catch(() => null);
  if (!handle) return false;
  try {
    const buffer = Buffer.alloc(BINARY_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, BINARY_SNIFF_BYTES, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
};

const isBinaryDiff = async (repoRoot, repoPath, staged) => {
  const numstat = async (...args) => {
    const [entry] = parseNumstat((await runGitCommand(repoRoot, ['diff', '--numstat', '-z', ...args])).stdout);
    return entry;
  };
  const entry = staged
    ? await numstat('--cached', '--', repoPath)
    // An untracked file has no entry of its own, so it is compared with nothing.
    : await numstat('--', repoPath) ?? await numstat('--no-index', '--', '/dev/null', repoPath);
  return entry?.isBinary ?? false;
};

export async function getFileDiff(directory, { path: filePath, staged = false } = {}) {
  const context = await createRepositoryGitContext(directory);
  const { repoRoot, git } = context;
  const { absolutePath, repoPath, isSymbolicLink } = await resolveGitFileContext(context, filePath);
  const mimeType = IMAGE_MIME_TYPES[filePath.split('.').pop()?.toLowerCase()];

  if (!mimeType && !isSymbolicLink) {
    if (await looksBinaryBySniff(absolutePath) || await isBinaryDiff(repoRoot, repoPath, staged)) {
      return { original: '', modified: '', path: filePath, isBinary: true };
    }
  }

  const toText = (content) => {
    if (!mimeType) return content.toString('utf8').replace(/\r\n/g, '\n');
    return content.length ? `data:${mimeType};base64,${content.toString('base64')}` : '';
  };
  const readCommitted = async (revision) => {
    const args = ['show', `${revision}:${repoPath}`];
    if (!mimeType) return toText(await git.show(args.slice(1)));
    const { stdout } = await execFileAsync(resolveGitBinary(), args, {
      cwd: repoRoot,
      encoding: 'buffer',
      windowsHide: true,
      maxBuffer: IMAGE_MAX_BYTES,
    });
    return toText(stdout);
  };
  const readWorkingFile = async () => {
    try {
      if (isSymbolicLink) return await fsp.readlink(absolutePath);
      return (await fsp.stat(absolutePath)).isFile() ? toText(await fsp.readFile(absolutePath)) : '';
    } catch (error) {
      if (error?.code === 'ENOENT') return '';
      throw error;
    }
  };

  return {
    original: await readCommitted('HEAD').catch(() => ''),
    modified: await (staged ? readCommitted('') : readWorkingFile()),
    path: filePath,
    isBinary: false,
  };
}
