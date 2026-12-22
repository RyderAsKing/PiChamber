export const DEFAULT_TUNNEL_PROVIDER_CAPABILITIES = [{
  provider: 'cloudflare',
  defaults: { mode: 'managed-remote', optionDefaults: {} },
  modes: [
    {
      key: 'managed-remote',
      label: 'Managed Remote Tunnel',
      intent: 'persistent-public',
      requires: ['token', 'hostname'],
      supports: ['customDomain', 'sessionTTL'],
      stability: 'ga',
    },
    {
      key: 'managed-local',
      label: 'Managed Local Tunnel',
      intent: 'persistent-public',
      requires: [],
      supports: ['configFile', 'customDomain', 'sessionTTL'],
      stability: 'ga',
    },
  ],
}];

export function formatModeRequirements({ key, requires }) {
  if (key === 'managed-local') return 'config-path (or default cloudflared config)';
  return requires.join(', ') || 'none';
}
