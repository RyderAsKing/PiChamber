import { TunnelCliError, EXIT_CODE } from './cli-errors.js';
import { parsePublicUrl, PublicUrlError } from '../../server/lib/server/public-url.js';

export const DEFAULT_PORT = 3000;
const DEFAULT_TAIL_LINES = 200;
const FUNNEL_PORTS = [443, 8443, 10000];

const usageError = (message) => new TunnelCliError(message, EXIT_CODE.USAGE_ERROR);

const requireValue = (flag, value) => {
  const text = value?.trim();
  if (!text) throw usageError(`Missing value for --${flag}.`);
  return text;
};

/** Flags without a value, and the options each sets. */
const SWITCHES = {
  lan: { lan: true },
  json: { json: true },
  all: { all: true },
  'token-stdin': { tokenStdin: true },
  'no-follow': { follow: false },
  'no-env-snapshot': { envSnapshot: false },
  tailscale: { tailscale: true },
  public: { public: true },
  qr: { qr: true, explicitQr: true },
  'no-qr': { qr: false, explicitQr: true },
  force: { force: true },
  'show-secrets': { showSecrets: true },
  'dry-run': { dryRun: true },
  plain: { plain: true },
  quiet: { quiet: true },
  yes: { yes: true },
  'update-worker': { updateWorker: true },
  foreground: { foreground: true },
  'no-daemon': { foreground: true },
  'api-only': { apiOnly: true },
};

/** Flags whose value is taken as typed, and the option each sets. Without a value they change nothing. */
const TEXTS = {
  provider: 'provider',
  mode: 'mode',
  profile: 'profile',
  name: 'name',
  token: 'token',
  'token-file': 'tokenFile',
  hostname: 'hostname',
  'connect-ttl': 'connectTtl',
  'session-ttl': 'sessionTtl',
};

/** Flags whose value is checked. Each takes the typed value, if any, and returns the options it sets. */
const VALUES = {
  port(value) {
    const text = requireValue('port', value);
    const port = Number(text);
    if (!/^-?\d+$/.test(text) || port < 1 || port > 65535) throw usageError(`Invalid port value: ${text}`);
    return { port, explicitPort: true };
  },
  host: (value) => ({ host: requireValue('host', value) }),
  server: (value) => ({ server: requireValue('server', value) }),
  'public-url'(value) {
    try {
      return { publicUrl: parsePublicUrl(requireValue('public-url', value), { source: '--public-url' }) };
    } catch (error) {
      throw error instanceof PublicUrlError ? usageError(error.message) : error;
    }
  },
  // Without a value, the command generates a password.
  'ui-password': (value) => ({ uiPassword: value ?? '', explicitUiPassword: true }),
  config: (value) => ({ configPath: value ?? null }),
  lines(value) {
    const lines = /^\d+$/.test(value?.trim() ?? '') ? Number(value) : 0;
    if (!Number.isSafeInteger(lines) || lines < 1) throw usageError('Invalid lines value. Provide a positive integer.');
    return { lines };
  },
  'https-port'(value) {
    const httpsPort = FUNNEL_PORTS.find((port) => String(port) === value?.trim());
    if (!httpsPort) throw usageError('Invalid --https-port value. Use 443, 8443, or 10000.');
    return { httpsPort };
  },
  channel(value) {
    if (value !== 'stable' && value !== 'rc') throw usageError('--channel must be stable or rc.');
    return { channel: value };
  },
  'update-job-id': (value) => ({ updateJobId: requireValue('update-job-id', value) }),
};

const ALIASES = { p: 'port', q: 'quiet', y: 'yes', h: 'help', v: 'version', 'server-url': 'server' };

/** Accepted without effect: scripts and older clients may still pass them. The daemon is the default. */
const IGNORED_SWITCHES = new Set(['daemon', 'd', 'last', 'last-assistant', 'wait', 'with-status', 'upstream', 'no-upstream']);
const IGNORED_VALUES = new Set([
  'title', 'branch', 'start-ref', 'base', 'project', 'dir', 'directory', 'session', 'message', 'prompt', 'model',
  'timeout', 'role', 'limit',
]);

