import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { getStartupStatus, enableStartupService, disableStartupService, formatStartupServeCommand } from './cli-startup.js';
import { resolvePublicUrlOption } from './cli-network.js';
import { askServerSettings, hasServerSettings } from './server-setup-prompts.js';
import { intro, outro, canPrompt, printResult, logStatus } from '../cli-output.js';

const ACTIONS = { status: getStartupStatus, enable: enableStartupService, disable: disableStartupService };

async function startupCommand(options, action = 'status') {
  const name = action.trim().toLowerCase();
  if (!Object.hasOwn(ACTIONS, name)) {
    throw new TunnelCliError(`Unknown startup subcommand '${action}'. Use 'pichamber startup --help'.`, EXIT_CODE.USAGE_ERROR);
  }

  let serveOptions = options;
  const isSetup = name === 'enable' && canPrompt(options) && !hasServerSettings(options);
  if (name === 'enable') {
    // Checked before anything is written, and stored as a flag so the service
    // keeps a value from the environment even with --no-env-snapshot.
    serveOptions = { ...options, publicUrl: resolvePublicUrlOption(options) };
    if (isSetup) {
      intro('PiChamber Startup Setup');
      serveOptions = await askServerSettings(serveOptions, 'startup');
    }
  }

  const { generatedUiPassword, ...status } = ACTIONS[name](serveOptions);
  if (!status.supported) {
    throw new TunnelCliError(`Startup integration is not supported on ${status.platform}.`, EXIT_CODE.USAGE_ERROR);
  }
  if (name === 'enable' && status.activeState === 'failed') {
    throw new TunnelCliError(
      `Startup service was installed but failed to start. Run \`journalctl${status.scope === 'system' ? '' : ' --user'} -u pichamber.service -n 80 --no-pager\` for details.`,
      EXIT_CODE.GENERAL_ERROR,
    );
  }

  const serveCommand = name === 'enable' ? formatStartupServeCommand(serveOptions) : null;
  const state = status.enabled ? 'enabled' : 'disabled';
  printResult(options, {
    json: {
      action: name,
      ...status,
      ...(serveCommand ? { serveCommand } : {}),
      ...(generatedUiPassword ? { password: generatedUiPassword } : {}),
    },
    quiet: `startup ${state} platform:${status.platform} supported:yes path:${status.servicePath}`
      + `${serveCommand ? ` command:${serveCommand}` : ''}${generatedUiPassword ? ` pass:${generatedUiPassword}` : ''}`,
    human() {
      if (!isSetup) intro('PiChamber Startup');
      logStatus(status.enabled ? 'success' : 'info', `startup ${state}`, status.servicePath);
      if (status.activeState) {
        logStatus({ active: 'success', failed: 'error' }[status.activeState] ?? 'warning', `service ${status.activeState}`);
      }
      if (serveCommand) logStatus('info', 'service command', serveCommand);
      if (generatedUiPassword) {
        logStatus('success', 'UI password', generatedUiPassword);
        logStatus('warning', 'save this password', 'it is not shown again');
      }
      outro(`${name} complete`);
    },
  });
}

export { startupCommand };
