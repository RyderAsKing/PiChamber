import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import type { ProjectAction } from './pichamberConfig';
import { runtimeFetch } from './runtime-fetch';

const SCRIPT_NAMES = [/^dev(:.*)?$/i, /^start(:.*)?$/i, /^preview(:.*)?$/i, /^serve(:.*)?$/i, /^develop(:.*)?$/i];

const RUN_SCRIPT = { npm: 'npm run', yarn: 'yarn', pnpm: 'pnpm', bun: 'bun run --shell=bun' };
type PackageManager = keyof typeof RUN_SCRIPT;

const LOCKFILES: Array<[string, PackageManager]> = [
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
];

const freePort = async (): Promise<number> => {
  const answer = await runtimeFetch('/api/system/free-port', { cache: 'no-store' })
    .then((response): Promise<{ port?: unknown }> => response.json())
    .catch(() => null);
  return typeof answer?.port === 'number' && answer.port > 0 ? answer.port : 8000;
};

const readPackage = (content: string): { packageManager?: unknown; scripts?: unknown } => {
  try {
    return Object(JSON.parse(content));
  } catch {
    return {};
  }
};

/**
 * The command that starts a folder's development server: the first action that
 * looks like one, else a `package.json` script, else a file server for a folder
 * with an `index.html`. `openUrl` is its address when that is known beforehand.
 */
export const findDevServer = async (directory: string, actions: ProjectAction[]): Promise<{ command: string; openUrl?: string } | null> => {
  const action = actions.find(({ name, command }) => /dev|start|preview|serve/i.test(`${name} ${command}`));
  if (action) return action;

  const files = getRegisteredRuntimeAPIs()?.files;
  if (!files) return null;
  const names = new Set((await files.listDirectory(directory)).entries.map(({ name }) => name));

  if (names.has('package.json')) {
    const { packageManager, scripts } = readPackage((await files.readFile(`${directory}/package.json`, { directory })).content);
    const scriptNames = Object.keys(Object(scripts));
    const script = SCRIPT_NAMES.flatMap((pattern) => scriptNames.find((name) => pattern.test(name)) ?? [])[0];
    if (script) {
      const declared = String(packageManager ?? '').toLowerCase().split('@')[0];
      const manager = Object.hasOwn(RUN_SCRIPT, declared)
        ? declared as PackageManager
        : LOCKFILES.find(([name]) => names.has(name))?.[1] ?? 'npm';
      return { command: `${RUN_SCRIPT[manager]} ${script}` };
    }
  }

  if (!names.has('index.html')) return null;
  const port = await freePort();
  return { command: `python3 -m http.server ${port}`, openUrl: `http://127.0.0.1:${port}/` };
};
