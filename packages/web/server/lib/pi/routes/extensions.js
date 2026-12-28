import { parseExtensionCommandName } from '../extension-commands.js';
import {
  isValidCustomInputItems, isValidNpmPackageName, MAX_EXTENSION_CHOICE_ID_CHARS, MAX_EXTENSION_CHOICE_NOTE_CHARS,
} from '../extension-protocol.js';
import {
  codedError, flag, isOptional, isRecord, nonEmptyString, number, pick, requireInput, string, stringUpTo,
} from '../public-fields.js';
import {
  extensionConfigId, extensionConfigOverride, hexColor, projectExtensionConfig, projectExtensionList, projectExtensionPalette,
} from '../public-projections.js';
import { bodyOf, isOptionalUpTo, queryDirectory } from './http.js';

/** `{ background, foreground, palette[16] }` of `#rrggbb` colours. */
const readTerminalColors = (value) => {
  const { background, foreground, palette } = isRecord(value) ? value : {};
  requireInput(hexColor(background) && hexColor(foreground)
    && Array.isArray(palette) && palette.length === 16 && palette.every(hexColor));
  return { background, foreground, palette };
};

// npm install / update can take minutes.
const PACKAGE_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

/** The folder an extension-config request names, if any. */
const readConfigDirectory = (value) => {
  requireInput(isOptionalUpTo(4096, value));
  return value || undefined;
};

const readExtensionConfigId = (req) => {
  requireInput(extensionConfigId(req.params.id));
  return req.params.id;
};

const readExtensionConfigChange = (req) => {
  const id = readExtensionConfigId(req);
  const { scope, enabled, state } = bodyOf(req);
  const directory = readConfigDirectory(req.body?.directory);
  const hasOnly = (...allowed) => Object.keys(req.body).every((key) => allowed.includes(key));
  requireInput(scope === 'global' || (scope === 'project' && directory));
  // A project change is the override itself, or on/off for the daemon to turn into one.
  if (scope === 'project' && extensionConfigOverride(state) && hasOnly('scope', 'state', 'directory')) return { id, scope, state, directory };
  requireInput(typeof enabled === 'boolean' && hasOnly('scope', 'enabled', 'directory'));
  return { id, scope, enabled, directory };
};

/** The session an extension click belongs to, and the browser that made it. */
const readExtensionClick = ({ sessionId, clientId, directory }) => {
  requireInput(stringUpTo(256)(sessionId) && isOptionalUpTo(128, clientId));
  return { sessionId, clientId: clientId || undefined, directory: readConfigDirectory(directory) };
};

// `ctx.ui.custom()` surfaces: keys, the sender's viewport, Close, picking a
// panel in a tab stack, Show and Hide for an overlay its own `visible()`
// rule keeps off the screen, and a full-frame refresh after a missed patch.
const readCustomSurfaceAction = (action, body) => {
  requireInput(['input', 'viewport', 'close', 'focus', 'reveal', 'refresh'].includes(action) && isRecord(body));
  const { viewport } = body;
  const payload = {
    ...pick(body, { surfaceId: stringUpTo(128), clientId: stringUpTo(128), claim: flag }),
    viewport: Number.isFinite(viewport?.columns) && Number.isFinite(viewport.rows)
      ? pick(viewport, { columns: number, rows: number, screenColumns: number })
      : undefined,
  };
  requireInput(payload.surfaceId || action === 'viewport' || action === 'refresh');
  if (action === 'input') {
    requireInput(isValidCustomInputItems(body.items));
    payload.items = body.items;
  }
  if (action === 'reveal') {
    requireInput(typeof body.revealed === 'boolean');
    payload.revealed = body.revealed;
  }
  return payload;
};

