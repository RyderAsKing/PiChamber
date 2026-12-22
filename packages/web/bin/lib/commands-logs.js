import { getDaemonLogFilePath, getLogFilePath } from './cli-paths.js';
import { readTailLines, followFile } from './cli-log-files.js';
import { discoverRunningInstances, getLatestInstance } from './cli-lifecycle.js';
import { intro, outro, isJsonMode, shouldRenderHumanOutput, printJson, logStatus } from '../cli-output.js';

async function findTargets(options) {
  const running = await discoverRunningInstances();
  if (options.explicitPort && !options.all) {
    const found = running.find((entry) => entry.port === options.port);
    if (!found) throw new Error(`No running PiChamber instance found on port ${options.port}.`);
    return [found];
  }
  if (running.length === 0) throw new Error('No running PiChamber instance found.');
  if (options.all) return running;
  const latest = getLatestInstance(running);
  if (shouldRenderHumanOutput(options)) logStatus('info', `no port specified; using latest started instance on port ${latest.port}`);
  return [latest];
}

async function logsCommand(options) {
  const targets = (await findTargets(options)).map(({ port, profileKey }) => ({
    port,
    logPath: getLogFilePath(port),
    daemonLogPath: getDaemonLogFilePath(profileKey),
  }));

  if (isJsonMode(options)) {
    if (options.follow) throw new Error('`pichamber logs --json` requires `--no-follow` for deterministic JSON output.');
    printJson({
      entries: targets.map(({ port, logPath, daemonLogPath }) => ({
        port,
        logPath,
        lines: readTailLines(logPath, options.lines),
        ...(daemonLogPath ? { daemonLogPath, daemonLines: readTailLines(daemonLogPath, options.lines) } : {}),
      })),
    });
    return;
  }

  const human = shouldRenderHumanOutput(options);
  if (human) intro('PiChamber Logs');
  const logs = [];
  for (const { port, logPath, daemonLogPath } of targets) {
    const found = [
      { filePath: logPath, title: `port ${port}`, prefix: options.all ? `[${port}] ` : '' },
      { filePath: daemonLogPath, title: 'Pi daemon', prefix: options.all ? `[${port} daemon] ` : '[daemon] ' },
    ].filter(({ filePath }) => filePath);
    if (human) for (const { title, filePath } of found) logStatus('info', title, filePath);
    for (const { filePath, prefix } of found) {
      for (const line of readTailLines(filePath, options.lines)) console.log(`${prefix}${line}`);
    }
    logs.push(...found);
  }
  if (human) outro(options.follow ? 'following (Ctrl+C to stop)' : 'tail complete');
  if (!options.follow) return;

  const stops = logs.map(({ filePath, prefix }) => followFile(filePath, (line) => console.log(`${prefix}${line}`)));
  await new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  for (const stop of stops) stop();
}

export { logsCommand };
