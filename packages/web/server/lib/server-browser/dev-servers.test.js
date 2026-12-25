import express from 'express';
import { expect, it } from 'vitest';

import { serve } from '../http.test-kit.js';
import { createDevServerFinder } from './dev-servers.js';

// A made-up machine: a table of listening ports, and the processes behind them.
const listening = (address, port, inode, state = '0A') => `0: ${address}:${port.toString(16).padStart(4, '0').toUpperCase()} 0:0 ${state} 0:0 0:0 0 1000 0 ${inode} 1`;
const table = (...rows) => ['sl local_address rem_address st', ...rows].join('\n');
const linux = ({ files = {}, links = {}, folders = {} }) => {
  const from = (entries) => async (name) => {
    if (name in entries) return entries[name];
    throw new Error('ENOENT');
  };
  return { platform: 'linux', readFile: from(files), readlink: from(links), readdir: from(folders), ownPid: 1 };
};
const V4 = { loopback: '0100007F', any: '00000000', lan: '0100A8C0' };
const V6 = { loopback: '00000000000000000000000001000000', mapped: '0000000000000000FFFF00000100007F', public: 'B80D0120000000000000000001000000' };

it("lists the server's own web servers, the project's first", async () => {
  const probed = [];
  const finder = createDevServerFinder({
    ...linux({
      files: {
        '/proc/net/tcp': table(
          listening(V4.any, 3000, 12),
          listening(V4.loopback, 5173, 11),
          listening(V4.any, 6379, 13), // not HTTP
          listening(V4.any, 22, 14), // a system port
          listening(V4.any, 10000, 15), // PiChamber's own port
          listening(V4.any, 10001, 16), // PiChamber's own process
          listening(V4.lan, 8080, 17), // not reachable on loopback
          listening(V4.loopback, 8081, 18, '01'), // a connection, not a listener
        ),
        '/proc/net/tcp6': table(listening(V6.loopback, 5173, 21), listening(V6.loopback, 9000, 22), listening(V6.mapped, 9001, 23), listening(V6.public, 9002, 24)),
        '/proc/50/comm': 'MainThread\n',
        '/proc/60/comm': 'python3\n',
      },
      links: {
        '/proc/50/fd/3': 'socket:[11]', '/proc/50/exe': '/usr/bin/node', '/proc/50/cwd': '/repo/app/web',
        '/proc/60/fd/4': 'socket:[12]', '/proc/60/cwd': '/tmp',
        '/proc/1/fd/5': 'socket:[16]',
      },
      folders: { '/proc': ['1', '50', '60', 'self'], '/proc/1/fd': ['5'], '/proc/50/fd': ['3'], '/proc/60/fd': ['4'] },
    }),
    probe: async ({ host, port }) => {
      probed.push(`${host}:${port}`);
      return port === 6379 ? undefined : (port === 5173 ? 'Vite App' : null);
    },
  });
  const other = (port, process = null) => ({ url: `http://localhost:${port}/`, port, title: null, process, inProject: false });
  expect(await finder.find({ directory: '/repo/app', excludePorts: [10000] })).toEqual({
    supported: true,
    servers: [{ url: 'http://localhost:5173/', port: 5173, title: 'Vite App', process: 'node', inProject: true }, other(3000, 'python3'), other(9000), other(9001)],
  });
  expect(probed.sort()).toEqual(['127.0.0.1:10000', '127.0.0.1:3000', '127.0.0.1:5173', '127.0.0.1:6379', '127.0.0.1:9001', '::1:9000']);
});

it('reads them from lsof on macOS, and says other systems are unsupported', async () => {
  const execFile = async (_file, args) => (args.includes('cwd')
    ? 'p101\nfcwd\nn/Users/me/app\n'
    : 'p101\ncnode\nn*:5173\nn[::1]:5173\nn[::]:6001\np202\ncpostgres\nn10.0.0.2:5432\n');
  const finder = createDevServerFinder({ platform: 'darwin', execFile, probe: async () => 'App' });
  expect((await finder.find({ directory: '/Users/me/app' })).servers).toEqual([
    { url: 'http://localhost:5173/', port: 5173, title: 'App', process: 'node', inProject: true },
    { url: 'http://localhost:6001/', port: 6001, title: 'App', process: 'node', inProject: true },
  ]);
  expect(await createDevServerFinder({ platform: 'win32' }).find()).toEqual({ supported: false, servers: [] });
});

it('reads titles from the servers themselves, and scans again only after a few seconds', async () => {
  let requests = 0;
  const app = express().get('/', (_req, res) => {
    requests += 1;
    res.send('<!doctype html><!-- <title>old</title> --><script>// the <title>\nx();</script><title>\n Tom &amp; Jerry </title><p>hi</p>');
  });
  const port = Number(new URL(await serve(app)).port);
  let time = 0;
  const finder = createDevServerFinder({ ...linux({ files: { '/proc/net/tcp': table(listening(V4.loopback, port, 1)) } }), now: () => time });
  for (const at of [0, 2_000, 10_000]) {
    time = at;
    expect((await finder.find()).servers).toEqual([{ url: `http://localhost:${port}/`, port, title: 'Tom & Jerry', process: null, inProject: false }]);
  }
  expect(requests).toBe(2);
});
