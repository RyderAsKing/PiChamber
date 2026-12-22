// Which Pi sessions exist: finding one in Pi's session store, and listing a
// folder's, stored and in memory together.
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { redactAttachmentPaths, textFromContent } from './attachments.js';
import { SessionDaemonProtocolError } from './ipc-protocol.js';
import {
  findPiSessionJsonlById,
  listPiSessionJsonlDirectory,
  readPiSessionJsonlHeader,
  validatePiSessionJsonlFile,
} from './session-jsonl.js';
import { validateDirectory } from './session-directories.js';

const MAX_DERIVED_TITLE_LENGTH = 50;

/** The title of a session without a name: the first line of its first prompt. */
export const deriveSessionTitle = (text) => {
  const line = (text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]+`/g, ' ')
    .replace(/\[(?:attachment|file|image|audio|video):[^\]]*\]/gi, ' ')
    .replace(/@\S+/g, ' ')
    .replace(/^[#>\s*\-+]+/gm, '')
    .split(/\r?\n/)
    .find((candidate) => candidate.trim().length > 0) ?? '';
  const title = line.replace(/\s+/g, ' ').trim();
  return title.length > MAX_DERIVED_TITLE_LENGTH ? `${title.slice(0, MAX_DERIVED_TITLE_LENGTH).trim()}…` : title;
};

const notFound = () => new SessionDaemonProtocolError('INVALID_SESSION', 'The Pi session does not exist.');

/**
 * `residency` holds the sessions in memory (session-residency.js),
 * `listStored({ cwd, agentDir })` reads a folder's stored ones, and
 * `getSequence()` is the event stream's position.
 */
export const createSessionCatalog = ({
  agentDir,
  directories,
  residency,
  activity,
  pendingInput,
  getSequence,
  listStored = listPiSessionJsonlDirectory,
}) => {
  /** A folder's stored session. */
  const findIn = async (sessionId, directory) => (await listStored({ cwd: directory, agentDir })).find(({ id }) => id === sessionId)?.path;

  /** Every stored file whose header names this session, wherever it is and whatever it is called. */
  async function* filesWithHeader(sessionId) {
    const root = join(agentDir, 'sessions');
    for (const folder of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!folder.isDirectory()) continue;
      for (const name of await readdir(join(root, folder.name)).catch(() => [])) {
        if (!name.endsWith('.jsonl')) continue;
        const path = join(root, folder.name, name);
        const header = await readPiSessionJsonlHeader(path).catch(() => undefined);
        if (header?.id === sessionId && header.cwd) yield { path, cwd: header.cwd };
      }
    }
  }

  /** Where the session may be, the cheapest and most certain places first. */
  async function* candidates(sessionId, requested) {
    const inFolder = async (directory) => {
      const path = await findIn(sessionId, directory).catch(() => undefined);
      return path ? [{ path, directory }] : [];
    };
    if (requested) yield* await inFolder(requested);
    // Pi puts the id in the file name, which is enough for a link without a folder.
    const named = await findPiSessionJsonlById({ sessionId, agentDir }).catch(() => undefined);
    if (named?.cwd) yield named;
    for (const directory of new Set([directories.active, ...directories.known])) {
      if (directory !== requested) yield* await inFolder(directory);
    }
    yield* filesWithHeader(sessionId);
  }

  /**
   * Find a stored session's `{ path, directory }`. `forDeletion` also accepts
   * one whose folder is gone, or whose transcript is damaged behind its
   * header. `readOnly` neither records nor trusts the folder.
   */
  const find = async (sessionId, requestedDirectory, { forDeletion = false, readOnly = false } = {}) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw notFound();
    const resolveFolder = forDeletion ? directories.resolveStoreDirectory : readOnly ? validateDirectory : directories.resolveDirectory;
    const requested = requestedDirectory ? await resolveFolder(requestedDirectory).catch(() => undefined) : undefined;

    // A transcript that exists but cannot be read is reported as that: clients
    // take INVALID_SESSION for a deleted session.
    let failure;
    const checked = new Set();
    for await (const { path, directory, cwd } of candidates(sessionId, requested)) {
      if (checked.has(path)) continue;
      checked.add(path);
      try {
        if (!forDeletion) await validatePiSessionJsonlFile(path);
        else if ((await readPiSessionJsonlHeader(path)).id !== sessionId) continue;
      } catch (error) {
        if (existsSync(path)) failure ??= error;
        continue;
      }
      const found = directory ?? await resolveFolder(cwd).catch(() => undefined);
      if (found) return { path, directory: found };
    }
    if (!failure) throw notFound();
    throw new SessionDaemonProtocolError(
      failure.code === 'SESSION_JSONL_UNREADABLE' ? failure.code : 'MALFORMED_SESSION_JSONL',
      'The Pi session transcript could not be read.',
    );
  };

  /** What a session in memory adds to its row, or a row of its own while Pi has not written it. */
  const describeResident = (session) => {
    const { sessionId } = session;
    const live = activity.describe(sessionId, session);
    // Its name includes renames, and a cleared name, that are not in the file yet.
    return {
      live: { ...live, ...(live.lifecycle === 'idle' ? { runStartedAt: undefined } : {}), sequence: getSequence() },
      name: session.sessionManager.getSessionName(),
    };
  };
  const unwrittenRow = (session) => ({
    id: session.sessionId,
    firstMessage: textFromContent(session.messages?.find(({ role }) => role === 'user')?.content),
    messageCount: session.messages?.length ?? 0,
    created: new Date(),
    modified: new Date(),
  });
  // A session Pi started only to answer for its folder is no conversation. It
  // may hold what extensions add at `session_start`, but no other message.
  const isEmptyImplicit = (session) => residency.isImplicit(session)
    && !session.sessionManager.getSessionName()
    && !session.messages?.some(({ role }) => role !== 'custom');

  const listFolder = async (directory) => {
    const stored = await listStored({ cwd: directory, agentDir });
    const idByPath = new Map(stored.map(({ path, id }) => [path, id]));
    const readable = stored.filter(({ corrupted }) => !corrupted);
    const storedIds = new Set(readable.map(({ id }) => id));
    // Sampled at once, with the stream's position, so clients can order the
    // rows against live events.
    const sequence = getSequence();
    const residents = residency.listIn(directory).map(({ session }) => session);
    const liveById = new Map(residents.map((session) => [session.sessionId, describeResident(session)]));
    const unwritten = residents.filter((session) => !storedIds.has(session.sessionId)
      && !residency.drafts.has(session.sessionId) && !isEmptyImplicit(session));

    return [...unwritten.map(unwrittenRow), ...readable].map(({ id, created, modified, messageCount, firstMessage, parentSessionPath, ...row }) => {
      const preview = redactAttachmentPaths(firstMessage);
      const resident = liveById.get(id);
      const name = (resident ? resident.name : row.name)?.trim();
      const title = name ? redactAttachmentPaths(name) : deriveSessionTitle(preview);
      const updatedAt = modified.getTime();
      return {
        session: {
          id,
          directory,
          ...(title ? { title } : {}),
          ...(parentSessionPath ? { parentId: idByPath.get(parentSessionPath) } : {}),
          createdAt: created.getTime(),
          updatedAt,
          messageCount,
        },
        ...(preview ? { preview } : {}),
        updatedAt,
        live: resident?.live,
        inputState: { pending: pendingInput.summaryFor(id), sequence },
      };
    });
  };

  const listings = new Map();
  return {
    find,
    /** The rows of a folder's sessions. Concurrent requests for one folder share the read. */
    async list(requestedDirectory) {
      const directory = await directories.resolveStoreDirectory(requestedDirectory);
      if (!listings.has(directory)) listings.set(directory, listFolder(directory).finally(() => listings.delete(directory)));
      return listings.get(directory);
    },
  };
};
