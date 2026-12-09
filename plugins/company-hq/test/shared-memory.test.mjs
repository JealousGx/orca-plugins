import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile, execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {memoryCommand} from '../src/memory.mjs';

const {DatabaseSync} = await import('node:sqlite').catch(() => ({}));
const sqliteTest = {skip: !DatabaseSync};

// The pre-push hook exports GIT_DIR, which would point these commands at the real repository.
function git(...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    {env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'brain-shared-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const botsDir = join(root, 'bots');
  const dataDir = join(root, 'data');
  const outside = join(root, 'outside');
  for (const dir of [botsDir, outside]) mkdirSync(dir);
  for (const name of ['chief', 'second']) {
    mkdirSync(join(botsDir, name));
    writeFileSync(join(botsDir, name, 'bot.json'), JSON.stringify({id: `${name}-id`}));
  }
  function createRepo(name) {
    const path = join(root, name);
    git('init', '-q', path);
    git('-C', path, 'commit', '-q', '--allow-empty', '-m', 'init');
    return path;
  }
  const repo = createRepo('app');
  const as = (self, {home = true, cwd = repo} = {}) => (...args) => memoryCommand(args, {
    botsDir, dataDir, cwd,
    runner: async () => ({ok: true, result: {bots: ['chief', 'second'].map(name => (
      {id: `${name}-id`, name, self: name === self, chats: {current: {home}}}))}}),
  });
  return {root, botsDir, dataDir, outside, repo, createRepo, as, chief: as('chief'), second: as('second'), worker: as(null)};
}

const brief = result => result.facts.map(({level, fact, addedBy}) => [level, fact, addedBy]);

test('every worktree of a repo shares one project store, outside the repo', sqliteTest, async t => {
  const {root, repo, dataDir, createRepo, as, chief} = fixture(t);
  const added = await chief('add', '--project', 'Tests run with npm test.');
  assert.equal(added.level, 'project');
  assert.equal(added.addedBy, 'chief');
  assert.match(added.addedAt, /^\d{4}-\d{2}-\d{2}T/);
  const tree = join(root, 'tree');
  git('-C', repo, 'worktree', 'add', '-q', tree);
  assert.deepEqual(brief(await as(null, {cwd: tree})('find', '--project')), [['project', 'Tests run with npm test.', 'chief']]);
  assert.deepEqual(brief(await as(null, {cwd: createRepo('other')})('find', '--project')), []);
  assert.equal(readdirSync(join(dataDir, 'projects')).length, 1);
  assert.equal(git('-C', repo, 'status', '--porcelain'), '');
});

test('clones of one hosted origin share a project, and --repo names it from elsewhere', sqliteTest, async t => {
  const {createRepo, as, outside} = fixture(t);
  const [https, ssh] = [createRepo('https'), createRepo('ssh')];
  git('-C', https, 'remote', 'add', 'origin', 'https://github.com/Example/Tool.git');
  git('-C', ssh, 'remote', 'add', 'origin', 'git@github.com:example/tool.git');
  const home = as('chief', {cwd: outside});
  await home('add', '--project', '--repo', https, 'Deploys need a tag.');
  assert.deepEqual(brief(await home('find', '--repo', ssh, '--project', 'tag')), [['project', 'Deploys need a tag.', 'chief']]);
  await assert.rejects(home('add', '--project', 'No repo here.'), /Git checkout/);
  await assert.rejects(home('add', '--repo', https, 'Meant for the project.'), /Usage/);
  await assert.rejects(home('add', '--project', '--company', 'Both.'), /Usage/);
});

test('find with no flag labels bot, project and company facts', sqliteTest, async t => {
  const {as, outside, chief, second, worker} = fixture(t);
  await chief('add', 'Exporter: my own note.');
  await second('add', 'Exporter: private to second.');
  await second('add', '--project', 'Exporter: project rule.');
  await second('add', '--company', 'Exporter: company rule.');
  await second('add', '--company', 'Unrelated.');
  const mine = await chief('find', 'exporter');
  assert.deepEqual(mine.searched, ['bot', 'project', 'company']);
  assert.deepEqual(brief(mine), [
    ['bot', 'Exporter: my own note.', undefined],
    ['project', 'Exporter: project rule.', 'second'],
    ['company', 'Exporter: company rule.', 'second'],
  ]);
  const fromWorker = await worker('find', 'exporter');
  assert.deepEqual(fromWorker.searched, ['project', 'company']);
  assert.deepEqual(brief(fromWorker), brief(mine).slice(1));
  assert.deepEqual((await as('chief', {cwd: outside})('find', 'exporter')).searched, ['bot', 'company']);
});

test('shared levels leave MEMORY.md alone and only a Home Chat writes them', sqliteTest, async t => {
  const {botsDir, dataDir, as, worker} = fixture(t);
  for (const level of ['--project', '--company']) {
    await assert.rejects(worker('add', level, 'A suggestion.'), /owning Orca bot/);
    await assert.rejects(as('chief', {home: false})('add', level, 'A suggestion.'), /Home Chat/);
  }
  assert.equal(existsSync(dataDir), false);
  await as('chief')('add', '--company', 'Shared.');
  assert.deepEqual(readdirSync(join(botsDir, 'chief')), ['bot.json']);
});

test('only the bot that added a shared fact can forget it', sqliteTest, async t => {
  const {chief, second, worker} = fixture(t);
  for (const level of ['--project', '--company']) {
    const fact = `Chief said so ${level}`;
    await chief('add', level, fact);
    assert.equal((await second('add', level, fact)).addedBy, 'chief');
    await assert.rejects(second('forget', level, fact), /Only chief/);
    await assert.rejects(worker('forget', level, fact), /owning Orca bot/);
    assert.equal((await worker('find', level)).facts.length, 1);
    assert.deepEqual(await chief('forget', level, fact), {level: level.slice(2), fact, forgotten: true});
    assert.deepEqual((await chief('find', level)).facts, []);
    assert.equal((await chief('forget', level, fact)).forgotten, false);
  }
});

test('concurrent processes adding shared facts lose none', sqliteTest, async t => {
  const {botsDir, dataDir, repo, worker} = fixture(t);
  const script = `
    const {memoryCommand} = await import(process.argv[1]);
    const [botsDir, dataDir, cwd, level, fact] = process.argv.slice(2);
    const runner = async () => ({ok: true, result: {bots: [{id: 'chief-id', name: 'chief', self: true, chats: {current: {home: true}}}]}});
    await memoryCommand(['add', level, fact], {botsDir, dataDir, cwd, runner});
  `;
  const module = pathToFileURL(join(process.cwd(), 'src/memory.mjs')).href;
  const facts = Array.from({length: 8}, (_, i) => `Writer ${i}`);
  await Promise.all(['--project', '--company'].flatMap(level => facts.map(fact => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', script, module, botsDir, dataDir, repo, level, fact],
      {timeout: 20000}, (error, stdout, stderr) => error ? reject(Error(stderr)) : resolve());
  }))));
  for (const level of ['--project', '--company']) {
    assert.deepEqual((await worker('find', level)).facts.map(f => f.fact).sort(), facts);
  }
});

test('shared facts refuse text that looks like a secret', sqliteTest, async t => {
  const {chief, worker} = fixture(t);
  await assert.rejects(chief('add', '--company', 'AWS key AKIA' + 'B'.repeat(16)), /secret/);
  await assert.rejects(chief('add', '--company', 'password: hunter2hunter2'), /secret/);
  assert.deepEqual((await worker('find', '--company')).facts, []);
});
