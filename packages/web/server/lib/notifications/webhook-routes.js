import { WebhookConfigError } from './webhook-config-store.js';
import { sendWebhookNotification } from './webhook-delivery.js';

/**
 * Registers server-local notification webhook routes under `/api/notifications/webhook`:
 * - `GET  /api/notifications/webhook`      -> redacted config + whether `PICHAMBER_PUBLIC_URL` is set
 * - `PUT  /api/notifications/webhook`      -> validate & save config, then sync watcher lifecycle
 * - `POST /api/notifications/webhook/test` -> deliver a test alert using ONLY the saved config
 */
export const registerNotificationWebhookRoutes = (
  app,
  {
    express,
    configStore,
    getPublicUrl = () => null,
    sendTest,
    onConfigChanged,
    fetchImpl,
    timeoutMs,
  },
) => {
  const jsonBody = express.json({ limit: '16kb' });
  const publicUrlConfigured = () => Boolean(getPublicUrl?.());

  app.get('/api/notifications/webhook', async (_req, res) => {
    try {
      const config = await configStore.readPublic();
      res.json({ config, publicUrlConfigured: publicUrlConfigured() });
    } catch (error) {
      res.status(500).json({ error: error?.message || 'Failed to read webhook configuration.' });
    }
  });

  app.put('/api/notifications/webhook', jsonBody, async (req, res) => {
    try {
      const saved = await configStore.write(req.body ?? {});
      await onConfigChanged?.(saved);
      res.json({
        config: configStore.publicConfig(saved),
        publicUrlConfigured: publicUrlConfigured(),
      });
    } catch (error) {
      const status = error instanceof WebhookConfigError ? 400 : 500;
      res.status(status).json({ error: error?.message || 'Failed to save webhook configuration.' });
    }
  });

  app.post('/api/notifications/webhook/test', async (_req, res) => {
    let config;
    try {
      config = await configStore.read();
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Failed to read webhook configuration.' });
      return;
    }

    if (!config.url) {
      res.status(400).json({ ok: false, error: 'Save a webhook URL before sending a test notification.' });
      return;
    }

    try {
      const result = typeof sendTest === 'function'
        ? await sendTest(config)
        : await sendWebhookNotification({
            config,
            alert: { event: 'test', tag: 'pichamber:test' },
            publicUrl: getPublicUrl?.() ?? null,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(fetchImpl ? { fetchImpl } : {}),
          });
      res.json({ ok: true, status: result?.status ?? 200 });
    } catch (error) {
      res.status(502).json({ ok: false, error: error?.message || 'Webhook test delivery failed.' });
    }
  });
};
