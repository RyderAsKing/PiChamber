// Authenticated public plugin routes (the global `/api` auth gate applies).
// Each mutation tells `onChange` after the store commits; the daemon push
// behind it never delays or fails the request.

const STATUS_BY_CODE = {
  PLUGIN_NOT_FOUND: 404,
  INVALID_PLUGIN_REQUEST: 400,
  PLUGINS_UNREADABLE: 500,
};

const sendError = (res, error) => {
  const code = Object.hasOwn(STATUS_BY_CODE, error?.code) ? error.code : 'PLUGINS_UNREADABLE';
  if (code === 'PLUGINS_UNREADABLE' && error?.code !== 'PLUGINS_UNREADABLE') {
    console.warn('[plugins] request failed', error?.code ?? error?.message ?? error);
  }
  res.status(STATUS_BY_CODE[code]).json({ error: { code } });
};

const isValue = (value) => typeof value === 'boolean' || typeof value === 'string';

export const registerPluginRoutes = (app, { service, onChange = () => {} }) => {
  /** Answers with what `run` returns, or 400 when it returns nothing. A PUT tells `onChange` first. */
  const route = (method, path, run) => app[method](`/api/pi/plugins${path}`, async (req, res) => {
    try {
      const answer = await run(req);
      if (!answer) return res.status(400).json({ error: { code: 'INVALID_PLUGIN_REQUEST' } });
      if (method === 'put') {
        try {
          onChange();
        } catch (error) {
          console.warn('[plugins] change notification failed', error?.message ?? error);
        }
      }
      res.json(answer);
    } catch (error) {
      sendError(res, error);
    }
  });

  route('get', '', async ({ query: { directory } }) => (
    (directory === undefined || typeof directory === 'string') && { plugins: await service.list({ directory }) }
  ));

  route('put', '/:id', ({ params, body }) => typeof body?.enabled === 'boolean' && service.setEnabled(params.id, body.enabled));

  route('get', '/sessions/:sessionId', ({ params }) => service.sessionState(params.sessionId));

  // A composer switch: one session's own value. `value: null` clears it, so
  // the session follows the plugin's settings again.
  route('put', '/:id/sessions/:sessionId', ({ params, body }) => (
    typeof body?.key === 'string' && (body.value === null || isValue(body.value))
      && service.setSessionState(params.id, params.sessionId, { key: body.key, value: body.value })
  ));

  route('put', '/:id/state', ({ params, body }) => (
    typeof body?.key === 'string' && isValue(body.value) && (body.directory === undefined || typeof body.directory === 'string')
      && service.setState(params.id, { key: body.key, value: body.value, directory: body.directory })
  ));
};
