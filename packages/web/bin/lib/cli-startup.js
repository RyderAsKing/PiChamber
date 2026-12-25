import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { inDataDir } from './cli-paths.js';
import { assertAuthenticatedNetworkExposure, hasUiPasswordConfigured, resolveServeUiPassword } from './cli-network.js';
import { assertCurrentRuntimeSupported } from '../../server/lib/server/runtime-requirements.js';

const SERVICE_ID = 'dev.pichamber.web';
const UNIT = 'pichamber.service';

/** Settings of one shell or session, which the service must not inherit. */
const VOLATILE_ENV = new Set([
  '_',
  'BASH_ENV',
  'COLUMNS',
  'CONDA_DEFAULT_ENV',
  'CONDA_PREFIX',
  'CONDA_PROMPT_MODIFIER',
  'CONDA_SHLVL',
  'ENV',
  'HISTFILE',
  'HISTFILESIZE',
  'HISTSIZE',
  'INVOCATION_ID',
  'LINES',
  'OLDPWD',
  'PROMPT',
  'PROMPT_COMMAND',
  'PS1',
  'PS2',
  'PS3',
  'PS4',
  'PWD',
  'PICHAMBER_SERVER_TERMINAL',
  'PICHAMBER_SYSTEMD_UNIT',
  'PYENV_VERSION',
  'SHLVL',
  'TERM',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'TTY',
  'VIRTUAL_ENV',
  'VIRTUAL_ENV_PROMPT',
]);

const isRootUser = () => typeof process.getuid === 'function' && process.getuid() === 0;

function getStartupServicePaths() {
  switch (process.platform) {
    case 'darwin':
      return { platform: 'macos', servicePath: path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_ID}.plist`) };
    case 'linux':
      return isRootUser()
        ? { platform: 'linux', servicePath: `/etc/systemd/system/${UNIT}`, scope: 'system' }
        : { platform: 'linux', servicePath: path.join(os.homedir(), '.config', 'systemd', 'user', UNIT), scope: 'user' };
    case 'win32':
      return { platform: 'windows', servicePath: SERVICE_ID };
    default:
      return { platform: process.platform, servicePath: null };
  }
}

function getSupportedServicePaths() {
  const paths = getStartupServicePaths();
  if (!paths.servicePath) {
    throw new TunnelCliError(`Startup integration is not supported on ${paths.platform}.`, EXIT_CODE.USAGE_ERROR);
  }
  return paths;
}

const XML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const escapeXml = (value) => value.replace(/[&<>"']/g, (character) => XML_ENTITIES[character]);
const shellQuote = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
const powershellQuote = (value) => `'${value.replace(/'/g, "''")}'`;
const systemdEscape = (value) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const systemdUnitPath = (value) => value.replace(/\\/g, '\\\\').replace(/ /g, '\\x20');
const systemdEnvQuote = (value) => `"${value.replace(/[\\"`$]/g, '\\$&')}"`;

/** The environment the service starts with: this shell's, unless told not to, and PiChamber's own settings. */
function collectStartupEnv(options) {
  const env = options.envSnapshot === false ? {} : Object.fromEntries(Object.entries(process.env).filter(([key, value]) => (
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !/[\r\n]/.test(value) && !VOLATILE_ENV.has(key)
  )));
  if (hasUiPasswordConfigured(options.uiPassword)) env.PICHAMBER_UI_PASSWORD = options.uiPassword;
  if (options.apiOnly) env.PICHAMBER_API_ONLY = 'true';
  const dataDir = process.env.PICHAMBER_DATA_DIR?.trim();
  if (dataDir) env.PICHAMBER_DATA_DIR = path.resolve(dataDir);
  return env;
}

/** Holds the password in plain text, which the service needs to start. */
const getEnvFilePath = () => inDataDir('startup.env');

