import fs from 'fs';
import { pathToFileURL } from 'url';
import { interrupt } from '../cli-interrupt.js';
import { getLogFilePath } from './cli-paths.js';
import { openLogFile } from './cli-log-files.js';
import { getRunFiles, removeRunFiles, writeRunFiles } from './cli-process.js';

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 };

/** Sends everything the server prints to its log, so `--quiet` output stays one line. Returns what still prints to stdout. */
function redirectOutputToLog(port) {
  const print = process.stdout.write.bind(process.stdout);
  const log = fs.createWriteStream(null, { fd: openLogFile(getLogFilePath(port || 'auto')) });
  process.stdout.write = log.write.bind(log);
  process.stderr.write = log.write.bind(log);
  return print;
}

/**
 * Runs the server in this process, and never returns.
 *
 * Process managers such as systemd (Type=simple) track the process they
 * start, so it must be the server itself. A child process would also be
 * suspended by the shell's job control.
 */
export async function serveInForeground(server, { serverPath, quiet, notify, onStarted }) {
  const { port, host, password, auth, apiOnly, publicUrl } = server;
  if (password) process.env.PICHAMBER_UI_PASSWORD = password;
  process.env.PICHAMBER_HOST = host;
  process.env.PICHAMBER_RUNTIME = 'web';

  const print = quiet ? redirectOutputToLog(port) : null;
  if (!quiet) console.log(`Starting PiChamber on port ${port || 'auto'} (foreground)`);

  const { startWebUiServer } = await import(pathToFileURL(serverPath).href);
  const controller = await startWebUiServer({
    port,
    host,
    uiPassword: password,
    // Options, not env: the token stays out of the server's children.
    // An empty verifier ignores one inherited from the shell.
    uiPasswordVerifier: password ? '' : (auth.uiPasswordVerifier || ''),
    cliToken: auth.cliToken,
    apiOnly,
    ...(publicUrl ? { publicUrl } : {}),
    attachSignals: false,
    exitOnShutdown: false,
  });

  const startedPort = controller.getPort();
  writeRunFiles(startedPort, process.pid, { ...server, ...auth, launchMode: 'foreground', profileKey: controller.getDaemonProfileKey() }, notify);
  onStarted(startedPort, print);

  const cleanUp = () => removeRunFiles(getRunFiles(startedPort));
  process.on('exit', cleanUp);

  let isStopping = false;
  const stop = async (signal) => {
    if (isStopping) return;
    isStopping = true;
    await controller.stop({ exitProcess: false }).catch(() => {});
    process.exit(SIGNAL_EXIT_CODES[signal]);
  };
  interrupt.taken = true;
  for (const signal of Object.keys(SIGNAL_EXIT_CODES)) process.on(signal, () => { void stop(signal); });

  await new Promise(() => {});
}
