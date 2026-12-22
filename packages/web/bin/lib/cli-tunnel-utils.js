import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { ask, canPrompt, select as clackSelect, text as clackText } from '../cli-output.js';

const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

const CONNECT_TTL = {
  flagName: '--connect-ttl',
  minMs: UNIT_MS.m,
  maxMs: UNIT_MS.d,
  label: 'connect-link TTL',
  choices: ['3m', '30m', '2h', '8h', '24h'],
  examples: '30m, 2h, 1d',
  placeholder: '30m',
};
const SESSION_TTL = {
  flagName: '--session-ttl',
  minMs: 5 * UNIT_MS.m,
  maxMs: 30 * UNIT_MS.d,
  label: 'session TTL',
  choices: ['1h', '8h', '12h', '24h', '7d', '30d'],
  examples: '8h, 24h, 1d',
  placeholder: '8h',
};

function parseHumanDurationToMs(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }

  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }

  const normalized = trimmed.replace(/\s+/g, '');
  const pattern = /(\d+)(ms|s|m|h|d)/g;
  let cursor = 0;
  let total = 0;
  let match;
  while ((match = pattern.exec(normalized)) !== null) {
    if (match.index !== cursor) {
      return null;
    }
    cursor = pattern.lastIndex;
    total += Number.parseInt(match[1], 10) * UNIT_MS[match[2]];
  }

  if (cursor !== normalized.length) {
    return null;
  }

  return total;
}

function parseTtlMsOrThrow(rawValue, { flagName, minMs, maxMs }) {
  const parsed = parseHumanDurationToMs(rawValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new TunnelCliError(
      `Invalid value for ${flagName}. Use a positive duration like 30m, 24h, 1d, or milliseconds.`,
      EXIT_CODE.USAGE_ERROR,
    );
  }
  if (parsed < minMs || parsed > maxMs) {
    throw new TunnelCliError(
      `${flagName} must be between ${minMs}ms and ${maxMs}ms.`,
      EXIT_CODE.USAGE_ERROR,
    );
  }
  return parsed;
}

function formatDurationForCli(ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return null;
  }
  const unit = ['d', 'h', 'm', 's'].find((name) => ms % UNIT_MS[name] === 0) ?? 'ms';
  return `${ms / UNIT_MS[unit]}${unit}`;
}

function shellQuote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9._\-/:=]+$/.test(text)) {
    return text;
  }
  return `'${text.replace(/'/g, `'"'"'`)}'`;
}

function buildTunnelStartReplayCommand({
  port,
  provider,
  mode,
  profileName,
  configPath,
  hostname,
  connectTtlMs,
  sessionTtlMs,
  qr,
  noQr,
  includeTokenPlaceholder,
  tokenViaStdin,
  tokenFileProvided,
}) {
  const parts = ['pichamber', 'tunnel', 'start'];
  if (Number.isFinite(port) && port > 0) {
    parts.push('--port', String(port));
  }
  if (profileName) {
    parts.push('--profile', shellQuote(profileName));
  }
  if (provider) {
    parts.push('--provider', shellQuote(provider));
  }
  if (mode) {
    parts.push('--mode', shellQuote(mode));
  }
  if (typeof configPath === 'string' && configPath.trim().length > 0) {
    parts.push('--config', shellQuote(configPath));
  }
  if (typeof hostname === 'string' && hostname.trim().length > 0) {
    parts.push('--hostname', shellQuote(hostname));
  }
  const connectTtl = formatDurationForCli(connectTtlMs);
  if (connectTtl) {
    parts.push('--connect-ttl', connectTtl);
  }
  const sessionTtl = formatDurationForCli(sessionTtlMs);
  if (sessionTtl) {
    parts.push('--session-ttl', sessionTtl);
  }
  if (qr) parts.push('--qr');
  if (noQr) parts.push('--no-qr');

  if (includeTokenPlaceholder) {
    if (tokenViaStdin) {
      parts.push('--token-stdin');
    } else if (tokenFileProvided) {
      parts.push('--token-file', '<redacted>');
    } else {
      parts.push('--token', '<redacted>');
    }
  }

  return parts.join(' ');
}

function buildTunnelProfileAddCommand({ provider, hostname }) {
  return `pichamber tunnel profile add --provider ${shellQuote(provider)} --mode managed-remote --name <name> --hostname ${shellQuote(hostname)} --token <token>`;
}

async function askTtl(ttl) {
  const askStep = (prompt) => ask(prompt, 'Tunnel start cancelled.');
  const choice = await askStep(clackSelect({
    message: `Select ${ttl.label}`,
    options: [
      ...ttl.choices.map((value) => ({ value, label: value === '7d' ? '1w' : value })),
      { value: 'custom', label: 'Custom' },
    ],
  }));
  if (choice !== 'custom') return choice;
  return askStep(clackText({
    message: `Enter ${ttl.label} (e.g. ${ttl.examples})`,
    placeholder: ttl.placeholder,
    validate(value) {
      try {
        parseTtlMsOrThrow(value, ttl);
        return undefined;
      } catch (error) {
        return error.message;
      }
    },
  }));
}

/** The TTLs given as flags, or picked when neither was. A TTL left out is undefined. */
async function resolveTunnelTtlOverrides(options) {
  let { connectTtl, sessionTtl } = options;
  if (!connectTtl && !sessionTtl && canPrompt(options)) {
    connectTtl = await askTtl(CONNECT_TTL);
    sessionTtl = await askTtl(SESSION_TTL);
  }
  const parse = (value, ttl) => (typeof value === 'string' ? parseTtlMsOrThrow(value, ttl) : undefined);
  return { connectTtlMs: parse(connectTtl, CONNECT_TTL), sessionTtlMs: parse(sessionTtl, SESSION_TTL) };
}

export {
  buildTunnelStartReplayCommand,
  buildTunnelProfileAddCommand,
  resolveTunnelTtlOverrides,
};