function writeEnvFile(options, quote) {
  const envFilePath = getEnvFilePath();
  const lines = Object.entries(collectStartupEnv(options)).map(([key, value]) => `${key}=${quote(value)}\n`);
  fs.mkdirSync(path.dirname(envFilePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(envFilePath, lines.join(''), { mode: 0o600 });
  return envFilePath;
}

/** The serve flags every way to start the service has in common. */
const serveFlags = ({ port, apiOnly, publicUrl }, hostFlags) => [
  'serve', '--foreground', '--port', String(port),
  ...hostFlags,
  ...(apiOnly ? ['--api-only'] : []),
  ...(publicUrl ? ['--public-url', publicUrl] : []),
];

// Runs the CLI by the path it was called with, not its real one. npm and pnpm
// link a stable path to a versioned folder that `pichamber update` removes.
const buildStartupArgs = (options) => [
  path.resolve(process.argv[1]),
  ...serveFlags(options, options.host ? ['--host', options.host] : []),
];

/** The command the service amounts to, to show. Never holds the password. */
function formatStartupServeCommand(options) {
  const { lan, host } = options;
  const hostFlags = lan && (!host || host === '0.0.0.0') ? ['--lan'] : (host ? ['--host', host] : []);
  const hasPassword = options.explicitUiPassword || hasUiPasswordConfigured(options.uiPassword);
  return ['pichamber', ...serveFlags(options, hostFlags), ...(hasPassword ? ['--ui-password'] : [])].join(' ');
}

/** macOS names a login item after its program, so the agent runs a script called PiChamber. */
function writeMacosWrapper(options) {
  const wrapperPath = inDataDir('bin', 'PiChamber');
  fs.mkdirSync(path.dirname(wrapperPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec ${[process.execPath, ...buildStartupArgs(options)].map(shellQuote).join(' ')}\n`, { mode: 0o700 });
  return wrapperPath;
}

function buildMacosLaunchAgent(options, logDir) {
  const env = Object.entries(collectStartupEnv(options))
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>\n`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_ID}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(writeMacosWrapper(options))}</string>
  </array>
${env && `  <key>EnvironmentVariables</key>\n  <dict>\n${env}  </dict>\n`}  <key>ProcessType</key>
  <string>Background</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>${escapeXml(os.homedir())}</string>
  <key>StandardOutPath</key>
  <string>${escapeXml(path.join(logDir, 'startup.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(path.join(logDir, 'startup.err.log'))}</string>
</dict>
</plist>
`;
}

function buildSystemdUnit(options, envFilePath) {
  const command = [process.execPath, ...buildStartupArgs(options)].map((arg) => `"${systemdEscape(arg)}"`).join(' ');
  return `[Unit]
Description=PiChamber web server
After=network-online.target

[Service]
Type=simple
Environment=PICHAMBER_SYSTEMD_UNIT=${UNIT}
EnvironmentFile=-${systemdEscape(envFilePath)}
ExecStart=${command}
WorkingDirectory=${systemdUnitPath(isRootUser() ? '/root' : os.homedir())}
Restart=always
RestartSec=5

[Install]
WantedBy=${isRootUser() ? 'multi-user.target' : 'default.target'}
`;
}

function buildWindowsTask(options, envFilePath) {
  const script = [
    `$envFile=${powershellQuote(envFilePath)}`,
    `if (Test-Path $envFile) { Get-Content $envFile | ForEach-Object { if ($_ -match '^([^=]+)=(.*)$') { $v=$matches[2]; if ($v.StartsWith("'") -and $v.EndsWith("'")) { $v=$v.Substring(1,$v.Length-2).Replace("'\\''","'") }; [Environment]::SetEnvironmentVariable($matches[1], $v, 'Process') } } }`,
    `& ${powershellQuote(process.execPath)} ${buildStartupArgs(options).map(powershellQuote).join(', ')}`,
  ].join('; ');
  return `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "${script.replace(/"/g, '\\"')}"`;
}

function run(command, args, { allowFailure = false } = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
  if (result.error) {
    // As on a Linux without systemd: nothing is installed or active there.
    if (allowFailure) return { status: null, stdout: '' };
    throw result.error;
  }
  if (result.status !== 0 && !allowFailure) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(`${command} ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

const MAY_FAIL = { allowFailure: true };
const systemctl = (args, options) => run('systemctl', [...(isRootUser() ? [] : ['--user']), ...args], options);
const launchctl = (args, options) => run('/bin/launchctl', args, options);
const schtasks = (args, options) => run('schtasks.exe', args, options);
const launchDomain = () => `gui/${process.getuid()}`;

const getServiceState = () => systemctl(['is-active', UNIT], MAY_FAIL).stdout.trim() || 'inactive';

const isUserStartupServiceActive = () => process.platform === 'linux' && getServiceState() === 'active';

function restartUserStartupService() {
  systemctl(['daemon-reload']);
  systemctl(['restart', UNIT]);
}

function getStartupStatus() {
  const { platform, servicePath, scope } = getStartupServicePaths();
  if (!servicePath) return { supported: false, platform, enabled: false, servicePath };
  const status = { supported: true, platform, enabled: fs.existsSync(servicePath), active: null, servicePath };
  if (platform === 'windows') return { ...status, enabled: schtasks(['/Query', '/TN', SERVICE_ID], MAY_FAIL).status === 0 };
  if (platform !== 'linux') return status;
  const enabled = systemctl(['is-enabled', UNIT], MAY_FAIL).status === 0 || status.enabled;
  const activeState = getServiceState();
  return { ...status, enabled, active: activeState === 'active', activeState, scope };
}

/** Each installs and starts the service for the given serve options. */
const INSTALLERS = {
  macos(options, servicePath) {
    const logDir = path.join(os.homedir(), 'Library', 'Logs', 'PiChamber');
    fs.rmSync(getEnvFilePath(), { force: true });
    fs.mkdirSync(path.dirname(servicePath), { recursive: true, mode: 0o700 });
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(servicePath, buildMacosLaunchAgent(options, logDir), { mode: 0o600 });
    launchctl(['bootout', launchDomain(), servicePath], MAY_FAIL);
    launchctl(['bootstrap', launchDomain(), servicePath]);
    launchctl(['kickstart', '-k', `${launchDomain()}/${SERVICE_ID}`], MAY_FAIL);
  },
  linux(options, servicePath) {
    const envFilePath = writeEnvFile(options, systemdEnvQuote);
    fs.mkdirSync(path.dirname(servicePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(servicePath, buildSystemdUnit(options, envFilePath), { mode: 0o600 });
    systemctl(['daemon-reload']);
    systemctl(['enable', UNIT]);
    // Also starts a stopped unit, and makes a running one take new settings.
    systemctl(['restart', UNIT]);
  },
  windows(options) {
    const task = buildWindowsTask(options, writeEnvFile(options, shellQuote));
    schtasks(['/Create', '/TN', SERVICE_ID, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F', '/TR', task]);
    schtasks(['/Run', '/TN', SERVICE_ID], MAY_FAIL);
  },
};

/** The service runs on this process's own runtime, so that is checked before anything is written. */
function enableStartupService(options, { assertCurrentRuntime = assertCurrentRuntimeSupported } = {}) {
  assertCurrentRuntime();
  const { platform, servicePath } = getSupportedServicePaths();
  const { password, generated } = resolveServeUiPassword(options);
  const serveOptions = { ...options, uiPassword: password };
  assertAuthenticatedNetworkExposure(serveOptions);
  INSTALLERS[platform](serveOptions, servicePath);
  return { ...getStartupStatus(), ...(generated ? { generatedUiPassword: password } : {}) };
}

function disableStartupService() {
  const { platform, servicePath } = getSupportedServicePaths();
  fs.rmSync(getEnvFilePath(), { force: true });
  if (platform === 'windows') {
    schtasks(['/End', '/TN', SERVICE_ID], MAY_FAIL);
    schtasks(['/Delete', '/TN', SERVICE_ID, '/F'], MAY_FAIL);
    return getStartupStatus();
  }
  if (platform === 'macos') launchctl(['bootout', launchDomain(), servicePath], MAY_FAIL);
  else systemctl(['disable', '--now', UNIT], MAY_FAIL);
  fs.rmSync(servicePath, { force: true });
  if (platform === 'linux') systemctl(['daemon-reload'], MAY_FAIL);
  return getStartupStatus();
}

export {
  getStartupServicePaths,
  getStartupStatus,
  enableStartupService,
  disableStartupService,
  isUserStartupServiceActive,
  restartUserStartupService,
  formatStartupServeCommand,
};
