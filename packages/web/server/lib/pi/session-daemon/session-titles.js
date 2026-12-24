// Session titles: the one a first prompt gives, the one the small model
// writes, and the one the user types.
import { readFile } from 'node:fs/promises';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';

import { cutText, parseTitleSettingsPayload, resolveTitleModel, titleConversation } from '../title-generation.js';
import { redactAttachmentPaths, textFromContent } from './attachments.js';
import { invalidArgument, isId, SessionDaemonProtocolError } from './ipc-protocol.js';
import { deriveSessionTitle } from './session-catalog.js';
import { modelRefOf } from './session-transcript.js';

/**
 * The name the web client gives a new session, from the prompt it is about to
 * send: `packages/ui/src/lib/chat/deriveSessionTitle.ts`. Lists use the
 * daemon's own `deriveSessionTitle`, which reads some prompts differently.
 */
const clientTitleOf = (prompt) => {
  const line = prompt
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]+`/g, ' ')
    .replace(/\[attachment:[^\]]+\]/g, ' ')
    .replace(/(^|\s)@[\w.-]+/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .split('\n')
    .map((candidate) => candidate.trim())
    .find(Boolean) ?? '';
  const title = line.replace(/\s+/g, ' ');
  return title.length > 50 ? `${cutText(title, 50).trimEnd()}…` : title;
};

const isUserMessage = ({ type, message }) => type === 'message' && message?.role === 'user';
/** The text of the first prompt in these transcript entries, or an empty string. */
const firstPrompt = (entries) => textFromContent(entries.find(isUserMessage)?.message.content) || '';

/**
 * Whether the one name a session ever had is what a client took from its
 * first prompt. This is how a placeholder is known after the daemon that
 * noted it is gone; a name a person typed differs or came later.
 */
const hasPlaceholderName = (sessionManager) => {
  const entries = sessionManager.getEntries();
  const [name, ...later] = entries.filter(({ type }) => type === 'session_info');
  return Boolean(name?.name) && later.length === 0
    && entries.indexOf(name) < entries.findIndex(isUserMessage)
    && name.name === clientTitleOf(firstPrompt(entries));
};

/**
 * `generate({ directory, conversation, currentTitle, model, sessionModels })`
 * asks the small model, `readUnpushedSettings()` stands in until the server has sent the
 * title settings, and `isStopping()` tells when another daemon may own the
 * sessions by the time a title arrives.
 */
export const createSessionTitles = ({
  directories,
  residency,
  findStored,
  publish,
  generate,
  renameStored,
  readUnpushedSettings = async () => null,
  isStopping,
}) => {
  let configured = null;
  const readSettings = async () => configured ?? await readUnpushedSettings() ?? { autoGenerateTitles: false, model: null };
  // The name a client stored with a new session, which it derived from the
  // prompt it was about to send. While the session still has it, nobody has
  // named the session yet. An earlier daemon's are read from the transcript.
  const placeholders = new Map();
  /** How many titles are being written per session; clients hear the first start and the last end. */
  const runs = new Map();
  // A session gets one automatic title per daemon. When that fails the derived
  // title stays, and the user can ask again.
  const automatic = new Set();

  const publishTitle = (sessionId, title, directory) => publish('session.updated', { title: redactAttachmentPaths(title) }, sessionId, directory);
  /** A name somebody chose, or an empty string. */
  const chosenName = (sessionId, sessionManager) => {
    const name = sessionManager.getSessionName();
    return !name || name === placeholders.get(sessionId) || hasPlaceholderName(sessionManager) ? '' : name;
  };

  /** Save a name like a rename: Pi announces it for a session in memory, and this does for a stored one. */
  const save = async (sessionId, directory, title) => {
    const runtime = residency.find(sessionId);
    if (runtime) {
      runtime.session.setSessionName(title);
      return;
    }
    const stored = await findStored(sessionId, directory);
    renameStored({ sessionFile: stored.path, title, cwd: stored.directory });
    publishTitle(sessionId, title, stored.directory);
  };

  /** What a title is written from: the conversation, the chosen name, and the session's model. */
  const readSource = async (sessionId, directory) => {
    const resident = residency.find(sessionId)?.session;
    if (resident) {
      return {
        conversation: titleConversation({ messages: resident.messages }),
        currentTitle: chosenName(sessionId, resident.sessionManager),
        sessionModel: modelRefOf(resident.model),
        sessionModels: resident.modelRuntime,
      };
    }
    const stored = await findStored(sessionId, directory, { readOnly: true });
    const manager = SessionManager.inMemory(stored.directory, undefined, parseSessionEntries(await readFile(stored.path, 'utf8')));
    // The current branch: an abandoned one is not what the session is about.
    const entries = manager.getBranch();
    const models = entries.filter(({ type, message }) => type === 'message' && message?.role === 'assistant')
      .map(({ message }) => modelRefOf({ provider: message.provider, id: message.model }));
    return {
      conversation: titleConversation({ entries }),
      currentTitle: chosenName(sessionId, manager),
      sessionModel: models.findLast(Boolean) ?? null,
    };
  };

  /** Write a title. Nothing is saved when the model fails, or when `isWanted()` says no by then. */
  const write = async ({ sessionId, directory, settings, sessionModel, isWanted, ...source }) => {
    const model = resolveTitleModel({ settings, sessionModel });
    if (!model) throw new SessionDaemonProtocolError('SMALL_MODEL_UNCONFIGURED', 'There is no model to write the title with.');
    const running = runs.get(sessionId) ?? 0;
    runs.set(sessionId, running + 1);
    if (running === 0) publish('session.title', { generating: true }, sessionId, directory);
    try {
      const title = await generate({ directory, model, ...source });
      if (isWanted && !await isWanted()) return null;
      if (isStopping()) throw new SessionDaemonProtocolError('DAEMON_STOPPING', 'The Pi session daemon is stopping.');
      await save(sessionId, directory, title);
      return title;
    } finally {
      const left = runs.get(sessionId) - 1;
      if (left > 0) {
        runs.set(sessionId, left);
      } else {
        runs.delete(sessionId);
        publish('session.title', { generating: false }, sessionId, directory);
      }
    }
  };

  const writeAutomatic = async ({ sessionId, directory, conversation, ...models }) => {
    const settings = await readSettings();
    if (!settings.autoGenerateTitles) return;
    // Asked again when the title is there: a name the user gave meanwhile wins.
    const isUnnamed = async () => !(await readSource(sessionId, directory)).currentTitle;
    if (!await isUnnamed() || automatic.has(sessionId)) return;
    automatic.add(sessionId);
    await write({ sessionId, directory, settings, ...models, conversation, isWanted: isUnnamed });
  };

  return {
    publishTitle,
    /** Remember the name a client created the session with. */
    notePlaceholder: (sessionId, title) => { placeholders.set(sessionId, title); },
    /** The session has this name now. Once it had another one, the placeholder is a name like any other. */
    noteName(sessionId, name) {
      if (name && name !== placeholders.get(sessionId)) placeholders.delete(sessionId);
    },
    forget(sessionId) {
      placeholders.delete(sessionId);
      automatic.delete(sessionId);
    },

    /**
     * Title an unnamed session from its first prompt, which is the one just
     * sent unless the session has a history. The derived title is only
     * announced, since lists derive it too; the small model's, when that is
     * turned on, is saved and never holds up the prompt.
     */
    titleFromPrompt({ session, cwd: directory }, prompt) {
      const { sessionId, sessionManager } = session;
      const entries = sessionManager.getBranch();
      const derived = sessionManager.getSessionName() ? '' : deriveSessionTitle(redactAttachmentPaths(firstPrompt(entries) || prompt));
      if (derived) publishTitle(sessionId, derived, directory);
      // A slash command is no conversation, unless it reaches the model as text.
      if (chosenName(sessionId, sessionManager) || prompt.startsWith('/')) return;
      const history = titleConversation({ entries });
      const conversation = history.some(({ role }) => role === 'user') ? history : [{ role: 'user', text: prompt }];
      void writeAutomatic({ sessionId, directory, conversation, sessionModel: modelRefOf(session.model), sessionModels: session.modelRuntime }).catch((error) => {
        console.warn('[pi] session title generation failed', error?.code ?? 'UNKNOWN');
      });
    },

    // The commands.
    configure(payload) {
      const settings = parseTitleSettingsPayload(payload);
      if (!settings) throw invalidArgument('The title settings are invalid.');
      configured = settings;
      return {};
    },
    async rename({ sessionId, title, directory }) {
      if (!isId(sessionId) || typeof title !== 'string' || title.trim().length === 0 || title.length > 256) {
        throw invalidArgument('The requested session title is invalid.');
      }
      await save(sessionId, await directories.resolveDirectory(directory), title.trim());
    },
    /** Write another title at the user's request, which replaces even a name they chose. */
    async regenerate({ sessionId, directory: requestedDirectory }) {
      if (!isId(sessionId)) throw invalidArgument('The requested session is invalid.');
      const directory = await directories.resolveDirectory(requestedDirectory);
      const source = await readSource(sessionId, directory);
      if (!source.conversation.some(({ role }) => role === 'user')) {
        throw new SessionDaemonProtocolError('INVALID_SESSION', 'The session has no user prompt to title.');
      }
      return { title: await write({ sessionId, directory, settings: await readSettings(), ...source }) };
    },
  };
};
