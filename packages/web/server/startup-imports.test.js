import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

// The desktop app imports the server on its main thread before its window can
// load, so each of these costs every launch. They load on first use instead.
const LOADED_ON_DEMAND = ['@earendil-works/', 'openai/', 'playwright-core/', 'yaml/'];

const PROBE = `
  import { registerHooks } from 'node:module';
  const loaded = [];
  registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
  await import(process.argv[1]);
  process.stdout.write(JSON.stringify(loaded), () => process.exit(0));
`;

it('importing the server loads no on-demand package', async () => {
  const entry = new URL('./index.js', import.meta.url);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', PROBE, entry.href],
    { cwd: fileURLToPath(new URL('.', import.meta.url)), maxBuffer: 8 * 1024 * 1024 },
  );
  const loaded = JSON.parse(stdout);
  expect(loaded).toContain(entry.href);
  const offenders = loaded.filter((url) => LOADED_ON_DEMAND.some((name) => url.includes(`/node_modules/${name}`)));
  expect(offenders).toEqual([]);
}, 30_000);