const REMOVED = {
  relay: '`--relay` was removed: PiChamber has no relay. Use `pichamber pair --tailscale`, or set a public URL with --public-url.',
  'try-cf-tunnel': '`--try-cf-tunnel` was removed. Quick tunnels were removed; use `pichamber pair --tailscale` or `pichamber tunnel start --mode managed-remote --token-file <path> --hostname <host>`.',
  'tunnel-qr': '`--tunnel-qr` was removed. Use: pichamber tunnel start ... --qr',
  'tunnel-password-url': '`--tunnel-password-url` was removed. Use UI password auth directly after tunnel start.',
  ...Object.fromEntries(['tunnel-provider', 'tunnel-mode', 'tunnel-config', 'tunnel-token', 'tunnel-hostname', 'tunnel'].map((name) => (
    [name, `\`--${name}\` was removed from top-level serve flow. Use: pichamber tunnel start ...`]
  ))),
};

export function parseArgs(argv = process.argv.slice(2)) {
  const options = {
    port: DEFAULT_PORT,
    uiPassword: process.env.PICHAMBER_UI_PASSWORD || undefined,
    follow: true,
    lines: DEFAULT_TAIL_LINES,
    envSnapshot: true,
  };
  const removedFlagErrors = [];
  const positional = [];
  const asked = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const [, dashes, rest] = argv[index].match(/^(--?)(.*)$/s) ?? [];
    if (!dashes) {
      positional.push(argv[index]);
      continue;
    }
    // Only a long flag takes its value after `=`.
    const equals = dashes === '--' ? rest.indexOf('=') : -1;
    const typed = equals < 0 ? rest : rest.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : rest.slice(equals + 1);
    const name = Object.hasOwn(ALIASES, typed) ? ALIASES[typed] : typed;
    const takeValue = () => {
      if (inlineValue) return inlineValue;
      const next = argv[index + 1];
      // `-p -1` is a wrong port, not an unknown option.
      const isValue = next !== undefined && (!next.startsWith('-') || (name === 'port' && inlineValue === undefined && /^-\d+$/.test(next)));
      if (!isValue) return undefined;
      index += 1;
      return next;
    };

    if (name === 'help' || name === 'version') {
      asked.add(name);
    } else if (Object.hasOwn(SWITCHES, name)) {
      Object.assign(options, SWITCHES[name]);
    } else if (Object.hasOwn(TEXTS, name)) {
      const value = takeValue();
      if (value !== undefined) options[TEXTS[name]] = value;
    } else if (Object.hasOwn(VALUES, name)) {
      Object.assign(options, VALUES[name](takeValue()));
    } else if (IGNORED_VALUES.has(name)) {
      takeValue();
    } else if (!IGNORED_SWITCHES.has(name)) {
      const unknown = dashes === '-' && typed.length === 1 ? `-${typed}` : `--${typed}`;
      removedFlagErrors.push(Object.hasOwn(REMOVED, name) ? REMOVED[name] : `Unknown option: ${unknown}`);
    }
  }

  const [typedCommand, action, detail] = positional;
  const command = typedCommand || 'serve';
  if (options.channel && command !== 'update') {
    throw usageError('--channel can only be used with pichamber update.');
  }
  if (options.lan) options.host ??= '0.0.0.0';
  if (command !== 'tunnel') options.host ??= options.hostname;

  return {
    command,
    explicitCommand: positional.length > 0,
    subcommand: command === 'tunnel' ? action || 'help' : null,
    tunnelAction: command === 'tunnel' ? detail || null : null,
    startupAction: command === 'startup' ? action || 'status' : null,
    options,
    removedFlagErrors,
    helpRequested: asked.has('help'),
    versionRequested: asked.has('version'),
  };
}

const editDistance = (a, b) => {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next.push(a[i - 1] === b[j - 1] ? row[j - 1] : 1 + Math.min(row[j], next[j - 1], row[j - 1]));
    }
    row = next;
  }
  return row[b.length];
};

const MAX_TYPOS = 3;

/** ` Did you mean 'x'?` for the closest of the known names, or nothing when none is close. */
export function suggestName(input, known) {
  const [closest] = known
    .map((name) => ({ name, distance: editDistance(input.toLowerCase(), name) }))
    .filter(({ distance }) => distance <= MAX_TYPOS)
    .sort((a, b) => a.distance - b.distance);
  return closest ? ` Did you mean '${closest.name}'?` : '';
}
