import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {projectsCommand} from '../src/projects.mjs';

const {DatabaseSync} = await import('node:sqlite').catch(() => ({}));
const sqliteTest = {skip: !DatabaseSync};

// A synthetic project list. No real project data is committed.
const listText = `# Projects

| Project | Repo | Manager | Priority | State |
|---|---|---|---|---|
| Alpha app | /work/alpha/app | **Alpha PM** | 1 | last commit 2026-01-02 |
| Alpha tool | | | not ranked | no movement 14+ days |
| Beta lib | /work/beta/lib | Beta PM | top | |
`;

function fixture(t, {list = listText} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'brain-projects-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const dataDir = join(root, 'data');
  const file = join(root, 'projects.md');
  writeFileSync(file, list);
  const as = (self, {home = true} = {}) => (...args) => projectsCommand(args, {
    dataDir,
    runner: async () => ({ok: true, result: {bots: self ? [{id: `${self}-id`, name: self, self: true, chats: {current: {home}}}] : []}}),
  });
  // A caller Orca cannot place in any bot: reads must still work.
  const unbound = (...args) => projectsCommand(args, {
    dataDir, runner: async () => { throw Error('no bot'); },
  });
  return {root, dataDir, file, chief: as('chief'), second: as('second', {home: false}), worker: as(null), unbound};
}

test('list reads an empty company list without creating the store', async t => {
  const {dataDir, unbound} = fixture(t);
  assert.deepEqual(await unbound('list'), {projects: []});
  assert.equal(existsSync(join(dataDir, 'company.db')), false);
});

test('add, update and list keep one row per project and blank a cleared field', sqliteTest, async t => {
  const {chief, second, worker, unbound} = fixture(t);
  assert.deepEqual(await chief('add', 'Gamma', '--repo', '/work/gamma', '--manager', 'Gamma PM', '--priority', 'top', '--state', 'building'), {
    status: 'added',
    project: {project: 'Gamma', repo: '/work/gamma', manager: 'Gamma PM', priority: 'top', state: 'building'},
  });
  await chief('add', 'Delta');
  await assert.rejects(chief('add', 'Gamma', '--state', 'again'), /already in the project list/);
  await assert.rejects(second('add', 'Epsilon'), /Home Chat/);
  await assert.rejects(worker('add', 'Epsilon'), /owning Orca bot/);

  assert.deepEqual(await chief('update', 'Gamma', '--state', '', '--manager', 'Delta PM'), {
    status: 'updated',
    project: {project: 'Gamma', repo: '/work/gamma', manager: 'Delta PM', priority: 'top', state: null},
  });
  assert.deepEqual(await chief('update', 'Delta', '--priority', 'top', '--repo', ''), {
    status: 'updated',
    project: {project: 'Delta', repo: null, manager: null, priority: 'top', state: null},
  });
  await assert.rejects(chief('update', 'Missing', '--state', 'x'), /not in the project list/);
  await assert.rejects(chief('update', 'Gamma'), /Usage: projects/);

  // Listing needs no bot, and top-priority rows come first.
  assert.deepEqual((await unbound('list')).projects.map(p => p.project), ['Gamma', 'Delta']);
  assert.deepEqual((await worker('list')).projects[1], {project: 'Delta', repo: null, manager: null, priority: 'top', state: null});
});

test('add and update refuse bad values before writing', sqliteTest, async t => {
  const {chief, unbound} = fixture(t);
  await chief('add', 'Gamma');
  await assert.rejects(chief('add', 'Bad', '--priority', 'high'), /top, or empty/);
  await assert.rejects(chief('add', 'Bad', '--repo', 'relative/path'), /absolute path/);
  await assert.rejects(chief('add', 'Bad', '--state', 'password=hunter22'), /looks like a secret/);
  await assert.rejects(chief('add', 'Bad\nLine'), /one line/);
  await assert.rejects(chief('add', 'Bad', '--unknown', 'x'), /Usage: projects/);
  await assert.rejects(chief('update', 'Gamma', '--priority', 'low'), /top, or empty/);
  assert.deepEqual((await unbound('list')).projects.map(p => p.project), ['Gamma']);
});

test('seed adds the list once and keeps rows already changed', sqliteTest, async t => {
  const {chief, worker, unbound, file} = fixture(t);
  assert.deepEqual(await worker('seed', file), {status: 'seeded', added: 3, kept: 0, total: 3});
  assert.deepEqual(await worker('seed', file), {status: 'seeded', added: 0, kept: 3, total: 3});
  assert.deepEqual((await unbound('list')).projects, [
    {project: 'Alpha app', repo: '/work/alpha/app', manager: 'Alpha PM', priority: 'top', state: 'last commit 2026-01-02'},
    {project: 'Beta lib', repo: '/work/beta/lib', manager: 'Beta PM', priority: 'top', state: null},
    {project: 'Alpha tool', repo: null, manager: null, priority: null, state: 'no movement 14+ days'},
  ]);
  // A row a bot changed survives a later seed.
  await chief('update', 'Alpha app', '--state', 'shipped');
  assert.deepEqual(await worker('seed', file), {status: 'seeded', added: 0, kept: 3, total: 3});
  assert.equal((await unbound('list')).projects[0].state, 'shipped');
});

test('seed writes nothing when the list is missing or bad', sqliteTest, async t => {
  const missing = fixture(t);
  await assert.rejects(missing.worker('seed', join(missing.root, 'gone.md')), /Cannot read the project list/);
  assert.deepEqual(await missing.unbound('list'), {projects: []});

  const relative = fixture(t, {list: listText.replace('/work/beta/lib', 'beta/lib')});
  await assert.rejects(relative.worker('seed', relative.file), /Beta lib needs an absolute Repo path/);
  const twice = fixture(t, {list: listText + '| Beta lib | | | | |\n'});
  await assert.rejects(twice.worker('seed', twice.file), /Beta lib appears twice/);
  assert.deepEqual(await twice.unbound('list'), {projects: []});

  const broken = fixture(t, {list: 'no table here\n'});
  await assert.rejects(broken.worker('seed', broken.file), /no table with the columns Project/);
});

test('seed needs one absolute file and list accepts no extra arguments', sqliteTest, async t => {
  const {worker} = fixture(t);
  await assert.rejects(worker('seed'), /Usage: projects/);
  await assert.rejects(worker('seed', 'projects.md'), /absolute path/);
  await assert.rejects(worker('list', '--all'), /Usage: projects/);
  await assert.rejects(worker('remove', 'Gamma'), /Usage: projects/);
});
