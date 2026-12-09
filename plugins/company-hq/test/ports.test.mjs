import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile, spawnSync} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {portCommand} from '../src/ports.mjs';

const {DatabaseSync} = await import('node:sqlite').catch(() => ({}));
const sqliteTest = {skip: !DatabaseSync};
const usage = /Usage: port </;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'brain-ports-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const home = join(root, 'home');
  const dbPath = join(home, '.orca', 'bot-brain', 'ports.db');
  const workspace = name => {
    const path = join(root, 'workspaces', name);
    mkdirSync(path, {recursive: true});
    return path;
  };
  const port = (base, path) => portCommand([String(base), path], {dbPath});
  return {root, home, dbPath, workspace, port};
}

test('a workspace keeps one port across calls, symlinks and bases', sqliteTest, async t => {
  const {root, workspace, port} = fixture(t);
  const app = workspace('app');
  const link = join(root, 'app-link');
  symlinkSync(app, link);
  assert.equal(await port(3000, app), 3001);
  assert.equal(await port(3000, app), 3001);
  assert.equal(await port(3000, link), 3001);
  assert.equal(await port(4000, app), 4001);
});

test('live workspaces get different numbers, so their ports differ for each base', sqliteTest, async t => {
  const {workspace, port} = fixture(t);
  const ports = [];
  for (const name of ['a', 'b', 'c']) ports.push(await port(3000, workspace(name)));
  assert.deepEqual(ports, [3001, 3002, 3003]);
  assert.deepEqual([await port(4000, workspace('b')), await port(4000, workspace('c'))], [4002, 4003]);
});

test('simultaneous calls from separate processes get distinct ports, and repeats match', sqliteTest, async t => {
  const {home, workspace} = fixture(t);
  const folders = Array.from({length: 12}, (_, i) => workspace(`w${i}`));
  const requests = [...folders, ...folders.slice(0, 4)];
  const run = path => new Promise((resolve, reject) => {
    execFile(process.execPath, ['src/cli.mjs', 'port', '3000', path],
      {env: {...process.env, HOME: home}, timeout: 20000},
      (error, stdout, stderr) => error ? reject(Object.assign(error, {stderr})) : resolve(Number(stdout)));
  });
  const ports = await Promise.all(requests.map(run));
  const first = ports.slice(0, 12);
  assert.equal(new Set(first).size, 12);
  assert.deepEqual(ports.slice(12), first.slice(0, 4));
  assert.deepEqual([...first].sort((a, b) => a - b), Array.from({length: 12}, (_, i) => 3001 + i));
});

test('a workspace whose folder is gone frees its number for reuse', sqliteTest, async t => {
  const {workspace, port} = fixture(t);
  const a = workspace('a'), b = workspace('b');
  assert.equal(await port(3000, a), 3001);
  assert.equal(await port(3000, b), 3002);
  rmSync(a, {recursive: true, force: true});
  assert.equal(await port(3000, workspace('c')), 3001);
  assert.equal(await port(3000, b), 3002);
  mkdirSync(a);
  assert.equal(await port(3000, a), 3003);
});

test('at most 99 live workspaces get numbers, and the 100th is refused', sqliteTest, async t => {
  const {workspace, port} = fixture(t);
  const ports = [];
  for (let i = 0; i < 99; i++) ports.push(await port(3000, workspace(`w${i}`)));
  assert.equal(new Set(ports).size, 99);
  assert.equal(Math.min(...ports), 3001);
  assert.equal(Math.max(...ports), 3099);
  await assert.rejects(port(3000, workspace('overflow')), /No free workspace number from 1 to 99/);
});

test('the base must leave room for every number below 65536', sqliteTest, async t => {
  const {workspace, port} = fixture(t);
  assert.equal(await port(65436, workspace('top')), 65437);
  await assert.rejects(port(65437, workspace('over')), /Base port must be from 1024 to 65436/);
  await assert.rejects(port(1023, workspace('low')), /Base port must be from 1024 to 65436/);
});

test('bad arguments are refused before any port is assigned', sqliteTest, async t => {
  const {workspace, dbPath} = fixture(t);
  const app = workspace('app');
  const file = join(app, 'README.md');
  writeFileSync(file, 'x');
  await assert.rejects(portCommand([], {dbPath}), usage);
  await assert.rejects(portCommand(['3000'], {dbPath}), usage);
  await assert.rejects(portCommand(['3000', app, 'extra'], {dbPath}), usage);
  await assert.rejects(portCommand(['3k', app], {dbPath}), usage);
  await assert.rejects(portCommand(['3000', join(app, 'missing')], {dbPath}), /Workspace folder not found/);
  await assert.rejects(portCommand(['3000', file], {dbPath}), /Workspace is not a folder/);
  assert.equal(existsSync(dbPath), false);
});

test('a registered folder that cannot be checked keeps its number', {skip: !DatabaseSync || process.getuid?.() === 0}, async t => {
  const {root, workspace, port} = fixture(t);
  const locked = join(root, 'locked');
  const a = join(locked, 'a');
  mkdirSync(a, {recursive: true});
  assert.equal(await port(3000, a), 3001);
  chmodSync(locked, 0o000);
  try {
    assert.equal(await port(3000, workspace('b')), 3002);
  } finally {
    chmodSync(locked, 0o755);
  }
  assert.equal(await port(3000, a), 3001);
});

test('the command prints only the port and uses the home folder registry by default', sqliteTest, async t => {
  const {home, workspace, dbPath} = fixture(t);
  const app = workspace('app');
  const run = (...args) => spawnSync(process.execPath, ['src/cli.mjs', 'port', ...args],
    {encoding: 'utf8', env: {...process.env, HOME: home}});
  const first = run('3000', app);
  assert.equal(first.status, 0);
  assert.equal(first.stdout, '3001\n');
  assert.equal(run('3000', app).stdout, '3001\n');
  assert.equal(existsSync(dbPath), true);
  const missing = run('3000', join(app, 'missing'));
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /Workspace folder not found/);
});
