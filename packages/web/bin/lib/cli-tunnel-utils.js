import fs from 'fs';
import os from 'os';
import path from 'path';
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

/** Milliseconds as digits, or parts such as `1d 12h`. NaN when it is neither. */
function parseDuration(value) {
  const text = value.toLowerCase().replace(/\s+/g, '');
  if (/^\d+$/.test(text)) return Number(text);
  if (!/^(\d+(ms|s|m|h|d))+$/.test(text)) return NaN;
  return [...text.matchAll(/(\d+)(ms|s|m|h|d)/g)].reduce((total, [, count, unit]) => total + Number(count) * UNIT_MS[unit], 0);
}

function parseTtlMsOrThrow(rawValue, { flagName, minMs, maxMs }) {
  const parsed = parseDuration(rawValue ?? '');
  if (!(parsed > 0)) {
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

function formatDuration(ms) {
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

/** The command that starts the same tunnel again without questions. It never holds the token. */
function buildTunnelStartReplayCommand(port, { provider, mode, profile, configPath, hostname, connectTtlMs, sessionTtlMs }, options) {
  const parts = ['pichamber tunnel start', `--port ${port}`];
  if (profile) parts.push(`--profile ${shellQuote(profile.name)}`);
  parts.push(`--provider ${shellQuote(provider)}`, `--mode ${shellQuote(mode)}`);
  if (configPath) parts.push(`--config ${shellQuote(configPath)}`);
  if (hostname) parts.push(`--hostname ${shellQuote(hostname)}`);
  if (connectTtlMs) parts.push(`--connect-ttl ${formatDuration(connectTtlMs)}`);
  if (sessionTtlMs) parts.push(`--session-ttl ${formatDuration(sessionTtlMs)}`);
  if (options.explicitQr) parts.push(options.qr ? '--qr' : '--no-qr');
  if (!profile && mode === 'managed-remote') {
    if (options.tokenStdin) parts.push('--token-stdin');
    else parts.push(options.tokenFile ? '--token-file <redacted>' : '--token <redacted>');
  }
  return parts.join(' ');
}

function buildTunnelProfileAddCommand({ provider, hostname }) {
  return `pichamber tunnel profile add --provider ${shellQuote(provider)} --mode managed-remote --name <name> --hostname ${shellQuote(hostname)} --token <token>`;
}

/** Asks for a text that cannot be empty, with the suggestion filled in. */
async function askRequiredText(message, suggested, missing, cancelMessage) {
  const validate = (value) => (value?.trim() ? undefined : missing);
  return (await ask(clackText({ message, placeholder: suggested, initialValue: suggested, validate }), cancelMessage)).trim();
}

const getDefaultCloudflaredConfigPath = () => path.join(os.homedir(), '.cloudflared', 'config.yml');

function isReadableRegularFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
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
  askRequiredText,
  getDefaultCloudflaredConfigPath,
  isReadableRegularFile,
  buildTunnelStartReplayCommand,
  buildTunnelProfileAddCommand,
  resolveTunnelTtlOverrides,
};
