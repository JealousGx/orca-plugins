import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile, spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../src/store.mjs';
import {attachPick} from '../src/runtime.mjs';

const {DatabaseSync} = await import('node:sqlite').catch(() => ({}));
const sqliteTest = {skip: !DatabaseSync};
const registry = [{id: 'picked-model', agent: 'claude', modelId: 'picked-model', hostVerified: true}];
// Orca's worker-show for a dispatch that started just now on the picked model.
const startedWorker = () => async () => ({result: {
  dispatch: {id: 'ctx_1', taskId: 'task_1', dispatchedAt: new Date().toISOString()},
  worker: {startOptions: {launch: {effective: {model: 'picked-model'}}}},
}});
// The brain.db table as earlier builds created it: every row needed a task and a dispatch.
const legacySchema = `
  CREATE TABLE worker_handoffs (
    pickId TEXT PRIMARY KEY NOT NULL,
    taskId TEXT NOT NULL,
    dispatchId TEXT UNIQUE NOT NULL,
    modelId TEXT NOT NULL,
    note TEXT,
    report TEXT
  ) STRICT
`;
const note = {
  objective: 'Fix the duplicate export.',
  doneCheck: 'Run npm test.',
  decisions: ['Use the existing export helper.'],
  files: ['src/export.mjs:12'],
  limits: ['Keep the public API.'],
  nextStep: 'Reproduce the failure in the export test.',
  askIf: 'Ask if the fixture fails without the duplicate.',
};
const report = {
  result: 'Done: Fixed the duplicate export.',
  findings: [{fact: 'The export ran twice.', source: 'src/export.mjs:12'}],
  changed: ['src/export.mjs', 'https://example.org/pull/1'],
  evidence: 'npm test\n2 passed.',
  blockers: [],
  remember: ['The exporter shares one helper.'],
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'brain-handoffs-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const config = join(dir, 'config.json');
  const statePath = join(dir, 'ledger.json');
  const limits = {micros: 100, calls: 5, taskCalls: 3, messagesPerTask: 2};
  writeFileSync(config, JSON.stringify({statePath, limits}));
  const store = new Store(statePath, limits);
  store.reserve({id: 'pick_1', taskId: 'pending_1', modelId: 'picked-model', micros: 20, quota: 3, source: 'pick'});
  const args = (command, ...rest) => ['src/cli.mjs', command, config, ...rest];
  const run = (command, ...rest) => spawnSync(process.execPath, args(command, ...rest), {encoding: 'utf8'});
  const file = (name, value) => {
    const path = join(dir, name + '.json');
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  return {dir, store, args, run, file};
}

function json(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('a note saves against a reserved pick and stays linked to its worker after attach, rollover and the report', sqliteTest, async t => {
  const {dir, store, run, file} = fixture(t);
  const input = file('note', note);
  const unattached = {pickId: 'pick_1', taskId: null, dispatchId: null, modelId: 'picked-model'};
  assert.deepEqual(json(run('handoff-save', 'pick_1', input)), {...unattached, note});
  assert.deepEqual(json(run('handoff-read', 'pick_1')), {...unattached, note});
  const early = run('report-save', 'pick_1', file('report', report));
  assert.equal(early.status, 1);
  assert.match(early.stderr, /attached pick/);
  await attachPick({store, registry, id: 'pick_1', dispatchId: 'ctx_1', runner: startedWorker()});
  const ledger = readFileSync(store.path, 'utf8');
  const link = {pickId: 'pick_1', taskId: 'task_1', dispatchId: 'ctx_1', modelId: 'picked-model'};
  assert.deepEqual(json(run('handoff-read', 'pick_1')), {...link, note});
  assert.deepEqual(json(run('handoff-save', 'pick_1', input)), {...link, note});
  assert.equal(readFileSync(join(dir, 'brain.db')).subarray(0, 16).toString(), 'SQLite format 3\0');
  assert.equal(readFileSync(store.path, 'utf8'), ledger);
  store.settle('pick_1', 20);
  store.rollover();
  assert.deepEqual(json(run('report-save', 'pick_1', file('report', report))), {...link, report});
  assert.deepEqual(json(run('handoff-read', 'pick_1')), {...link, note});
  assert.deepEqual(json(run('report-read', 'pick_1')), {...link, report});
});

test('the CLI rejects missing fields and invalid documents', sqliteTest, t => {
  const {store, run, file} = fixture(t);
  store.attach('pick_1', {taskId: 'task_1', dispatchId: 'ctx_1'});
  for (const [command, document] of [['handoff-save', note], ['report-save', report]]) {
    for (const field of Object.keys(document)) {
      const input = {...document};
      delete input[field];
      const result = run(command, 'pick_1', file('invalid', input));
      assert.equal(result.status, 1, `${command} accepted a missing ${field}`);
      assert.match(result.stderr, new RegExp(`field: ${field}\\b`));
    }
  }
  for (const [field, value] of [
    ['result', 'Finished perhaps'],
    ['result', 'Done\nMore text'],
    ['findings', [{fact: 'A fact without a source'}]],
    ['remember', ['One', 'Two', 'Three', 'Four']],
  ]) {
    const result = run('report-save', 'pick_1', file('invalid', {...report, [field]: value}));
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`field: ${field}\\b`));
  }
  const fullOutput = run('report-save', 'pick_1', file('invalid', {...report, transcript: 'Full transcript'}));
  assert.equal(fullOutput.status, 1);
  assert.match(fullOutput.stderr, /Unknown handoff report field: transcript/);
  assert.match(run('report-read', 'pick_1').stderr, /No saved handoff report/);
});

