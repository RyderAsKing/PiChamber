#!/usr/bin/env node
/**
 * Breaks source files on purpose, one small change at a time, and reports
 * which breaks the given tests miss and which cases catch nothing the others
 * do not. Use it before deleting tests and after rewriting them. Works on
 * copies in a temp directory; the worktree is never changed.
 *
 *   bun run test:gaps [--breaks 80] <source files...> <test files...>
 *
 * All files must belong to one package: packages/web or packages/ui.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = args.indexOf('--breaks');
const limit = flag < 0 ? 80 : Number(args.splice(flag, 2)[1]);
const files = args.map((file) => path.relative(root, path.resolve(file)));
const isTest = (file) => /\.test\.[cm]?[jt]sx?$/.test(file);
const sources = files.filter((file) => !isTest(file));
const packageDir = files[0]?.split(path.sep).slice(0, 2).join('/');
const tests = files.filter(isTest).map((file) => path.relative(packageDir, file));
if (!sources.length || !tests.length || !(limit > 0) || !['packages/web', 'packages/ui'].includes(packageDir)
  || files.some((file) => !file.startsWith(`${packageDir}/`))) {
  console.error('usage: bun run test:gaps [--breaks 80] <source files...> <test files...>  (one package: web or ui)');
  process.exit(1);
}

const swaps = [
  [/===/, '!=='], [/!==/, '==='], [/&&/, '||'], [/\|\|/, '&&'], [/\btrue\b/, 'false'], [/\bfalse\b/, 'true'],
  [/ < /, ' <= '], [/ > /, ' <= '], [/ >= /, ' < '], [/ <= /, ' > '], [/\+ 1\b/, '+ 2'], [/- 1\b/, '- 0'],
  [/^(\s*(?:\} else )?if )\(.*\) \{$/, '$1(false) {'], [/^(\s*(?:\} else )?if )\(.*\) \{$/, '$1(true) {'],
  [/^(\s*if )\(.*\) (return.*;)$/, '$1(false) $2'],
  [/^(\s*)(?:await |void )?[\w.?]+\(.*\);$/, '$1;'], [/^(\s*)[\w.[\]]+ = [^{([]*;$/, '$1;'],
];
const breaks = sources.flatMap((file) => fs.readFileSync(path.join(root, file), 'utf8').split('\n').flatMap((line, index) => {
  if (/^\s*(\/\/|\*|\/\*|import |type |export type |interface |export interface |$)/.test(line)) return [];
  return swaps.filter(([find]) => find.test(line)).map(([find, replace]) => ({ file, index, before: line, after: line.replace(find, replace) }));
}));
// An even spread, the same on every run, so two suites can be compared.
const step = Math.max(1, breaks.length / limit);
const sample = Array.from({ length: Math.min(limit, breaks.length) }, (_, index) => breaks[Math.floor(index * step)]);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-gaps-'));
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

const tracked = spawnSync('git', ['ls-files', '-co', '--exclude-standard', 'package.json', 'tsconfig*.json', 'packages/ui', 'packages/web', 'packages/electron/*.mjs'], { cwd: root, encoding: 'utf8', maxBuffer: 1e8 }).stdout.split('\n');
const createCopy = (index) => {
  const copy = path.join(temp, String(index));
  for (const file of tracked) if (file && fs.existsSync(path.join(root, file))) fs.cpSync(path.join(root, file), path.join(copy, file));
  for (const dir of ['node_modules', 'packages/ui/node_modules', 'packages/web/node_modules']) {
    if (fs.existsSync(path.join(root, dir))) fs.symlinkSync(path.join(root, dir), path.join(copy, dir));
  }
  return copy;
};

/** Case name -> passed, or null when the run hung or crashed. */
const runTests = (copy, timeout) => new Promise((resolve) => {
  const report = path.join(copy, 'report');
  fs.rmSync(report, { force: true });
  const command = packageDir === 'packages/ui'
    ? ['bun', 'test', '--isolate', '--reporter=junit', `--reporter-outfile=${report}`, ...tests]
    : ['bunx', 'vitest', 'run', '--maxWorkers=1', '--reporter=json', `--outputFile=${report}`, ...tests];
  const child = spawn(command[0], command.slice(1), { cwd: path.join(copy, packageDir), stdio: 'ignore', detached: true });
  const timer = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), timeout);
  child.on('close', (_code, signal) => {
    clearTimeout(timer);
    // A broken stop path leaves its session daemons running, outside the group.
    spawnSync('pkill', ['-9', '-f', `${copy}/`]);
    if (signal || !fs.existsSync(report)) return resolve(null);
    const text = fs.readFileSync(report, 'utf8');
    resolve(new Map(packageDir === 'packages/ui'
      ? [...text.matchAll(/<testcase name="([^"]*)" classname="([^"]*)"[^>]*?(\/?)>(\s*<failure)?/g)].map((match) => [`${match[2]} > ${match[1]}`, !match[4]])
      : JSON.parse(text).testResults.flatMap((file) => file.assertionResults.map((test) => [test.fullName, test.status !== 'failed']))));
  });
});

const copies = Array.from({ length: Math.max(1, Math.min(4, os.availableParallelism() - 1)) }, (_, index) => createCopy(index));
const startedAt = Date.now();
const baseline = await runTests(copies[0], 120_000);
const timeout = (Date.now() - startedAt) * 3 + 3_000;
if (!baseline?.size || [...baseline.values()].includes(false)) {
  console.error('The tests must pass before anything is broken.');
  process.exit(1);
}

const queue = [...sample];
await Promise.all(copies.map(async (copy) => {
  for (let item = queue.shift(); item; item = queue.shift()) {
    const target = path.join(copy, item.file);
    const original = fs.readFileSync(target, 'utf8');
    const lines = original.split('\n');
    lines[item.index] = item.after;
    fs.writeFileSync(target, lines.join('\n'));
    const result = await runTests(copy, timeout);
    item.caughtBy = result && [...baseline.keys()].filter((name) => result.get(name) !== true);
    fs.writeFileSync(target, original);
  }
}));

const missed = sample.filter((item) => item.caughtBy?.length === 0);
const useful = new Set();
let open = sample.filter((item) => item.caughtBy?.length);
while (open.length) {
  const counts = new Map();
  for (const item of open) for (const name of item.caughtBy) counts.set(name, (counts.get(name) ?? 0) + 1);
  const [best] = [...counts].reduce((top, entry) => (entry[1] > top[1] ? entry : top));
  useful.add(best);
  open = open.filter((item) => !item.caughtBy.includes(best));
}
console.log(`Missed (some are harmless changes):`);
for (const item of missed) console.log(`  ${item.file}:${item.index + 1}  ${item.before.trim().slice(0, 90)}  ->  ${item.after.trim().slice(0, 60)}`);
console.log(`\nCaught nothing the other cases did not (read before deleting):`);
for (const name of baseline.keys()) if (!useful.has(name)) console.log(`  ${name}`);
console.log(`\n${sample.length - missed.length} of ${sample.length} breaks caught by ${baseline.size} cases; ${useful.size} cases catch all of them.`);
