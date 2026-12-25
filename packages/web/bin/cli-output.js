/**
 * CLI output: @clack/prompts for people, one JSON document for `--json`, and
 * bare lines for `--quiet`.
 */

import {
  intro,
  outro,
  log,
  box,
  confirm,
  select,
  text,
  password,
  spinner,
  progress,
  cancel,
  isCancel,
} from '@clack/prompts';

const PROVIDER_ICONS = { cloudflare: '☁' };

function formatProviderWithIcon(provider) {
  const name = provider?.trim().toLowerCase();
  if (!name) return 'unknown';
  return PROVIDER_ICONS[name] ? `${PROVIDER_ICONS[name]} ${name}` : name;
}

const LOG = { success: log.success, warning: log.warn, error: log.error, info: log.info, neutral: log.info };

/** Prints a line marked with its status, and an optional second line of detail. */
function logStatus(status, message, detail) {
  LOG[status](detail ? `${message}\n${detail}` : message);
}

/** Prompts need both: stdin is piped with `--token-stdin`. */
const isTTY = Boolean(process.stdout?.isTTY) && Boolean(process.stdin?.isTTY);

const PLAIN = process.argv.includes('--plain');

function boldText(value) {
  return process.stdout.isTTY && process.env.NO_COLOR !== '1' && !PLAIN ? `\x1b[1m${value}\x1b[22m` : value;
}

function isJsonMode(options) {
  return Boolean(options?.json);
}

function isQuietMode(options) {
  return Boolean(options?.quiet);
}

function shouldRenderHumanOutput(options) {
  return !isJsonMode(options) && !isQuietMode(options);
}

function canPrompt(options) {
  return shouldRenderHumanOutput(options) && isTTY;
}

function createSpinner(options) {
  return canPrompt(options) ? spinner() : null;
}

function createProgress(options, config) {
  return canPrompt(options) ? progress(config) : null;
}

/** One step of a command: a spinner on a terminal, log lines in piped output, nothing with `--quiet` or `--json`. */
function startStep(options, message) {
  const spin = createSpinner(options);
  const show = (method, status) => (line) => {
    if (spin) spin[method](line);
    else if (shouldRenderHumanOutput(options)) logStatus(status, line);
  };
  show('start', 'info')(message);
  return {
    update: show('message', 'info'),
    done: show('stop', 'success'),
    fail: show('error', 'error'),
    clear: () => spin?.clear(),
  };
}

/** A prompt the user backed out of. The message is what to tell them; it is not a failure. */
class PromptCancelled extends Error {}

async function ask(prompt, cancelMessage) {
  const answer = await prompt;
  if (isCancel(answer)) throw new PromptCancelled(cancelMessage);
  return answer;
}

/** Prints the payload, with the status its messages add up to when it has none. */
function printJson(payload) {
  const has = (level) => payload.messages?.some((entry) => entry.level === level);
  const status = (has('error') && 'error') || (has('warning') && 'warning') || 'ok';
  process.stdout.write(`${JSON.stringify({ status, ...payload }, null, 2)}\n`);
}

/** Prints a command's result in the format asked for: the `json` payload, the `quiet` line or lines, or what `human` prints. */
function printResult(options, { json, quiet = [], human }) {
  if (isJsonMode(options)) {
    printJson(json);
  } else if (isQuietMode(options)) {
    for (const line of [quiet].flat()) process.stdout.write(`${line}\n`);
  } else {
    human();
  }
}

async function printQrCode(url) {
  try {
    const { default: qrcode } = await import('qrcode-terminal');
    console.log('\nScan this QR code:\n');
    qrcode.generate(url, { small: true });
    console.log('');
  } catch (error) {
    console.warn(`Warning: Could not generate QR code: ${error.message}`);
  }
}

export {
  PLAIN,
  PromptCancelled,
  ask,
  boldText,
  intro,
  outro,
  log,
  box,
  confirm,
  select,
  text,
  password,
  cancel,
  isJsonMode,
  isQuietMode,
  shouldRenderHumanOutput,
  canPrompt,
  createSpinner,
  createProgress,
  startStep,
  printJson,
  printResult,
  printQrCode,
  formatProviderWithIcon,
  logStatus,
};
