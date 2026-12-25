const trimmed = (value) => value?.trim();

// What each value option sets, given its value (undefined when none followed).
const VALUE_OPTIONS = {
  host: (value) => ({ host: trimmed(value) || undefined }),
  'ui-password': (value = '') => ({ uiPassword: value }),
  // Present with no value stays '' so startup rejects it rather than falling
  // back to PICHAMBER_PUBLIC_URL.
  'public-url': (value = '') => ({ publicUrl: trimmed(value) }),
  'tunnel-provider': (value) => (value === undefined ? {} : { tunnelProvider: value }),
  'tunnel-mode': (value) => (value === undefined ? {} : { tunnelMode: value }),
  'tunnel-config': (value = null) => ({ tunnelConfigPath: value }),
  'tunnel-token': (value) => (value === undefined ? {} : { tunnelToken: value }),
  'tunnel-hostname': (value) => (value === undefined ? {} : { tunnelHostname: value }),
  tunnel: (value = null) => ({ tunnelProvider: 'cloudflare', tunnelMode: 'managed-local', tunnelConfigPath: value }),
};

const FLAGS = {
  'api-only': { apiOnly: true },
  'try-cf-tunnel': { tryCfTunnel: true },
};

export const parseServeCliOptions = ({ argv, env, defaultPort }) => {
  const parsePort = (value) => {
    const port = parseInt(value ?? '', 10);
    return { port: Number.isFinite(port) ? port : defaultPort };
  };
  const valueOptions = { ...VALUE_OPTIONS, port: parsePort, p: parsePort };

  const options = {
    port: defaultPort,
    host: undefined,
    uiPassword: env.PICHAMBER_UI_PASSWORD || null,
    tryCfTunnel: env.PICHAMBER_TRY_CF_TUNNEL === 'true',
    tunnelProvider: env.PICHAMBER_TUNNEL_PROVIDER || undefined,
    tunnelMode: env.PICHAMBER_TUNNEL_MODE || undefined,
    // Set but empty means "the default config", which null says.
    tunnelConfigPath: env.PICHAMBER_TUNNEL_CONFIG === undefined ? undefined : trimmed(env.PICHAMBER_TUNNEL_CONFIG) || null,
    tunnelToken: env.PICHAMBER_TUNNEL_TOKEN || undefined,
    tunnelHostname: env.PICHAMBER_TUNNEL_HOSTNAME || undefined,
    apiOnly: env.PICHAMBER_API_ONLY === '1' || env.PICHAMBER_API_ONLY === 'true',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const [, name, inlineValue] = argv[i].match(/^--([^=]*)(?:=(.*))?$/s) ?? [];
    if (Object.hasOwn(FLAGS, name)) Object.assign(options, FLAGS[name]);
    if (!Object.hasOwn(valueOptions, name)) continue;
    let value = inlineValue;
    if (value === undefined && argv[i + 1]?.startsWith('--') === false) {
      i += 1;
      value = argv[i];
    }
    Object.assign(options, valueOptions[name](value));
  }

  return options;
};
