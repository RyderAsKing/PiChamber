// Finding and launching other apps on Windows.

import { app, shell } from 'electron';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { launchDetached } from './process-launch.mjs';

const EXECUTABLES_BY_APP_ID = {
  terminal: ['wt.exe', 'WindowsTerminal.exe'],
  vscode: ['code.exe', 'code.cmd'],
  cursor: ['cursor.exe', 'cursor.cmd'],
  vscodium: ['codium.exe', 'codium.cmd'],
  windsurf: ['windsurf.exe', 'windsurf.cmd'],
  zed: ['zed.exe', 'zed.cmd'],
  'visual-studio': ['devenv.exe'],
  'sublime-text': ['subl.exe', 'sublime_text.exe'],
};

const APP_ID_BY_NAME = {
  finder: 'finder',
  'file explorer': 'finder',
  terminal: 'terminal',
  'windows terminal': 'terminal',
  'visual studio code': 'vscode',
  cursor: 'cursor',
  vscodium: 'vscodium',
  windsurf: 'windsurf',
  zed: 'zed',
  'visual studio': 'visual-studio',
  'sublime text': 'sublime-text',
};

const isScript = (program) => /\.(?:cmd|bat)$/i.test(program);
const firstExisting = (candidates) => candidates.find((candidate) => fs.existsSync(candidate)) || null;

const firstOutputLine = (program, args) => {
  const { status, stdout } = spawnSync(program, args, { encoding: 'utf8', windowsHide: true });
  if (status !== 0) return null;
  return stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || null;
};

const where = (program) => firstOutputLine('where.exe', [program]);

const firstOnPath = (programs) => {
  for (const program of programs) {
    const found = where(program);
    if (found) return found;
  }
  return null;
};

/** Executable of an app: its known names, else its display name. */
const findExecutables = (appId, appName) => {
  const known = firstOnPath(EXECUTABLES_BY_APP_ID[appId] || []);
  const named = appId === 'terminal' ? null : where(`${appName.replace(/\s+/g, '')}.exe`);
  return [...new Set([known, named].filter(Boolean))];
};

// --- Icons --------------------------------------------------------------------

// The Store package holds a clean logo; `wt.exe` is only an alias without one.
const findTerminalPackage = () => {
  const powershell = firstOnPath(['powershell.exe', 'pwsh.exe']);
  const installed = powershell && firstOutputLine(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '$packages = @(' +
    'Get-AppxPackage -Name Microsoft.WindowsTerminal -ErrorAction SilentlyContinue;' +
    'Get-AppxPackage -Name Microsoft.WindowsTerminalPreview -ErrorAction SilentlyContinue' +
    ') | Where-Object { $_.InstallLocation } | Sort-Object Version -Descending; ' +
    'if ($packages) { $packages[0].InstallLocation }',
  ]);
  if (installed && fs.existsSync(installed)) return installed;

  for (const root of new Set([process.env.ProgramW6432, process.env.ProgramFiles, 'C:\\Program Files'].filter(Boolean))) {
    const windowsApps = path.join(root, 'WindowsApps');
    let names;
    try {
      names = fs.readdirSync(windowsApps);
    } catch {
      continue;
    }
    const packages = names
      .filter((name) => /^Microsoft\.WindowsTerminal(?:Preview)?_.*__8wekyb3d8bbwe$/i.test(name))
      .sort()
      .reverse();
    const selected = packages.find((name) => /^Microsoft\.WindowsTerminal_/i.test(name)) || packages[0];
    if (selected) return path.join(windowsApps, selected);
  }
  return null;
};

