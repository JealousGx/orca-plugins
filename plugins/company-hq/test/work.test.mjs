import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {workCommand} from '../src/work.mjs';

const {DatabaseSync} = await import('node:sqlite').catch(() => ({}));
const sqliteTest = {skip: !DatabaseSync};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'brain-work-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const repo = join(root, 'app');
  // The pre-push hook exports GIT_DIR, which would point this command at the real repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  execFileSync('git', ['init', '-q', repo], {env, stdio: 'ignore'});
  const dataDir = join(root, 'data');
  const as = (self, {home = true} = {}) => (...args) => workCommand(args, {
    dataDir, cwd: repo,
    runner: async () => ({ok: true, result: {bots: self ? [{id: `${self}-id`, name: self, self: true, chats: {current: {home}}}] : []}}),
  });
  return {repo, root, dataDir, as, chief: as('chief'), second: as('second'), worker: as(null)};
}

const issue = 'https://github.com/example/app/issues/4';
const pr = 'https://github.com/example/app/pull/9';

test('an ask starts with every state empty and keeps its id as states are filled', sqliteTest, async t => {
  const {chief, second, worker} = fixture(t);
  const {item} = await chief('add', '--by', 'owner', '--link', issue, 'Add dark mode.\nKeep it simple.');
  assert.equal(item.id, 1);
  assert.equal(item.ask, 'Add dark mode.\nKeep it simple.');
  assert.equal(item.askedBy, 'owner');
  assert.equal(item.recordedBy, 'chief');
  assert.match(item.askedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual([item.finished, item.reviewed, item.tested, item.merged, item.live], [null, null, null, null, null]);
  assert.deepEqual(item.links, [issue]);
  assert.deepEqual(item.open, ['finished', 'reviewed', 'tested', 'merged', 'live']);

  const updated = (await second('update', '1', '--finished', 'commit abc', '--reviewed', 'review comment', '--link', pr, '--link', issue)).item;
  assert.equal(updated.finished.evidence, 'commit abc');
  assert.equal(updated.finished.by, 'second');
  assert.match(updated.finished.at, /^\d{4}-/);
  assert.deepEqual(updated.links, [issue, pr]);
  assert.deepEqual(updated.open, ['tested', 'merged', 'live']);
  assert.deepEqual((await worker('list')).items, [updated]);
  assert.deepEqual((await worker('list', '--link', pr)).items, [updated]);
});

test('open lists only asks with an empty state, and undo reopens without losing the old evidence', sqliteTest, async t => {
  const {chief, worker} = fixture(t);
  await chief('add', 'First ask.');
  await chief('add', '--at', '2026-11-30', 'Second ask.');
  await chief('update', '1', '--at', '2026-12-01', '--finished', 'a', '--reviewed', 'b', '--tested', 'clicked through it', '--merged', pr, '--live', 'd');
  assert.deepEqual((await worker('open')).items.map(i => [i.id, i.askedAt, i.askedBy]), [[2, '2026-11-30', 'chief']]);
  assert.equal((await worker('list')).items[0].tested.at, '2026-12-01');
  const reopened = (await chief('update', '1', '--undo', 'tested')).item;
  assert.equal(reopened.tested, null);
  assert.deepEqual((await worker('open')).items.map(i => i.id), [1, 2]);
  const {history} = (await worker('list', '--id', '1')).items[0];
  assert.ok(history.some(h => h.state === 'tested' && h.evidence === 'clicked through it'));
  assert.ok(history.some(h => h.state === 'tested' && h.evidence === null && h.by === 'chief'));
});

test('bad input is refused and only a Home Chat writes', sqliteTest, async t => {
  const {chief, as, worker} = fixture(t);
  assert.deepEqual(await worker('list'), {items: []});
  assert.deepEqual(await worker('open'), {items: []});
  await assert.rejects(worker('add', 'x'), /owning Orca bot/);
  await assert.rejects(as('chief', {home: false})('add', 'x'), /Home Chat/);
  await assert.rejects(chief('add', '   '), /Usage/);
  await assert.rejects(chief('add', '--link', 'not a link', 'x'), /GitHub issue or pull request/);
  await assert.rejects(chief('add', '--at', 'yesterday', 'x'), /--at/);
  await assert.rejects(chief('add', '--at', '2026-02-30', 'x'), /--at/);
  await assert.rejects(chief('update', '7', '--finished', 'a'), /No work item 7/);
  await chief('add', 'x');
  await assert.rejects(chief('update', '1'), /Usage/);
  await assert.rejects(chief('update', '1', '--finished', ' '), /Usage/);
  await assert.rejects(chief('update', '1', '--undo', 'shipped'), /Usage/);
  await assert.rejects(chief('update', '1', '--live', 'a', '--undo', 'live'), /Usage/);
  await assert.rejects(chief('delete', '1'), /Usage/);
});

test('the work CLI works without a configuration file', () => {
  const help = spawnSync(process.execPath, ['src/cli.mjs', 'work', '--help'], {encoding: 'utf8'});
  assert.equal(help.status, 0, help.stderr);
  assert.match(JSON.parse(help.stdout).usage, /work add.*work update.*work list.*work open/s);
});

test('shared writes refuse text that looks like a secret', sqliteTest, async t => {
  const {chief, worker} = fixture(t);
  const token = 'ghp_' + 'a'.repeat(36);
  await assert.rejects(chief('add', `Use ${token} for the API.`), /secret/);
  await chief('add', 'Plain ask.');
  await assert.rejects(chief('update', '1', '--finished', 'key sk-ant-' + 'b'.repeat(30)), /secret/);
  assert.equal((await worker('list')).items[0].finished, null);
});
