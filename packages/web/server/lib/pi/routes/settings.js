import { boolean, codedError, nonEmptyString, pickAll, requireInput, requireShape, string } from '../public-fields.js';
import { projectPiSettings } from '../public-projections.js';
import { failWith, warn } from './http.js';

const SMALL_MODEL_NAME_PROMPT = [
  'Create a short task name for a Git worktree and branch.',
  'Return only lowercase ASCII words separated by hyphens.',
  'Use at most 48 characters. Do not include quotes, punctuation, a prefix, or explanation.',
  '',
].join('\n');

/** PiChamber's and Pi's settings, the themes, the folder list, and the daemon's health. */
export const registerSettingsRoutes = (route, {
  mainDaemon, piConfigChanged, sandboxManager, trustAsk, settingsStore, uiSettingsStore, listCustomThemes, smallModelGenerator, onPiChamberSettingsChanged,
}) => {
  route('get', '/ui-settings', () => uiSettingsStore.read(), failWith(500, 'UI settings are unreadable'));

  route('put', '/ui-settings', async (req) => {
    const saved = await uiSettingsStore.write(req.body);
    // A removed sandboxed project releases its daemon.
    await sandboxManager?.reconcile().catch(warn('[pi-sandbox] reconcile failed'));
    return saved;
  }, failWith(400, 'Invalid UI settings'));

  route('get', '/themes', async () => ({ themes: await listCustomThemes() }), failWith(500, 'Custom themes are unavailable'));

  route('get', '/runtime', async (_req, res) => {
    const unavailable = (health) => {
      res.status(503);
      return {
        protocolVersion: health?.protocolVersion ?? 1,
        state: 'unavailable',
        error: { code: health?.error?.code ?? 'DAEMON_UNAVAILABLE' },
      };
    };
    // Answer at once while the daemon's first start is in flight
    // (DAEMON_STARTING) instead of holding the request until it is ready.
    const health = await mainDaemon().health({ waitForStart: false }).catch(() => null);
    if (health?.state !== 'ready') return unavailable(health);
    return {
      protocolVersion: health.protocolVersion,
      state: 'ready',
      capabilities: Array.isArray(health.capabilities) ? health.capabilities : [],
      streamEpoch: nonEmptyString(health.streamEpoch),
    };
  }, (res) => res.status(503).json({ protocolVersion: 1, state: 'unavailable', error: { code: 'DAEMON_UNAVAILABLE' } }));

  route('get', '/projects', async () => {
    const result = await mainDaemon().request('projects.list');
    requireShape(Array.isArray(result?.projects));
    return { projects: result.projects.map((project) => pickAll(project, { directory: string, selected: boolean })) };
  });

  route('post', '/projects/select', async (req) => {
    const directory = nonEmptyString(req.body?.directory);
    requireInput(directory);
    return pickAll(await mainDaemon().request('projects.select', { directory }), { directory: string });
  });

  route('post', '/small-model/generate', async (req) => {
    const prompt = string(req.body?.prompt)?.trim();
    const directory = string(req.body?.directory)?.trim();
    if (!prompt || prompt.length > 20_000 || !directory) throw codedError('INVALID_ARGUMENT');
    const settings = await settingsStore.read();
    const result = await smallModelGenerator({
      directory,
      model: settings.smallModel ?? settings.defaultModel,
      prompt: `${SMALL_MODEL_NAME_PROMPT}\n${prompt}`,
    });
    const text = string(result?.text)?.trim();
    requireShape(text);
    return { text };
  }, (res, error) => {
    const code = string(error?.code) ?? 'SMALL_MODEL_FAILED';
    res.status({ INVALID_ARGUMENT: 400, SMALL_MODEL_UNCONFIGURED: 409 }[code] ?? 503).json({ error: { code } });
  });

  route('get', '/settings', async () => ({
    ...projectPiSettings(await mainDaemon().request('settings.get')),
    pichamber: await settingsStore.read(),
  }));

  route('put', '/settings/pi', async (req) => {
    const result = await mainDaemon().request('settings.set', req.body);
    if (typeof req.body?.trust === 'boolean' && typeof req.body.directory === 'string') {
      await trustAsk?.remove(req.body.directory).catch(warn('[pi-sandbox] could not clear a trust reset'));
    }
    piConfigChanged();
    return projectPiSettings(result);
  });

  route('put', '/settings/defaults', async (req) => {
    const pichamber = await settingsStore.update(req.body ?? {});
    onPiChamberSettingsChanged();
    return { pichamber };
  });
};
