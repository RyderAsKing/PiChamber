const TERMINAL_SHELL_IDS = ['bash', 'zsh', 'sh', 'fish', 'pwsh', 'powershell', 'cmd', 'dash', 'ksh', 'nu'];
const TERMINAL_SHELL_ID_SET = new Set(TERMINAL_SHELL_IDS);

export const normalizeTerminalShell = (value) => {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return normalized === 'auto' || TERMINAL_SHELL_ID_SET.has(normalized) ? normalized : null;
};

export const shellIdFromPath = (value) => {
  const id = value.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
  return TERMINAL_SHELL_ID_SET.has(id) ? id : null;
};

const SHELL_LABELS = { pwsh: 'PowerShell', powershell: 'Windows PowerShell', cmd: 'Command Prompt' };
const shellLabel = (id) => SHELL_LABELS[id] ?? id;

export const getTerminalShellLoginArgs = (executable, platform = process.platform) => {
  const id = shellIdFromPath(executable);
  if (id === 'bash' || id === 'zsh' || id === 'ksh') return ['-l'];
  if (id === 'fish' || id === 'nu') return ['--login'];
  if (id === 'pwsh' && platform !== 'win32') return ['-Login'];
  return null;
};

// Other shells turn bracketed paste on at their prompt, which says that they
// wait for a line. Command Prompt and PowerShell do not, so their prompt ends in
// a mark of PiChamber's own: no terminal shows it, and no prompt theme prints it.
const PROMPT_MARK = ']7373;prompt';
const COMMAND_PROMPT_MARK = `$e${PROMPT_MARK}$e\\`;
const POWERSHELL_SETUP = [
  // The prompt a profile set goes first, as it may show how the last command ended.
  '$global:__pichamberPrompt = $function:prompt',
  `function global:prompt { $text = & $global:__pichamberPrompt; ($text -join '') + [char]27 + '${PROMPT_MARK}' + [char]27 + [char]92 }`,
  // A project action ends its lines in \n, as does Linux what is typed while
  // PowerShell starts. PowerShell reads that as Ctrl+Enter and would not run them.
  'if (Get-Module PSReadLine) { Set-PSReadLineKeyHandler -Chord Ctrl+Enter -Function AcceptLine }',
].join('; ');

/** What to start a shell with, so that it tells when it is at its prompt. */
export const getPromptMarkSetup = (executable, env) => {
  const id = shellIdFromPath(executable);
  if (id === 'pwsh' || id === 'powershell') return { args: ['-NoExit', '-Command', POWERSHELL_SETUP], env: {} };
  if (id !== 'cmd') return { args: [], env: {} };
  const name = Object.keys(env).find((key) => key.toUpperCase() === 'PROMPT') ?? 'PROMPT';
  const prompt = env[name] || '$P$G';
  return { args: [], env: { [name]: prompt.includes(PROMPT_MARK) ? prompt : `${prompt}${COMMAND_PROMPT_MARK}` } };
};

/** `findExecutable` looks a bare name up on PATH; candidates that are paths are used as they are. */
export const createTerminalShellResolver = ({ fs, path, findExecutable, isExecutable, platform = process.platform, env = process.env }) => {
  const resolveExecutable = (candidate) => {
    if (!candidate) return null;
    if (!/[\\/]/.test(candidate)) return findExecutable(candidate);
    return isExecutable(candidate) ? candidate : null;
  };

  const defaultCandidates = () => platform === 'win32'
    ? [
        env.PICHAMBER_TERMINAL_SHELL,
        env.SHELL,
        env.ComSpec,
        path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        'pwsh.exe',
        'powershell.exe',
        'cmd.exe',
      ]
    : [env.PICHAMBER_TERMINAL_SHELL, env.SHELL, '/bin/zsh', '/bin/bash', '/bin/sh', 'zsh', 'bash', 'sh'];

  const resolveCandidates = (candidates) => [...new Set(candidates.map(resolveExecutable).filter(Boolean))];

  const list = async () => {
    let configuredShells = [];
    if (platform !== 'win32') {
      try {
        const contents = await fs.promises.readFile('/etc/shells', 'utf8');
        configuredShells = contents
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('#'));
      } catch {
        // PATH and platform defaults below remain authoritative fallbacks.
      }
    }

    const candidates = platform === 'win32'
      ? [...defaultCandidates(), ...TERMINAL_SHELL_IDS]
      : [env.PICHAMBER_TERMINAL_SHELL, env.SHELL, ...configuredShells, ...TERMINAL_SHELL_IDS, '/bin/zsh', '/bin/bash', '/bin/sh'];
    const autoExecutable = resolveCandidates(defaultCandidates())[0] ?? null;
    const byId = new Map([
      ['auto', {
        id: 'auto',
        name: 'Auto',
        executable: autoExecutable,
        supportsLogin: Boolean(autoExecutable && getTerminalShellLoginArgs(autoExecutable, platform)),
      }],
    ]);
    for (const executable of resolveCandidates(candidates)) {
      const id = shellIdFromPath(executable);
      if (id && !byId.has(id)) {
        byId.set(id, { id, name: shellLabel(id), executable, supportsLogin: Boolean(getTerminalShellLoginArgs(executable, platform)) });
      }
    }
    return [...byId.values()];
  };

  const resolve = async (preference) => {
    const normalized = normalizeTerminalShell(preference ?? 'auto');
    if (!normalized) throw new Error('Invalid terminal shell');
    if (normalized === 'auto') return { id: 'auto', executables: resolveCandidates(defaultCandidates()) };
    const selected = (await list()).find((shell) => shell.id === normalized);
    if (!selected) throw new Error(`Terminal shell "${normalized}" is not available`);
    return { id: selected.id, executables: [selected.executable] };
  };

  return { list, resolve };
};