/** What extensions declare, how they are set up, and what the user answers them. */
export const registerExtensionRoutes = (route, { daemonPool, sandboxManager, routing, offlineMode = false }) => {
  const { mainDaemon, daemonFor, routeDirectoryFor, daemonForClientDirectory, sessionDaemonDirectory, sessionDaemon, requestSession } = routing;

  route('get', '/extensions', async (req) => {
    requireInput(isOptional('string', req.query.directory));
    const directory = queryDirectory(req);
    return projectExtensionList(await (await daemonForClientDirectory(directory)).request('extensions.list', { directory }));
  });

  // Extension config (`pi config`, `pi list`, `pi remove`). Toggles and
  // removal change what code runs on this server; the daemon re-resolves
  // every id and enforces trust (session-daemon/extension-config.js).
  // Like resources, a project's own view and choices go to the daemon that
  // runs the project, so a sandboxed project is read by its sandbox daemon
  // and the main daemon never resolves it. Global choices and package removal
  // write Pi's agent folder, which a sandbox cannot write, so they stay with
  // the main daemon.
  route('get', '/extensions/config', async (req) => {
    const directory = readConfigDirectory(req.query.directory);
    const daemon = directory ? await daemonForClientDirectory(directory) : mainDaemon();
    return projectExtensionConfig(await daemon.request('extensions.config.list', { directory }));
  });

  route('put', '/extensions/config/:id', async (req) => {
    const change = readExtensionConfigChange(req);
    const daemon = change.scope === 'project' ? await daemonForClientDirectory(change.directory) : mainDaemon();
    return projectExtensionConfig(await daemon.request('extensions.config.set', change));
  });

  // `pi install npm:<name>`: a bare npm name only, in user or project scope.
  route('post', '/extensions/packages', async (req) => {
    const { name, scope, ...rest } = bodyOf(req);
    const directory = readConfigDirectory(rest.directory);
    requireInput(isValidNpmPackageName(name) && (scope === 'user' || (scope === 'project' && directory))
      && Object.keys(rest).every((key) => key === 'directory'));
    if (offlineMode) throw codedError('OFFLINE_MODE');
    const result = await mainDaemon()
      .request('extensions.packages.install', { name, scope, directory }, { timeoutMs: PACKAGE_INSTALL_TIMEOUT_MS });
    return { ...projectExtensionConfig(result), installedId: extensionConfigId(result.installedId) };
  });

  const changePackage = async (req, command, options, extra) => {
    const payload = { id: readExtensionConfigId(req), directory: readConfigDirectory(req.query.directory), ...extra };
    return projectExtensionConfig(await mainDaemon().request(command, payload, options));
  };
  // `pi update <source>` for one configured npm or git package.
  route('post', '/extensions/packages/:id/update', (req) => (
    changePackage(req, 'extensions.packages.update', { timeoutMs: PACKAGE_INSTALL_TIMEOUT_MS }, offlineMode ? { offline: true } : undefined)
  ));
  route('delete', '/extensions/packages/:id', (req) => changePackage(req, 'extensions.packages.remove'));

  // Pi's colours for extension surfaces drawn with the given terminal
  // colours (session-daemon/extension-palette.js).
  route('post', '/extensions/palette', async (req) => {
    const terminal = readTerminalColors(req.body?.terminal);
    return projectExtensionPalette(await mainDaemon().request('extensions.palette', { terminal }));
  });

  route('post', '/extensions/respond', async (req) => {
    const { requestId, sessionId, directory, cancelled, confirmed, value, note, values } = bodyOf(req);
    requireInput(nonEmptyString(requestId) && isOptional('string', directory) && isOptionalUpTo(256, sessionId)
      // A `choose` answer: the choice id travels as `value`, with an optional note.
      && (note === undefined || (string(note)?.length <= MAX_EXTENSION_CHOICE_NOTE_CHARS && string(value)?.length <= MAX_EXTENSION_CHOICE_ID_CHARS))
      && (values === undefined || (isRecord(values) && Object.entries(values)
        .every(([key, entry]) => key.length > 0 && key.length <= 128 && string(entry)?.length <= 8_000))));
    const answer = {
      requestId,
      // The daemon finds the dialog by its request id, and it checks any
      // folder it is given before it settles one: a session's folder that
      // is gone, or outside the sandbox that holds the dialog, would fail
      // every retry. With a session id the folder only routes the answer.
      directory: sessionId ? undefined : nonEmptyString(directory),
      cancelled: flag(cancelled),
      confirmed: flag(confirmed),
      value: string(value),
      note,
      values,
    };
    // The dialog lives in the daemon that runs its session. With the
    // session's id the answer is routed like any session operation, by the
    // transcript's folder while a project is sandboxed. Without it, a
    // client that names no folder would always reach the main daemon, and
    // a question from a sandboxed session would never be answered.
    const answerIn = async () => {
      // A session still finishing its turn in a daemon it is leaving runs
      // only there, so only there can its dialog be. It is asked alone and
      // before any folder is worked out: a failing transcript lookup cannot
      // strand the answer, and a sandbox that cannot start is never asked.
      const draining = sessionId ? sandboxManager?.drainingSession(sessionId) : undefined;
      if (draining) return draining.runtime.request('extensions.respond', answer);
      const route = sessionId
        ? await sessionDaemonDirectory(sessionId, nonEmptyString(directory))
        : await routeDirectoryFor(directory);
      // Daemons that drain this folder are asked first: its new owner may be
      // a sandbox that is not running (or cannot start). Request ids are
      // unique, so asking each in turn cannot answer the wrong dialog.
      for (const { runtime } of route ? daemonPool.drainingFor(route) : []) {
        const result = await runtime.request('extensions.respond', answer).catch(() => null);
        if (result?.resolved === true) return result;
      }
      return daemonFor(route).request('extensions.respond', answer);
    };
    if ((await answerIn())?.resolved !== true) throw codedError('EXTENSION_DIALOG_NOT_PENDING');
  });

  // A click on a composer control an extension declared. The daemon picks the
  // command from its own copy of the control; the browser only names the
  // control and the value it wants. Routed like any session operation: by the
  // transcript's folder, or for a draft (nothing on disk yet) by the folder
  // the client names. A control runs a command, so a session waiting to switch
  // daemons refuses it until it has moved.
  route('post', '/extensions/control', async (req, res) => {
    const { id, value } = bodyOf(req);
    const { sessionId, clientId, directory } = readExtensionClick(bodyOf(req));
    requireInput(stringUpTo(64)(id) && (typeof value === 'boolean' || isOptionalUpTo(64, value)));
    const { runtime } = await sessionDaemon(res, sessionId, 'extensions.control', directory);
    const result = await runtime.request('extensions.control', { sessionId, id, value, clientId });
    return { ran: result?.ran === true };
  });

  // A click on a card action: the extension's own command,
  // which the daemon runs only when the session's extensions register it
  // (`COMMAND_UNAVAILABLE`, 409, otherwise). Same name rule as composer
  // controls (extension-commands.js).
  route('post', '/extensions/command', async (req, res) => {
    const { command, args } = bodyOf(req);
    const click = readExtensionClick(bodyOf(req));
    requireInput(parseExtensionCommandName(command) && isOptionalUpTo(4096, args));
    const { runtime } = await sessionDaemon(res, click.sessionId, 'extensions.command', click.directory);
    const result = await runtime.request('extensions.command', { ...click, command, args });
    return { ran: result?.ran === true };
  });

  route('post', '/sessions/:sessionId/extensions/custom/:action', async (req, res) => {
    const { action } = req.params;
    const result = await requestSession(req, res, `extensions.custom.${action}`, readCustomSurfaceAction(action, req.body));
    // The browser drops a surface that already closed without retrying.
    const isOpen = ['accepted', 'closed', 'focused', 'refreshed'].some((outcome) => result?.[outcome] === true);
    if (!isOpen) throw codedError('EXTENSION_SURFACE_NOT_OPEN');
  });
};