/** The program a `.cmd` launcher starts, which carries the icon. */
const scriptTarget = (scriptPath) => {
  try {
    const matches = fs.readFileSync(scriptPath, 'utf8')
      .matchAll(/(?:%~dp0|\.\.[\\/]|[A-Za-z]:[\\/])[^"'\r\n]*?\.exe/gi);
    return firstExisting([...matches].map(([match]) => (
      path.resolve(path.dirname(scriptPath), match.replace(/^%~dp0[\\/]?/i, '').trim())
    )));
  } catch {
    return null;
  }
};

const fileIcon = async (filePath) => {
  if (!filePath) return null;
  try {
    const image = await app.getFileIcon(filePath, { size: 'normal' });
    return image.isEmpty() ? null : image.toDataURL();
  } catch {
    return null;
  }
};

const terminalIcon = async (executable) => {
  const packagePath = findTerminalPackage();
  if (!packagePath) return fileIcon(executable);
  const logo = firstExisting([
    'Square44x44Logo.targetsize-96_altform-unplated.png',
    'Square44x44Logo.targetsize-96.png',
    'StoreLogo.scale-200.png',
    'StoreLogo.scale-100.png',
  ].map((name) => path.join(packagePath, 'Images', name)));
  if (logo) return `data:image/png;base64,${fs.readFileSync(logo, 'base64')}`;
  return fileIcon(firstExisting([path.join(packagePath, 'WindowsTerminal.exe')]) || executable);
};

const findApp = async (name) => {
  const appId = APP_ID_BY_NAME[name.toLowerCase()];
  if (appId === 'finder') {
    return { name, iconDataUrl: await fileIcon(path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe')) };
  }
  const [executable] = findExecutables(appId, name);
  if (!executable) return null;
  if (appId === 'terminal') return { name, iconDataUrl: await terminalIcon(executable) };
  const iconSource = isScript(executable) ? scriptTarget(executable) || executable : executable;
  return { name, iconDataUrl: await fileIcon(iconSource) };
};

export const findWindowsApps = async (names) => {
  const apps = [];
  for (const name of names) {
    const found = await findApp(name);
    if (found) apps.push(found);
  }
  return apps;
};

// --- Launching ----------------------------------------------------------------

const quote = (value) => `"${value.replace(/"/g, '""')}"`;
const commandPrompt = () => process.env.ComSpec || 'cmd.exe';

const launchThroughCommandPrompt = (prefix, program, args) => launchDetached(
  commandPrompt(),
  ['/d', '/s', '/c', [...prefix, quote(program), ...args.map(quote)].join(' ')],
  { windowsVerbatimArguments: true },
);

// Command scripts only run through cmd.exe.
const launcher = (program, args) => ({
  label: program,
  launch: () => isScript(program)
    ? launchThroughCommandPrompt(['call'], program, args)
    : launchDetached(program, args),
});

// `start` gives a shell its own console window.
const consoleLauncher = (program, args) => ({
  label: program,
  launch: () => launchThroughCommandPrompt(['start', '""'], program, args),
});

const terminalLaunchers = (directory) => {
  // Single quotes keep PowerShell from evaluating `$(…)` in a folder name.
  const literalPath = `'${directory.replace(/'/g, "''")}'`;
  const terminal = firstOnPath(EXECUTABLES_BY_APP_ID.terminal);
  const powershell = firstOnPath(['pwsh.exe', 'powershell.exe']);
  return [
    ...(terminal ? [launcher(terminal, ['-d', directory])] : []),
    ...(powershell
      ? [consoleLauncher(powershell, ['-NoExit', '-Command', `Set-Location -LiteralPath ${literalPath}`])]
      : []),
    consoleLauncher(commandPrompt(), ['/k', 'cd', '/d', directory]),
  ];
};

const openFolder = async (directory) => {
  const error = await shell.openPath(directory);
  if (error) throw new Error(error);
};

/** Ways to open a path in an app, best first. */
export const windowsLaunchers = ({ targetPath, targetKind, appId, appName }) => {
  const isFile = targetKind === 'file';
  if (appId === 'finder') {
    return [isFile
      ? launcher('explorer.exe', ['/select,', targetPath])
      : { label: 'explorer.exe', launch: () => openFolder(targetPath) }];
  }
  if (appId === 'terminal') return terminalLaunchers(isFile ? path.dirname(targetPath) : targetPath);
  // The command-line launcher hands over to a running editor, so it goes first.
  const cliName = EXECUTABLES_BY_APP_ID[appId]?.find(isScript);
  const cli = cliName && where(cliName);
  return [...new Set([cli, ...findExecutables(appId, appName)].filter(Boolean))]
    .map((program) => launcher(program, [targetPath]));
};
