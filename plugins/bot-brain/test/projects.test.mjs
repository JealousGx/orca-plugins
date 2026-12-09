import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {projectsCommand} from '../src/projects.mjs';

const {DatabaseSync} = await import('node:sqlite').catch(() => ({}));
const sqliteTest = {skip: !DatabaseSync};

// Synthetic copies of the two source lists, in the same Markdown shape. No real project data is committed.
const portfolioText = `# Projects (as of 2026-01-01)

Sources: test fixture.

| Project | Manager | Priority | State |
|---|---|---|---|
| alpha/app | Alpha PM (inferred) | 1 | last commit 2026-01-02, 1 uncommitted |
| alpha/tool | none found | not ranked | last commit 2025-10-01, **no movement 14+ days** |
| games/example-game | none found | 3 | last commit 2026-01-03 |
| beta/lib | Beta PM | not ranked | last commit 2026-01-04 |
`;

const projectsText = `# Projects

Kept by the fixture.

| Project | Owner items (Owner) | Team work (bots) | Status |
|---|---|---|---|
| Example Game | #29 first pass | Beta 1 release (example-game) | Waiting on #29 |
| Funding and support | #63 grant | | Whenever |
`;

function fixture(t, {portfolio = portfolioText, projects = projectsText} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'brain-projects-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const dataDir = join(root, 'data');
  const sources = {
    portfolio: join(root, 'portfolio.md'),
    projects: join(root, 'PROJECTS.md'),
    repositories: join(root, 'Projects'),
  };
  writeFileSync(sources.portfolio, portfolio);
  writeFileSync(sources.projects, projects);
  const as = (self, {home = true} = {}) => (...args) => projectsCommand(args, {
    dataDir, sources,
    runner: async () => ({ok: true, result: {bots: self ? [{id: `${self}-id`, name: self, self: true, chats: {current: {home}}}] : []}}),
  });
  // A caller Orca cannot place in any bot: reads must still work.
  const unbound = (...args) => projectsCommand(args, {
    dataDir, sources, runner: async () => { throw Error('no bot'); },
  });
  return {root, dataDir, sources, chief: as('chief'), second: as('second', {home: false}), worker: as(null), unbound};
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

test('seed adds the sources once, merges status into repositories, and keeps rows already changed', sqliteTest, async t => {
  const {chief, worker, unbound, sources} = fixture(t);
  assert.deepEqual(await worker('seed'), {status: 'seeded', added: 5, kept: 0, total: 5});
  assert.deepEqual(await worker('seed'), {status: 'seeded', added: 0, kept: 5, total: 5});

  const {projects} = await unbound('list');
  const repo = name => join(sources.repositories, name);
  assert.deepEqual(projects, [
    {project: 'alpha/app', repo: repo('alpha/app'), manager: 'Alpha PM (inferred)',
      priority: 'top', state: 'last commit 2026-01-02, 1 uncommitted'},
    {project: 'games/example-game', repo: repo('games/example-game'), manager: null, priority: 'top',
      state: 'last commit 2026-01-03; PROJECTS.md: Waiting on #29'},
    {project: 'alpha/tool', repo: repo('alpha/tool'), manager: null, priority: null, state: 'last commit 2025-10-01, no movement 14+ days'},
    {project: 'beta/lib', repo: repo('beta/lib'), manager: 'Beta PM', priority: null, state: 'last commit 2026-01-04'},
    {project: 'Funding and support', repo: null, manager: null, priority: null, state: 'Whenever'},
  ]);

  // A row a bot changed survives a later seed.
  await chief('update', 'alpha/app', '--state', 'shipped');
  assert.deepEqual(await worker('seed'), {status: 'seeded', added: 0, kept: 5, total: 5});
  assert.equal((await unbound('list')).projects[0].state, 'shipped');
});

test('seed writes nothing when a source is missing or does not match the list', sqliteTest, async t => {
  const missing = fixture(t);
  missing.sources.projects = join(missing.root, 'gone.md');
  await assert.rejects(missing.worker('seed'), /Cannot read the PROJECTS\.md/);
  assert.deepEqual(await missing.unbound('list'), {projects: []});

  const unmatched = fixture(t, {portfolio: portfolioText.replace('| games/example-game | none found | 3 | last commit 2026-01-03 |\n', '')});
  await assert.rejects(unmatched.worker('seed'), /names games\/example-game, which the portfolio list does not have/);
  assert.deepEqual(await unmatched.unbound('list'), {projects: []});

  const broken = fixture(t, {projects: 'no table here\n'});
  await assert.rejects(broken.worker('seed'), /no table with the columns Project, Status/);
});

test('seed and list accept no extra arguments', sqliteTest, async t => {
  const {worker} = fixture(t);
  await assert.rejects(worker('seed', 'now'), /Usage: projects/);
  await assert.rejects(worker('list', '--all'), /Usage: projects/);
  await assert.rejects(worker('remove', 'Gamma'), /Usage: projects/);
});
