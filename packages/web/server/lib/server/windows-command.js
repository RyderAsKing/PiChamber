// cmd.exe expands %VAR% (and !VAR! when the registry turns delayed expansion
// on, which /d does not undo) and treats quotes specially even inside a quoted
// token, so an argument carrying one of these is refused, not escaped.
const UNSAFE_FOR_CMD = /["%!\r\n\0]/;

/**
 * What to spawn for a command that can be a .cmd file on Windows, as npm, pnpm
 * and Yarn are. Node cannot find those without a shell and refuses to run them
 * directly (CVE-2024-27980), so they go through `cmd.exe /d /s /c` with every
 * token quoted. An .exe and every POSIX command run as they are. Null when a
 * token cannot be quoted safely.
 */
export function toSpawnable(command, args, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32' || /\.exe$/i.test(command)) return { command, args };
  const tokens = [command, ...args];
  if (tokens.some((token) => !token || UNSAFE_FOR_CMD.test(token))) return null;
  return {
    command: env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${tokens.map((token) => `"${token}"`).join(' ')}"`],
    options: { windowsVerbatimArguments: true },
  };
}
