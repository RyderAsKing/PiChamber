#!/usr/bin/env node

import fs from 'fs';
import { isModuleCliExecution } from './cli-entry.js';
import { interrupt } from './cli-interrupt.js';
import { parseArgs, suggestName } from './lib/cli-args.js';
import { EXIT_CODE, TunnelCliError } from './lib/cli-errors.js';
import { showHelp, showPairHelp, showStartupHelp, showTunnelHelp } from './lib/cli-help.js';
import { createConnectUrlCommand } from './lib/commands-connect-url.js';
import { createLifecycleCommands } from './lib/commands-lifecycle.js';
import { logsCommand } from './lib/commands-logs.js';
import { createServeCommand } from './lib/commands-serve.js';
import { startupCommand } from './lib/commands-startup.js';
import { statusCommand } from './lib/commands-status.js';
import { createTunnelCommand } from './lib/commands-tunnel.js';
import { createUpdateCommand } from './lib/commands-update.js';
import {
  PLAIN,
  PromptCancelled,
  boldText,
  cancel,
  intro,
  outro,
  isJsonMode,
  shouldRenderHumanOutput,
  printJson,
  logStatus,
} from './cli-output.js';

const serve = createServeCommand();
const { stop, restart } = createLifecycleCommands({ serveCommand: serve });
const pair = createConnectUrlCommand({ serveCommand: serve });

const commands = {
  serve,
  stop,
  restart,
  status: statusCommand,
  tunnel: createTunnelCommand({ serveCommand: serve, stopCommand: stop }),
  startup: startupCommand,
  logs: logsCommand,
  pair,
  // The name `pair` had before.
  'connect-url': (options) => {
    if (shouldRenderHumanOutput(options)) console.error('Note: `connect-url` is deprecated, use `pichamber pair` instead.');
    return pair(options);
  },
  update: createUpdateCommand({ serveCommand: serve }),
};

const helpPages = { tunnel: showTunnelHelp, startup: showStartupHelp, pair: showPairHelp, 'connect-url': () => showPairHelp('connect-url') };

let outputOptions = {};

function printVersion(options) {
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (isJsonMode(options)) printJson({ version });
  else console.log(version);
}

/** Prints an error as JSON or as plain lines, and ends the CLI. */
function exitWithError(exitCode, { error, lines, messages }) {
  if (isJsonMode(outputOptions)) printJson({ status: 'error', error, ...(messages ? { messages } : {}) });
  else for (const line of lines) console.error(line);
  process.exit(exitCode);
}

async function main() {
  // Known before parsing, so that a syntax error is JSON too.
  const args = process.argv.slice(2);
  outputOptions = {
    json: args.some((arg) => arg === '--json' || arg.startsWith('--json=')),
    quiet: args.some((arg) => arg === '--quiet' || arg === '-q'),
  };
  const { command, explicitCommand, subcommand, tunnelAction, startupAction, options, removedFlagErrors, helpRequested, versionRequested } = parseArgs(args);
  outputOptions = options;

  if (versionRequested || command === 'version') {
    printVersion(options);
    return;
  }
  if (removedFlagErrors.length > 0) {
    exitWithError(EXIT_CODE.GENERAL_ERROR, {
      error: { message: removedFlagErrors[0], details: removedFlagErrors },
      lines: removedFlagErrors.map((message) => `Error: ${message}`),
    });
  }
  if (helpRequested) {
    (Object.hasOwn(helpPages, command) ? helpPages[command] : showHelp)();
    return;
  }
  if (!Object.hasOwn(commands, command)) {
    const message = `Unknown command '${command}'.${suggestName(command, [...Object.keys(commands), 'version'])}`;
    const hint = 'Use --help to see available commands';
    exitWithError(EXIT_CODE.USAGE_ERROR, {
      error: { message },
      lines: [`Error: ${message}`, hint],
      messages: [{ level: 'info', code: 'USAGE_HELP', message: hint }],
    });
  }

  options.offerInteractiveSetup = command === 'serve' && explicitCommand;
  const operands = { tunnel: [subcommand, tunnelAction], startup: [startupAction] }[command] ?? [];
  const result = await commands[command](options, ...operands);
  if (Number.isInteger(result?.exitCode)) process.exitCode = result.exitCode;
}

function handleFailure(error) {
  if (error instanceof PromptCancelled) {
    cancel(error.message);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  const exitCode = error instanceof TunnelCliError ? error.exitCode : EXIT_CODE.GENERAL_ERROR;
  if (!isJsonMode(outputOptions) && process.stdout.isTTY && !PLAIN) {
    intro(boldText('Error'));
    logStatus('error', message);
    outro('failed');
    process.exit(exitCode);
  }
  const code = typeof error?.code === 'string' ? error.code : '';
  exitWithError(exitCode, { error: { message, ...(code ? { code } : {}) }, lines: [`Error: ${message}`] });
}

if (isModuleCliExecution(process.argv[1], import.meta.url, fs.realpathSync, 'pichamber')) {
  let isCancelling = false;
  process.on('SIGINT', async () => {
    if (interrupt.taken || isCancelling) return;
    isCancelling = true;
    cancel('Operation cancelled.');
    try {
      await interrupt.cleanup?.();
    } finally {
      process.exit(130);
    }
  });

  process.on('unhandledRejection', (reason) => exitWithError(EXIT_CODE.GENERAL_ERROR, {
    error: { message: `Unhandled rejection: ${String(reason)}` },
    lines: ['Unhandled rejection:', reason],
  }));
  process.on('uncaughtException', (error) => exitWithError(EXIT_CODE.GENERAL_ERROR, {
    error: { message: `Uncaught exception: ${error instanceof Error ? error.message : String(error)}` },
    lines: ['Uncaught exception:', error],
  }));

  main().catch(handleFailure);
}

export { commands };