test('a save can be retried but cannot overwrite a different note', sqliteTest, t => {
  const {store, run, file} = fixture(t);
  store.attach('pick_1', {taskId: 'task_1', dispatchId: 'ctx_1'});
  const input = file('note', note);
  const saved = json(run('handoff-save', 'pick_1', input));
  assert.deepEqual(json(run('handoff-save', 'pick_1', input)), saved);
  const conflict = run('handoff-save', 'pick_1', file('other', {...note, objective: 'Different goal.'}));
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /different handoff note is already saved/);
  const unknown = run('report-save', 'pick_unknown', file('report', report));
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /reserved or attached/);
  assert.deepEqual(json(run('handoff-read', 'pick_1')), saved);
});

test('two CLI writers wait for the SQLite lock and both saves survive', sqliteTest, async t => {
  const {dir, store, args, run, file} = fixture(t);
  store.attach('pick_1', {taskId: 'task_1', dispatchId: 'ctx_1'});
  const noteFile = file('note', note);
  const reportFile = file('report', report);
  const lock = new DatabaseSync(join(dir, 'brain.db'));
  lock.exec('BEGIN IMMEDIATE');
  const writers = [];
  function start(command, input) {
    return new Promise(resolve => {
      const writer = execFile(process.execPath, args(command, 'pick_1', input), {timeout: 10000},
        (error, stdout, stderr) => resolve({status: error ? error.code : 0, stdout, stderr}));
      writers.push(writer);
    });
  }
  const saves = Promise.all([start('handoff-save', noteFile), start('report-save', reportFile)]);
  try {
    await delay(250);
    assert.deepEqual(writers.map(writer => writer.exitCode), [null, null]);
  } finally {
    lock.close();
    await saves;
  }
  const [savedNote, savedReport] = (await saves).map(json);
  assert.deepEqual(json(run('handoff-read', 'pick_1')), savedNote);
  assert.deepEqual(json(run('report-read', 'pick_1')), savedReport);
  assert.deepEqual(savedNote.note, note);
  assert.deepEqual(savedReport.report, report);
});

test('a brain.db from before reserved notes is rebuilt in place and keeps its rows', sqliteTest, t => {
  const {dir, store, run, file} = fixture(t);
  store.attach('pick_1', {taskId: 'task_1', dispatchId: 'ctx_1'});
  store.reserve({id: 'pick_2', taskId: 'pending_2', modelId: 'picked-model', micros: 20, quota: 3, source: 'pick'});
  const legacy = new DatabaseSync(join(dir, 'brain.db'));
  legacy.exec(legacySchema);
  legacy.prepare('INSERT INTO worker_handoffs (pickId, taskId, dispatchId, modelId, note, report) VALUES (?, ?, ?, ?, ?, NULL)')
    .run('pick_1', 'task_1', 'ctx_1', 'picked-model', JSON.stringify(note));
  legacy.close();
  const kept = {pickId: 'pick_1', taskId: 'task_1', dispatchId: 'ctx_1', modelId: 'picked-model', note};
  assert.deepEqual(json(run('handoff-read', 'pick_1')), kept);
  assert.deepEqual(json(run('handoff-save', 'pick_2', file('note', note))),
    {pickId: 'pick_2', taskId: null, dispatchId: null, modelId: 'picked-model', note});
  assert.deepEqual(json(run('handoff-read', 'pick_1')), kept);
  const upgraded = new DatabaseSync(join(dir, 'brain.db'));
  const nullable = Object.fromEntries(upgraded.prepare('PRAGMA table_info(worker_handoffs)').all().map(c => [c.name, c.notnull]));
  upgraded.close();
  assert.deepEqual([nullable.taskId, nullable.dispatchId], [0, 0]);
});
