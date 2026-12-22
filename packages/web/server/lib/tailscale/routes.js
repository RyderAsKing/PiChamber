/** The Tailscale routes of the settings page and `pichamber pair --tailscale`. All of them need a signed-in client. */
export const registerTailscaleRoutes = (app, { express, tailscaleService, uiAuthController }) => {
  const requireAuth = (req, res, next) => uiAuthController.requireAuth(req, res, next);
  const answer = (run) => async (req, res) => {
    try {
      res.json(await run(req));
    } catch (error) {
      const code = error?.code || 'unknown';
      const status = { invalid_config: 422, auth_required: 403 }[code] ?? 500;
      res.status(status).json({ error: error?.message || 'Tailscale request failed', code });
    }
  };

  app.get('/api/pichamber/tailscale/status', requireAuth, answer(() => tailscaleService.getStatus()));
  app.post('/api/pichamber/tailscale/retry', requireAuth, answer(() => tailscaleService.retry()));
  app.put('/api/pichamber/tailscale/config', express.json({ limit: '16kb' }), requireAuth, answer(({ body }) => {
    const known = ['enabled', 'mode', 'httpsPort'].filter((key) => Object.hasOwn(body ?? {}, key));
    return tailscaleService.setConfig(Object.fromEntries(known.map((key) => [key, body[key]])));
  }));
};
